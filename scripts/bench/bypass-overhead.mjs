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
//          --h2c (M4 §X6: the client speaks HTTP/2 prior knowledge, `connections` sessions with one stream in flight
//                 each, to both the Target (which then accepts h2c too) and the proxy ingress; proxy → Target stays
//                 HTTP/1.1. Report only: the AC-15 environment limits of docs/m2-acceptance.md apply.)

import http from 'node:http';
import http2 from 'node:http2';
import { performance } from 'node:perf_hooks';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import autocannon from 'autocannon';
import { compilePlan } from '../../packages/protocol-server/server/compiler/index.js';
import { createSniffingServer, startIngress } from '../../packages/proxy/src/ingress.js';

const MAX_OVERHEAD_MS = 3;

function parseArgs(argv) {
  const o = { rate: 1000, duration: 20, connections: 50, rounds: 2, json: false, assert: false, profile: null, baseline: false, h2c: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') o.json = true;
    else if (a === '--assert') o.assert = true;
    else if (a === '--profile') o.profile = argv[++i];
    else if (a === '--baseline') o.baseline = true;
    else if (a === '--h2c') o.h2c = true;
    else if (['--rate', '--duration', '--connections', '--rounds'].includes(a)) {
      const n = Number(argv[++i]);
      if (!Number.isFinite(n) || n <= 0) throw new Error(`${a} needs a positive number`);
      o[a.slice(2)] = n;
    } else throw new Error(`unknown option ${a}`);
  }
  if (o.h2c && o.baseline) throw new Error('--baseline measures an HTTP/1.1 proxy hop; it cannot be combined with --h2c');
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

/** Opens one HTTP/2 prior-knowledge (h2c) session. */
function h2Session(origin) {
  return new Promise((resolve, reject) => {
    const s = http2.connect(origin);
    s.once('connect', () => { s.removeListener('error', reject); s.on('error', () => {}); resolve(s); });
    s.once('error', reject);
  });
}

/**
 * h2c load (autocannon has no HTTP/2): `connections` sessions, each with one stream in flight (like autocannon
 * connections with pipelining 1), started on a shared schedule of `rate` requests per second. Latency = request
 * start → stream close, recorded for every answered request like autocannon's 'response' event.
 */
async function runH2(url, { rate, duration, connections }) {
  const u = new URL(url);
  const sessions = await Promise.all(Array.from({ length: connections }, () => h2Session(u.origin)));
  const times = [];
  let requests = 0;
  let failed = 0;
  const start = performance.now();
  const end = start + duration * 1000;
  const interval = 1000 / rate;
  let next = 0;
  const one = (session) => new Promise((resolve) => {
    const t0 = performance.now();
    let status = 0;
    let stream;
    try {
      stream = session.request({ ':method': 'GET', ':path': `${u.pathname}${u.search}` });
    } catch {
      failed += 1;
      return resolve();
    }
    stream.on('response', (h) => { status = Number(h[':status']); });
    stream.on('data', () => {});
    stream.on('error', () => {});
    stream.on('close', () => {
      if (status) {
        requests += 1;
        times.push(performance.now() - t0);
      }
      if (!(status >= 200 && status < 300)) failed += 1;
      resolve();
    });
    stream.end();
  });
  const worker = async (session) => {
    for (;;) {
      const at = start + (next++) * interval;
      if (at >= end) return;
      const wait = at - performance.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      await one(session);
    }
  };
  try {
    await Promise.all(sessions.map(worker));
  } finally {
    for (const s of sessions) s.close();
  }
  times.sort((a, b) => a - b);
  return {
    requests,
    failed,
    samples: times.length,
    p50: percentile(times, 50),
    p95: percentile(times, 95),
    p99: percentile(times, 99),
  };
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
async function startTarget(h2c = false) {
  const body = JSON.stringify([{ id: 'c1', name: 'Books' }, { id: 'c2', name: 'Games' }]);
  const handler = (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  };
  // --h2c: the direct measurement also uses HTTP/2, so the Target accepts h2c and HTTP/1.1 (from the proxy) on one port.
  const target = h2c
    ? createSniffingServer({ h1: http.createServer(handler), h2: http2.createServer({}, handler) })
    : http.createServer(handler);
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
  const target = await spawnServer('target', opts.h2c ? ['h2c'] : []);
  const profileArgs = opts.profile ? ['--cpu-prof', '--cpu-prof-dir', opts.profile] : [];
  const proxy = await spawnServer('proxy', [String(target.port)], profileArgs);
  const minimal = opts.baseline ? await spawnServer('minimal', [String(target.port)]) : null;
  const targetPort = target.port;
  const proxyPort = proxy.port;

  const directUrl = `http://127.0.0.1:${targetPort}/v1/categories`;
  const proxyUrl = `http://127.0.0.1:${proxyPort}/v2/categories`;
  const warm = { ...opts, duration: Math.max(1, Math.min(3, opts.duration)) };
  const log = (m) => { if (!opts.json) console.log(m); };
  const measure = opts.h2c ? runH2 : run;
  const label = opts.h2c ? ', h2c' : '';

  const direct = [];
  const proxied = [];
  const baseline = [];
  try {
    for (let round = 1; round <= opts.rounds; round++) {
      log(`round ${round}/${opts.rounds}: warm-up + measure (direct${label})`);
      await measure(directUrl, warm);
      direct.push(await measure(directUrl, opts));
      log(`round ${round}/${opts.rounds}: warm-up + measure (proxy${label})`);
      await measure(proxyUrl, warm);
      proxied.push(await measure(proxyUrl, opts));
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
    mode: opts.h2c ? 'h2c' : 'http1',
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
    console.log(`p95 overhead${opts.h2c ? ' (h2c)' : ''}: ${overheadP95.toFixed(2)} ms (limit ${MAX_OVERHEAD_MS} ms) -> ${ok ? 'OK' : 'EXCEEDED/FAILED'}`);
  }
  if (opts.assert && !ok) process.exitCode = 1;
}

if (process.argv[2] === '--server') {
  const role = process.argv[3];
  const start = role === 'target' ? startTarget(process.argv[4] === 'h2c')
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
