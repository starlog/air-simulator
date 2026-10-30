// M4 acceptance: external egress allow list (AC-P2-4) and its safety rules (AC-P2-5).
// docs/m4-contracts.md §C (egress.allow), §P (plan.system.externalEgress / dnsStub), §S7, §X8, §V and the spike
// results §K2 (spikes/m4-network/RESULTS.md section E). Docker + MongoDB; runs only with AIRSIM_E2E=1.
//
// A fake "external" server runs on the host (127.0.0.1:EXT_PORT, reached from containers as
// host.docker.internal:EXT_PORT). One port speaks both plain HTTP and HTTPS (a sniffer forwards TLS connections to an
// https server with a certificate for host.docker.internal, everything else to an http server), matching the single
// allow entry of examples/golden-store/egress-allow.yaml.
//
// AC-P2-4 (server with SIM_EGRESS_ALLOW_PRIVATE=true; host.docker.internal is a private address):
// - the Target resolves host.docker.internal through the DNS stub (proxy svc IP), names outside the list → NXDOMAIN
//   plus a dns egress-blocked event;
// - HTTP from store-web is relayed (Host kept) and recorded: kind http, direction egress,
//   peer.to external:host.docker.internal, decision passthrough; keep-alive requests are each recorded;
// - HTTPS is relayed L4 (the Target verifies the external server certificate itself) and recorded as kind tcp with
//   tls { sni, mode: 'passthrough' };
// - a Host / SNI not in the list on the allowed port → the connection is closed and an egress-blocked event recorded;
//   a port outside the list is refused;
// - run.externalEgress lists the service and its hosts; the audit log has run.external-egress.
// AC-P2-5:
// - without SIM_EGRESS_ALLOW_PRIVATE the same config is rejected 400 config-invalid (path services[1].egress.allow[0])
//   and no run is created;
// - `*` and IP literals are rejected by config validation (400 config-invalid) even when private names are allowed.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { E2E, startStack, loadGolden } from './helpers.js';
import { createRunTls } from '../../server/tls/index.js';

const t = E2E ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EXT_HOST = 'host.docker.internal';
const BLOCKED_HOST = 'evil.example.test';
const EXT_CA_FILE = '/app/ext-ca.pem';

let stack; // SIM_EGRESS_ALLOW_PRIVATE=true
let ext; // fake external server

// ── fake external server (host side) ──────────────────────────────────────────

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port }, () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

/**
 * Starts the fake external HTTP + HTTPS server on one host port. Every request is recorded in `requests`
 * ({ proto, method, url, host, servername, body }); `connections` records the sniffed kind of each connection.
 */
async function startFakeExternal({ certPem, keyPem }) {
  const requests = [];
  const connections = [];
  const handler = (proto) => (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const entry = {
        proto,
        method: req.method,
        url: req.url,
        host: req.headers.host ?? null,
        servername: req.socket.servername ?? null,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      requests.push(entry);
      res.writeHead(200, { 'content-type': 'application/json', 'x-ext-proto': proto });
      res.end(JSON.stringify(entry));
    });
  };
  const httpServer = http.createServer({ keepAlive: true }, handler('http'));
  const httpsServer = https.createServer({ cert: certPem, key: keyPem, keepAlive: true }, handler('https'));
  const httpPort = await listen(httpServer);
  const httpsPort = await listen(httpsServer);
  const sockets = new Set();
  const front = net.createServer((sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    sock.once('data', (first) => {
      sock.pause();
      const tls = first[0] === 0x16;
      connections.push(tls ? 'tls' : 'plain');
      const up = net.connect({ host: '127.0.0.1', port: tls ? httpsPort : httpPort }, () => {
        up.write(first);
        sock.pipe(up);
        up.pipe(sock);
      });
      sockets.add(up);
      up.once('close', () => { sockets.delete(up); sock.destroy(); });
      up.on('error', () => sock.destroy());
      sock.once('close', () => up.destroy());
    });
  });
  const port = await listen(front);
  return {
    port,
    requests,
    connections,
    async close() {
      for (const s of sockets) s.destroy();
      for (const srv of [httpServer, httpsServer]) srv.closeAllConnections?.();
      await Promise.all([front, httpServer, httpsServer].map((s) => new Promise((r) => s.close(() => r()))));
    },
  };
}

// ── helpers ───────────────────────────────────────────────────────────────────

async function poll(fn, timeoutMs, what, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** egress-allow.yaml with EXT_PORT = the fake server port; store-web trusts the fake server's CA. */
function egressConfig(port, caPem) {
  const prev = process.env.EXT_PORT;
  process.env.EXT_PORT = String(port);
  try {
    return loadGolden('egress-allow', (config) => {
      const web = config.services.find((s) => s.id === 'store-web');
      web.env = { ...(web.env || {}), NODE_EXTRA_CA_CERTS: EXT_CA_FILE };
      web.files = [...(web.files || []), { path: EXT_CA_FILE, content: caPem, mode: '0644' }];
      return config;
    });
  } finally {
    if (prev === undefined) delete process.env.EXT_PORT;
    else process.env.EXT_PORT = prev;
  }
}

async function startRun(config) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await stack.waitForStatus(r.body.runId, ['running'], 180000);
  return r.body.runId;
}

const stopRun = (runId) => stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});

/** Every event of a run (paged, newest first; system events included). */
async function allEvents(runId) {
  const items = [];
  let cursor = null;
  for (let i = 0; i < 200; i++) {
    const q = new URLSearchParams({ limit: '500', system: 'true', ...(cursor ? { cursor } : {}) });
    const r = await stack.api(`/api/sim/runs/${runId}/events?${q}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    items.push(...(r.body.items || []));
    cursor = r.body.nextCursor;
    if (!cursor) break;
  }
  return items;
}

/** Polls the events of a run until pred(items) is truthy (returns it). */
function eventsUntil(runId, pred, timeoutMs = 30000) {
  let last = [];
  return poll(async () => {
    last = await allEvents(runId);
    return pred(last);
  }, timeoutMs, 'events').catch((err) => {
    const brief = last.slice(0, 40).map((e) => [e.serviceId, e.kind, e.direction, e.decision, e.peer?.to, e.request?.path,
      e.tls?.sni, e.dns?.name, e.error?.code]);
    throw new Error(`${err.message}; last=${JSON.stringify(brief)}`);
  });
}

/** store-web /call with a base URL → { status (of /call), body: { status, headers, body } | { error } }. */
async function webCall(runId, { base, method = 'GET', path, body }) {
  const u = new URL('/call', await stack.expose(runId, 'store-web', 3000));
  u.searchParams.set('method', method);
  u.searchParams.set('path', path);
  u.searchParams.set('base', base);
  if (body !== undefined) u.searchParams.set('body', JSON.stringify(body));
  const res = await fetch(u, { signal: AbortSignal.timeout(30000) });
  const text = await res.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, body: parsed };
}

function containerOf(runId, serviceId, role) {
  return stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
    '--filter', `label=io.aircode.sim.service=${serviceId}`, '--filter', `label=io.aircode.sim.role=${role}`]).trim().split('\n')[0];
}

/** Runs a Node.js snippet in a container and parses its last stdout line as JSON. */
function nodeIn(cid, script) {
  const out = stack.docker(['exec', cid, 'node', '-e', script]).trim().split('\n');
  return JSON.parse(out[out.length - 1]);
}

// Snippets executed inside the store-web Target (node is the image's runtime).
const LOOKUP = (name) => `require('node:dns').lookup(${JSON.stringify(name)}, { all: true }, (e, a) =>
  console.log(JSON.stringify(e ? { code: e.code } : { addresses: a.map((x) => x.address) })));`;

const HTTP_WITH_HOST = (port, hostHeader, path) => `
const req = require('node:http').request({ host: ${JSON.stringify(EXT_HOST)}, port: ${port}, path: ${JSON.stringify(path)},
  headers: { host: ${JSON.stringify(hostHeader)} }, timeout: 10000 }, (res) => {
  let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => console.log(JSON.stringify({ status: res.statusCode, body: b })));
});
req.on('timeout', () => req.destroy(new Error('timeout')));
req.on('error', (e) => console.log(JSON.stringify({ error: e.code || e.message })));
req.end();`;

const TLS_WITH_SNI = (port, servername) => `
const s = require('node:tls').connect({ host: ${JSON.stringify(EXT_HOST)}, port: ${port}, servername: ${JSON.stringify(servername)},
  rejectUnauthorized: false, timeout: 10000 }, () => { console.log(JSON.stringify({ connected: true })); s.end(); });
s.on('timeout', () => s.destroy(new Error('timeout')));
s.on('error', (e) => console.log(JSON.stringify({ error: e.code || e.message })));`;

const CONNECT = (port) => `
const s = require('node:net').connect({ host: ${JSON.stringify(EXT_HOST)}, port: ${port}, timeout: 10000 }, () => {
  console.log(JSON.stringify({ connected: true })); s.end(); });
s.on('timeout', () => s.destroy(new Error('timeout')));
s.on('error', (e) => console.log(JSON.stringify({ error: e.code || e.message })));`;

const isWebEgress = (e) => e.serviceId === 'store-web' && e.direction === 'egress';

// ── setup ─────────────────────────────────────────────────────────────────────

let extCaPem;

before(async () => {
  if (!E2E) return;
  // Certificate of the fake external server (signed by a throwaway CA the store-web Target trusts).
  const pki = createRunTls({ runId: 'e2e-egress-external' });
  const leaf = pki.issue([EXT_HOST]);
  extCaPem = pki.ca.certPem;
  pki.dispose();
  ext = await startFakeExternal(leaf);
  stack = await startStack({ egressAllowPrivate: true });
});

after(async () => {
  if (!E2E) return;
  await stack?.stop();
  await ext?.close();
});

// ── AC-P2-4 ───────────────────────────────────────────────────────────────────

t('AC-P2-4: egress-allow.yaml: HTTP relayed and recorded, HTTPS relayed L4 with tls.sni, other names NXDOMAIN + egress-blocked, run/audit record the allow list', async () => {
  const port = ext.port;
  const config = egressConfig(port, extCaPem);
  assert.deepEqual(config.services.find((s) => s.id === 'store-web').egress, { allow: [`${EXT_HOST}:${port}`] });
  let runId;
  try {
    runId = await startRun(config);
    const tag = randomBytes(4).toString('hex');

    // ── run document + audit ──
    const run = (await stack.api(`/api/sim/runs/${runId}`)).body;
    assert.deepEqual(run.externalEgress, [{ serviceId: 'store-web', hosts: [`${EXT_HOST}:${port}`] }]);
    const audit = await stack.api('/api/sim/admin/audit?action=run.external-egress&limit=100');
    assert.equal(audit.status, 200, JSON.stringify(audit.body));
    const entry = (audit.body.items || []).find((a) => a.target?.id === runId);
    assert.ok(entry, `audit run.external-egress for ${runId}: ${JSON.stringify(audit.body.items)}`);
    assert.equal(entry.action, 'run.external-egress');
    assert.deepEqual(entry.target, { kind: 'run', id: runId });
    assert.deepEqual(entry.detail, { services: [{ serviceId: 'store-web', hosts: [`${EXT_HOST}:${port}`] }], allowPrivate: true });

    // ── DNS: the allowed name resolves to the proxy (stub), others are NXDOMAIN ──
    const webTarget = containerOf(runId, 'store-web', 'target');
    const webProxy = containerOf(runId, 'store-web', 'proxy');
    assert.ok(webTarget, 'store-web Target container');
    assert.ok(webProxy, 'store-web proxy container');
    const proxySvcIp = (run.topology?.services || []).find((s) => s.serviceId === 'store-web')?.networks?.svc?.proxyIp;
    const resolved = nodeIn(webTarget, LOOKUP(EXT_HOST));
    assert.ok(Array.isArray(resolved.addresses) && resolved.addresses.length > 0, JSON.stringify(resolved));
    if (proxySvcIp) assert.deepEqual(resolved.addresses, [proxySvcIp], 'host.docker.internal → proxy svc IP (stub)');
    const proxyIps = Object.values(JSON.parse(stack.docker(['inspect', '-f', '{{json .NetworkSettings.Networks}}', webProxy])))
      .map((n) => n.IPAddress);
    assert.ok(resolved.addresses.every((a) => proxyIps.includes(a)), `${JSON.stringify(resolved)} not a proxy IP ${JSON.stringify(proxyIps)}`);
    const blockedLookup = nodeIn(webTarget, LOOKUP(BLOCKED_HOST));
    assert.equal(blockedLookup.code, 'ENOTFOUND', JSON.stringify(blockedLookup));

    // ── HTTP relay (keep-alive: three requests, three events) ──
    const httpBase = `http://${EXT_HOST}:${port}`;
    for (let i = 1; i <= 3; i++) {
      const r = await webCall(runId, { base: httpBase, method: 'POST', path: `/ext/http-${tag}?i=${i}`, body: { i, tag } });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.body.proto, 'http');
      assert.equal(r.body.body.method, 'POST');
      assert.equal(r.body.body.url, `/ext/http-${tag}?i=${i}`);
      assert.equal(r.body.body.host, `${EXT_HOST}:${port}`, 'the external server sees the Host the Target used');
      assert.deepEqual(JSON.parse(r.body.body.body), { i, tag });
    }
    const httpEvents = await eventsUntil(runId, (items) => {
      const evs = items.filter((e) => isWebEgress(e) && e.kind === 'http' && e.request?.path === `/ext/http-${tag}`);
      return evs.length >= 3 ? evs : null;
    });
    assert.equal(httpEvents.length, 3);
    for (const e of httpEvents) {
      assert.equal(e.peer?.to, `external:${EXT_HOST}`, JSON.stringify(e.peer));
      assert.equal(e.peer?.from, 'store-web');
      assert.equal(e.decision, 'passthrough');
      assert.equal(e.response?.status, 200, JSON.stringify(e.response));
      assert.ok(!e.error, JSON.stringify(e.error));
      assert.equal(e.request?.method, 'POST');
    }

    // ── HTTPS relayed L4: the Target verifies the external certificate itself ──
    const httpsBefore = ext.requests.filter((r) => r.proto === 'https').length;
    const sec = await webCall(runId, { base: `https://${EXT_HOST}:${port}`, path: `/ext/https-${tag}` });
    assert.equal(sec.status, 200, JSON.stringify(sec.body));
    assert.equal(sec.body.status, 200, JSON.stringify(sec.body));
    assert.equal(sec.body.body.proto, 'https');
    assert.equal(sec.body.body.servername, EXT_HOST, 'SNI reaches the external server unchanged');
    assert.equal(sec.body.body.url, `/ext/https-${tag}`);
    assert.equal(ext.requests.filter((r) => r.proto === 'https').length, httpsBefore + 1);
    // The tcp event is written when the relayed connection closes (client keep-alive ends after a few seconds).
    const tlsEvent = await eventsUntil(runId, (items) => items.find((e) => isWebEgress(e) && e.kind === 'tcp'
      && e.tls?.sni === EXT_HOST && !e.error), 60000);
    assert.equal(tlsEvent.peer?.to, `external:${EXT_HOST}`, JSON.stringify(tlsEvent.peer));
    assert.equal(tlsEvent.tls.mode, 'passthrough');
    assert.notEqual(tlsEvent.decision, 'reject');
    // The proxy never decrypts: no HTTP event for the HTTPS path.
    const leaked = (await allEvents(runId)).filter((e) => e.request?.path === `/ext/https-${tag}`);
    assert.equal(leaked.length, 0, JSON.stringify(leaked.map((e) => e.kind)));

    // ── a name not in the list: NXDOMAIN at the Target + dns egress-blocked event, nothing reaches the server ──
    const seenBefore = ext.requests.length;
    const nx = await webCall(runId, { base: `http://${BLOCKED_HOST}:${port}`, path: `/ext/nx-${tag}` });
    assert.equal(nx.status, 502, JSON.stringify(nx.body));
    assert.ok(nx.body.error, JSON.stringify(nx.body));
    const dnsEvent = await eventsUntil(runId, (items) => items.find((e) => e.serviceId === 'store-web' && e.kind === 'dns'
      && e.dns?.name === BLOCKED_HOST));
    assert.equal(dnsEvent.dns.rcode, 'NXDOMAIN');
    assert.equal(dnsEvent.decision, 'reject');
    assert.equal(dnsEvent.decisionReason, 'egress-blocked');
    assert.equal(dnsEvent.error?.code, 'egress-blocked');

    // ── allowed port, Host not in the list → closed + http egress-blocked event ──
    const badHost = nodeIn(webTarget, HTTP_WITH_HOST(port, BLOCKED_HOST, `/ext/badhost-${tag}`));
    assert.ok(badHost.error, `expected the connection to be closed: ${JSON.stringify(badHost)}`);
    const badHostEvent = await eventsUntil(runId, (items) => items.find((e) => isWebEgress(e) && e.kind === 'http'
      && e.request?.path === `/ext/badhost-${tag}`));
    assert.equal(badHostEvent.decision, 'reject');
    assert.equal(badHostEvent.decisionReason, 'egress-blocked');
    assert.equal(badHostEvent.error?.code, 'egress-blocked');
    assert.equal(badHostEvent.peer?.to, `external:${BLOCKED_HOST}`);

    // ── allowed port, SNI not in the list → closed + tcp egress-blocked event with tls.sni ──
    const badSni = nodeIn(webTarget, TLS_WITH_SNI(port, BLOCKED_HOST));
    assert.ok(badSni.error, `expected the TLS connection to be closed: ${JSON.stringify(badSni)}`);
    const badSniEvent = await eventsUntil(runId, (items) => items.find((e) => isWebEgress(e) && e.kind === 'tcp'
      && e.tls?.sni === BLOCKED_HOST));
    assert.equal(badSniEvent.error?.code, 'egress-blocked');
    assert.equal(badSniEvent.decision, 'reject');
    assert.equal(badSniEvent.peer?.to, `external:${BLOCKED_HOST}`);
    assert.equal(badSniEvent.tls.mode, 'passthrough');

    // ── allowed name, port not in the list → refused (no listener on the proxy) ──
    const otherPort = port === 65535 ? port - 1 : port + 1;
    const refused = nodeIn(webTarget, CONNECT(otherPort));
    assert.equal(refused.error, 'ECONNREFUSED', JSON.stringify(refused));

    // None of the refused attempts reached the external server.
    const reached = ext.requests.slice(seenBefore).map((r) => r.url);
    assert.ok(!reached.some((u) => u.includes(`/ext/nx-${tag}`) || u.includes(`/ext/badhost-${tag}`)), JSON.stringify(reached));
    assert.equal(ext.requests.filter((r) => r.servername === BLOCKED_HOST).length, 0);
  } finally {
    if (runId) await stopRun(runId);
  }
});

// ── AC-P2-5 ───────────────────────────────────────────────────────────────────

t('AC-P2-5: without SIM_EGRESS_ALLOW_PRIVATE host.docker.internal is rejected 400 config-invalid; "*" and IP literals fail validation', async () => {
  const config = egressConfig(ext.port, extCaPem);
  const webIndex = config.services.findIndex((s) => s.id === 'store-web');
  assert.ok(webIndex >= 0);

  // ── strict server (the default): private name refused before anything is stored ──
  const strict = await startStack({ egressAllowPrivate: false });
  try {
    const r = await strict.api('/api/sim/runs', { method: 'POST', body: { config } });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.code, 'config-invalid', JSON.stringify(r.body));
    assert.equal(r.body.path, `services[${webIndex}].egress.allow[0]`, JSON.stringify(r.body));
    assert.equal(r.body.errors?.[0]?.path, `services[${webIndex}].egress.allow[0]`);
    assert.match(r.body.errors[0].message, /SIM_EGRESS_ALLOW_PRIVATE/);
    const runs = await strict.api('/api/sim/runs');
    assert.equal(runs.status, 200, JSON.stringify(runs.body));
    assert.equal((runs.body.items || []).length, 0, 'no run is created');
    const audit = await strict.api('/api/sim/admin/audit?action=run.external-egress&limit=100');
    assert.equal(audit.status, 200, JSON.stringify(audit.body));
    assert.equal((audit.body.items || []).length, 0, 'nothing audited for a refused config');
  } finally {
    await strict.stop();
  }

  // ── "*" and IP literals: config validation errors, also with private names allowed ──
  for (const rule of ['*', '*:443', '10.0.0.1', '203.0.113.7:443', '[::1]:443', '2001:db8::1']) {
    const bad = structuredClone(config);
    bad.services[webIndex].egress = { allow: [rule] };
    const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config: bad } });
    assert.equal(r.status, 400, `${rule}: ${JSON.stringify(r.body)}`);
    assert.equal(r.body.code, 'config-invalid', `${rule}: ${JSON.stringify(r.body)}`);
    const messages = (r.body.errors || []).map((e) => `${e.path}: ${e.message}`).join('\n');
    assert.match(messages, /IP literals are not allowed|"\*" \(any host\) is not allowed/, `${rule}: ${messages}`);
    assert.ok(!r.body.runId, `${rule}: no run`);
  }
  // A wildcard on a real name is accepted by validation (it is not private).
  const ok = await stack.api('/api/sim/configs/validate', {
    method: 'POST',
    body: { config: { ...structuredClone(config), services: config.services.map((s, i) => (i === webIndex
      ? { ...s, egress: { allow: ['*.example.com:443'] } } : s)) } },
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body.errors));
});
