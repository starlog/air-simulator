#!/usr/bin/env node
// Single-hop bypass overhead benchmark (AC-15). Run on demand: `npm run bench:proxy`.
// Compares GET /v1/categories directly against a Target with GET /v2/categories through the real
// proxy ingress (decision bypass). Target and proxy run in separate processes, like their containers.
//
// Options: --rate <req/s> (1000)  --duration <s> (20)  --connections <n> (50)
//          --rounds <n> (2)  --json  --assert (exit 1 when p95 overhead > 3 ms or any request failed)
//          --profile <dir> (write a V8 CPU profile of the proxy process into <dir>)
//          --baseline (also measure a minimal keep-alive Node proxy, to separate the cost of any extra
//                      process hop on this machine from the cost of air-proxy itself)

import http from 'node:http';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import autocannon from 'autocannon';
import { compilePlan } from '../../packages/protocol-server/server/compiler/index.js';
import { startIngress } from '../../packages/proxy/src/ingress.js';

const MAX_OVERHEAD_MS = 3;

function parseArgs(argv) {
  const o = { rate: 1000, duration: 20, connections: 50, rounds: 2, json: false, assert: false, profile: null, baseline: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--assert') o.assert = true;
    else if (a === '--profile') o.profile = argv[++i];
    else if (a === '--baseline') o.baseline = true;
    else if (['--rate', '--duration', '--connections', '--rounds'].includes(a)) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`${a} needs a positive number`);
      o[a.slice(2)] = n;
    } else throw new Error(`unknown option ${a}`);
  }
  return o;
}

const fixture = (name) => {
  const doc = JSON.parse(readFileSync(new URL(`../../packages/protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
  return { ...doc, versionDocId: `vd-${name}`, specHash: `hash-${name}` };
};

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function run(url, { rate, duration, connections }) {
  return new Promise((resolve, reject) => {
    const times = [];
    const instance = autocannon(
      { url, connections, duration, overallRate: rate, pipelining: 1 },
      (err, result) => {
        if (err) return reject(err);
        times.sort((a, b) => a - b);
        resolve({
          requests: result.requests.total,
          failed: result.errors + result.timeouts + result.non2xx + result['1xx'] + result['3xx'] + result['4xx'] + result['5xx'],
          samples: times.length,
          p50: percentile(times, 50),
          p95: percentile(times, 95),
          p99: percentile(times, 99),
        });
      },
    );
    instance.on('response', (_client, _status, _bytes, ms) => times.push(ms));
  });
}

const merge = (runs) => {
  const all = {
    requests: runs.reduce((s, r) => s + r.requests, 0),
    failed: runs.reduce((s, r) => s + r.failed, 0),
  };
  // Report the median of the per-round percentiles to damp outliers.
  for (const k of ['p50', 'p95', 'p99']) {
    const v = runs.map((r) => r[k]).sort((a, b) => a - b);
    all[k] = v[Math.floor(v.length / 2)];
  }
  return all;
};

// Target and proxy each run in their own child process (like their containers), so neither shares an
// event loop with the other or with the load generator.
async function startTarget() {
  const body = JSON.stringify([{ id: 'c1', name: 'Books' }, { id: 'c2', name: 'Games' }]);
  const target = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  return { port: target.address().port };
}

async function startProxy(targetPort) {
  const S = fixture('online-store-api@1.1.0');
  const T = fixture('online-store-api@2.0.0');
  const plan = await compilePlan({
    runId: 'bench',
    serviceId: 'store-api',
    revision: 1,
    designerVersion: '0.1.0',
    simulation: {
      changeSensitivity: 'any', addedPolicy: 'simulate', changedPolicy: 'simulate', removedPolicy: 'reject',
      unknownPolicy: 'bypass', legacyPathPolicy: 'bypass', pendingPolicy: 'simulate', validateRequests: 'log',
      overrides: [], stubs: [],
    },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 30000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol', targetPort, protocols: [T.protocolId] }], egress: [], peers: {}, ctlGateway: null },
    serves: [{ protocolId: T.protocolId, name: T.name, type: T.type, port: 0, supported: S, target: T }],
  });
  const op = plan.protocols[0].operations.find((o) => o.key === 'GET /categories');
  if (!op || op.decision !== 'bypass') throw new Error('GET /categories is not a bypass operation in the compiled plan');

  const sink = { enqueue: () => true, control: { send: () => {} } };
  const metrics = { record: () => true, adjust: () => {} };
  const ingress = await startIngress({
    cfg: { serviceId: 'store-api', runId: 'bench' },
    ips: { sim: '127.0.0.1', ctl: '127.0.0.1', svc: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest: sink,
    metrics,
  });
  return { port: ingress.listeners[0].port };
}

/** Minimal keep-alive HTTP proxy (no decisions, no capture): the cost of one extra Node process hop. */
async function startMinimalProxy(targetPort) {
  const agent = new http.Agent({ keepAlive: true, maxFreeSockets: 64 });
  const srv = http.createServer((req, res) => {
    const up = http.request({ host: '127.0.0.1', port: targetPort, method: req.method, path: req.url.replace(/^\/v2\//, '/v1/'), headers: req.headers, agent }, (r) => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on('error', () => res.destroy());
    req.pipe(up);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { port: srv.address().port };
}

/** Forks this script in a server role and resolves with the port it reports. */
function spawnServer(role, args = [], execArgv = []) {
  const child = fork(fileURLToPath(import.meta.url), ['--server', role, ...args], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'], execArgv });
  return new Promise((resolve, reject) => {
    child.once('message', (m) => { child.removeAllListeners('exit'); resolve({ child, port: m.port }); });
    child.once('error', reject);
    child.once('exit', (c) => reject(new Error(`${role} process exited early (${c})`)));
  });
}

/** Asks a server child to exit cleanly (a CPU profile is written on exit) and waits for it. */
function stopServer(child) {
  return new Promise((resolve) => {
    const t = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 10000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    child.send('stop');
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const target = await spawnServer('target');
  const profileArgs = opts.profile ? ['--cpu-prof', '--cpu-prof-dir', opts.profile] : [];
  const proxy = await spawnServer('proxy', [String(target.port)], profileArgs);
  const minimal = opts.baseline ? await spawnServer('minimal', [String(target.port)]) : null;
  const targetPort = target.port;
  const proxyPort = proxy.port;

  const directUrl = `http://127.0.0.1:${targetPort}/v1/categories`;
  const proxyUrl = `http://127.0.0.1:${proxyPort}/v2/categories`;
  const warm = { ...opts, duration: Math.max(1, Math.min(3, opts.duration)) };
  const log = (m) => { if (!opts.json) console.log(m); };

  const direct = [];
  const proxied = [];
  const baseline = [];
  try {
    for (let round = 1; round <= opts.rounds; round++) {
      log(`round ${round}/${opts.rounds}: warm-up + measure (direct)`);
      await run(directUrl, warm);
      direct.push(await run(directUrl, opts));
      log(`round ${round}/${opts.rounds}: warm-up + measure (proxy)`);
      await run(proxyUrl, warm);
      proxied.push(await run(proxyUrl, opts));
      if (minimal) {
        const url = `http://127.0.0.1:${minimal.port}/v2/categories`;
        log(`round ${round}/${opts.rounds}: warm-up + measure (minimal proxy baseline)`);
        await run(url, warm);
        baseline.push(await run(url, opts));
      }
    }
  } finally {
    await Promise.all([stopServer(proxy.child), stopServer(target.child), ...(minimal ? [stopServer(minimal.child)] : [])]);
  }

  const d = merge(direct);
  const p = merge(proxied);
  const overheadP95 = p.p95 - d.p95;
  const failed = d.failed + p.failed;
  const ok = failed === 0 && overheadP95 <= MAX_OVERHEAD_MS;
  const summary = {
    rate: opts.rate, duration: opts.duration, connections: opts.connections, rounds: opts.rounds,
    direct: d, proxy: p, overheadP95Ms: Number(overheadP95.toFixed(3)), thresholdMs: MAX_OVERHEAD_MS, failed, ok,
  };
  if (baseline.length) {
    const b = merge(baseline);
    summary.baseline = b;
    summary.baselineOverheadP95Ms = Number((b.p95 - d.p95).toFixed(3));
    summary.proxyOverBaselineP95Ms = Number((p.p95 - b.p95).toFixed(3));
  }

  if (opts.json) console.log(JSON.stringify(summary, null, 2));
  else {
    const f = (n) => n.toFixed(2).padStart(8);
    console.log('\n            p50(ms)  p95(ms)  p99(ms)  requests  failed');
    console.log(`direct   ${f(d.p50)} ${f(d.p95)} ${f(d.p99)} ${String(d.requests).padStart(9)} ${String(d.failed).padStart(7)}`);
    console.log(`proxy    ${f(p.p50)} ${f(p.p95)} ${f(p.p99)} ${String(p.requests).padStart(9)} ${String(p.failed).padStart(7)}`);
    if (summary.baseline) {
      const b = summary.baseline;
      console.log(`minimal  ${f(b.p50)} ${f(b.p95)} ${f(b.p99)} ${String(b.requests).padStart(9)} ${String(b.failed).padStart(7)}`);
      console.log(`p95 of a minimal Node proxy hop: ${summary.baselineOverheadP95Ms.toFixed(2)} ms; air-proxy over it: ${summary.proxyOverBaselineP95Ms.toFixed(2)} ms`);
    }
    console.log(`p95 overhead: ${overheadP95.toFixed(2)} ms (limit ${MAX_OVERHEAD_MS} ms) -> ${ok ? 'OK' : 'EXCEEDED/FAILED'}`);
  }
  if (opts.assert && !ok) process.exitCode = 1;
}

if (process.argv[2] === '--server') {
  const role = process.argv[3];
  const start = role === 'target' ? startTarget()
    : role === 'minimal' ? startMinimalProxy(Number(process.argv[4]))
    : startProxy(Number(process.argv[4]));
  process.on('message', (m) => { if (m === 'stop') process.exit(0); });
  start.then((info) => process.send(info), (err) => { console.error(err); process.exit(1); });
} else {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
