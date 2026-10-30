// M4 follow-ups (docs/m4-contracts.md §V, §X3, §X5-§X7):
//   - JSON-RPC forwards use h2c when the ingress listener sets http2; JSON-RPC (and batch element) events get
//     `http: { version: '2' }` when the client request was HTTP/2; replica failover keeps working over h2c.
//   - `tls` on jsonrpc / jsonrpc-batch (+ elements) and ws-connection / ws-message events of the TLS expose listener.
//   - `listener: { port }` on ingress events; the server's replay request carries it as `port` and the proxy replays
//     to that listener (not the one the Host header names).
// In-process ingress and Targets on loopback; certificates from the Protocol Server's run CA.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { createRunTls } from '../../protocol-server/server/tls/index.js';
import { buildReplayRequest } from '../../protocol-server/server/replay/index.js';
import { startIngress, listenerPortOf } from '../src/ingress.js';
import { createCapture, listenerField } from '../src/capture.js';
import { createTargetPool } from '../src/targets.js';
import { handleReplay } from '../src/replay.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const WALLET_S = fixture('wallet-ledger-rpc@1.1.0');
const WALLET_T = fixture('wallet-ledger-rpc@2.0.0');
const FLEET1 = fixture('fleet-dispatch-realtime-api@1.0.0');
const FLEET2 = fixture('fleet-dispatch-realtime-api@2.0.0');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 4000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

const closers = [];
after(async () => {
  for (const c of closers.reverse()) await c().catch(() => {});
});

const metrics = { record() { return true; }, adjust() {} };
const makeIngest = () => ({ events: [], enqueue(e) { this.events.push(e); return true; } });

const listen = (server, host = '127.0.0.1') =>
  new Promise((resolve) => server.listen(0, host, () => resolve(server.address().port)));

async function deadPort() {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}

async function walletPlan(extraIngress = {}) {
  return compilePlan({
    runId: 'run-fu',
    serviceId: 'wallet',
    revision: 1,
    simulation: { overrides: [{ operation: 'account.get', decision: 'bypass' }] },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol', targetPort: 1, ...extraIngress }], egress: [], peers: {}, ctlGateway: null },
    serves: [{ protocolId: WALLET_T.protocolId, name: WALLET_T.name, type: WALLET_T.type, supported: WALLET_S, target: WALLET_T }],
  });
}

/** JSON-RPC Target handler: answers every call with { echo, httpVersion, replica }. */
function rpcHandler(log, replica = 0) {
  return (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const doc = JSON.parse(Buffer.concat(chunks).toString());
      log.push({ httpVersion: req.httpVersion, url: req.url, replica });
      const answer = (call) => ({ jsonrpc: '2.0', id: call.id, result: { echo: call.method, httpVersion: req.httpVersion, replica } });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(Array.isArray(doc) ? doc.map(answer) : answer(doc)));
    });
  };
}

/** h2c-only Target: an HTTP/1.1 request fails, so an answer proves the proxy spoke HTTP/2 upstream. */
async function h2Target(log, replica = 0) {
  const server = http2.createServer({}, rpcHandler(log, replica));
  const sessions = new Set();
  server.on('session', (s) => {
    sessions.add(s);
    s.on('close', () => sessions.delete(s));
  });
  const port = await listen(server);
  closers.push(async () => {
    for (const s of sessions) s.destroy();
    await new Promise((r) => server.close(() => r()));
  });
  return port;
}

async function h1Target(log, replica = 0) {
  const server = http.createServer(rpcHandler(log, replica));
  const port = await listen(server);
  closers.push(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
  });
  return port;
}

function h1Post(port, body, { host = '127.0.0.1', headers = {}, path: p = '/v2/rpc' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host, port, method: 'POST', path: p, headers: { 'content-type': 'application/json', ...headers }, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : undefined });
        });
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

function h2Post(session, body, p = '/v2/rpc') {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':method': 'POST', ':path': p, 'content-type': 'application/json' });
    let head = null;
    const chunks = [];
    stream.on('response', (h) => {
      head = h;
    });
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => {
      const text = Buffer.concat(chunks).toString();
      resolve({ status: head?.[':status'], headers: head || {}, json: text ? JSON.parse(text) : undefined });
    });
    stream.on('error', reject);
    stream.end(JSON.stringify(body));
  });
}

const eventsOf = (ingest, traceId, n) =>
  waitFor(() => {
    const list = ingest.events.filter((e) => e.traceId === traceId);
    return list.length >= n ? list : null;
  });

const BATCH = [
  { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'acc_1' } },
  { jsonrpc: '2.0', id: 2, method: 'hold.create', params: { accountId: 'acc_1', amount: { amount: '5.00', currency: 'EUR' }, expiresAt: '2026-11-01T00:00:00Z', idempotencyKey: '8f0c1f1e-3d0e-4f0e-9a52-0b7e3c1a2b4d' } },
];

// ── unit helpers ─────────────────────────────────────────────────────────────

test('listenerField / listenerPortOf', () => {
  assert.deepEqual(listenerField({ port: 8080 }), { port: 8080 });
  assert.deepEqual(listenerField(8080), { port: 8080 });
  assert.equal(listenerField({ port: 8080 }, 'egress'), null);
  assert.equal(listenerField({ port: 0 }), null);
  assert.equal(listenerField(undefined), null);
  assert.equal(listenerPortOf({ port: 8080, boundPort: 9 }), 8080);
  assert.equal(listenerPortOf({ port: 0, boundPort: 4321 }), 4321);
  assert.equal(listenerPortOf({ port: 0 }, { localPort: 5555 }), 5555);
  assert.equal(listenerPortOf({ port: 0 }), null);
});

test('buildReplayRequest carries the recorded listener port; old events omit it', () => {
  const base = { _id: 'e1', kind: 'jsonrpc', direction: 'ingress', phase: 'complete', request: { method: 'POST', path: '/v2/rpc', query: '', headers: { host: 'wallet:80' }, body: '{}', bodySize: 2 } };
  assert.equal(buildReplayRequest({ ...base, listener: { port: 8080 } }).request.port, 8080);
  assert.equal('port' in buildReplayRequest(base).request, false);
  assert.equal('port' in buildReplayRequest({ ...base, listener: { port: 'x' } }).request, false);
});

// ── JSON-RPC h2c upstream ────────────────────────────────────────────────────

test('JSON-RPC on an http2 listener: h2c upstream; http.version 2 only for HTTP/2 clients (call, batch, elements)', async () => {
  const seen = [];
  const plan = await walletPlan();
  plan.ingress[0].targetPort = await h2Target(seen);
  plan.ingress[0].http2 = true;
  const ingest = makeIngest();
  const ing = await startIngress({
    cfg: { serviceId: 'wallet', runId: 'run-fu' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics,
  });
  closers.push(() => ing.close());
  const port = ing.listeners[0].port;

  // HTTP/1.1 client: forwarded over h2c, event without `http` (M3 shape).
  const r1 = await h1Post(port, BATCH[0]);
  assert.equal(r1.status, 200);
  assert.equal(r1.json.result.httpVersion, '2.0', 'the Target saw HTTP/2');
  const [e1] = await eventsOf(ingest, r1.headers['x-air-trace-id'], 1);
  assert.equal(e1.kind, 'jsonrpc');
  assert.equal(e1.decision, 'bypass');
  assert.equal('http' in e1, false);
  assert.equal(e1.error, undefined);
  assert.deepEqual(e1.listener, { port });

  // HTTP/2 client: single call.
  const session = http2.connect(`http://127.0.0.1:${port}`);
  session.on('error', () => {});
  closers.push(async () => session.destroy());
  const r2 = await h2Post(session, BATCH[0]);
  assert.equal(r2.status, 200);
  assert.equal(r2.json.result.httpVersion, '2.0');
  const [e2] = await eventsOf(ingest, r2.headers['x-air-trace-id'], 1);
  assert.equal(e2.kind, 'jsonrpc');
  assert.deepEqual(e2.http, { version: '2' });
  assert.deepEqual(e2.listener, { port });

  // HTTP/2 client: batch (one forwarded, one simulated element).
  const r3 = await h2Post(session, BATCH);
  assert.equal(r3.status, 200);
  assert.equal(r3.json.length, 2);
  const evs = await eventsOf(ingest, r3.headers['x-air-trace-id'], 3);
  const container = evs.find((e) => e.kind === 'jsonrpc-batch');
  const elements = evs.filter((e) => e.kind === 'jsonrpc');
  assert.equal(elements.length, 2);
  assert.deepEqual(container.http, { version: '2' });
  for (const e of elements) {
    assert.deepEqual(e.http, { version: '2' });
    assert.deepEqual(e.listener, { port });
    assert.equal(e.batchId, container._id);
  }
  assert.equal(elements.find((e) => e.operationKey === 'account.get').decision, 'bypass');

  // HTTP/1.1 batch: no http field on the container or the elements.
  const r4 = await h1Post(port, BATCH);
  const evs4 = await eventsOf(ingest, r4.headers['x-air-trace-id'], 3);
  for (const e of evs4) assert.equal('http' in e, false, `${e.kind}: no http field for an HTTP/1.1 client`);

  assert.ok(seen.length >= 4);
  assert.ok(seen.every((s) => s.httpVersion === '2.0'));
});

test('JSON-RPC on a listener without http2: HTTP/1.1 upstream even for HTTP/2 clients', async () => {
  const seen = [];
  const plan = await walletPlan();
  plan.ingress[0].targetPort = await h1Target(seen);
  const ingest = makeIngest();
  const ing = await startIngress({
    cfg: { serviceId: 'wallet', runId: 'run-fu' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics,
  });
  closers.push(() => ing.close());
  const port = ing.listeners[0].port;
  const session = http2.connect(`http://127.0.0.1:${port}`);
  session.on('error', () => {});
  closers.push(async () => session.destroy());
  const r = await h2Post(session, BATCH[0]);
  assert.equal(r.status, 200);
  assert.equal(r.json.result.httpVersion, '1.1');
  const [e] = await eventsOf(ingest, r.headers['x-air-trace-id'], 1);
  assert.deepEqual(e.http, { version: '2' }, 'the client request was HTTP/2');
});

test('JSON-RPC h2c with replicas: a refusing replica fails over to the next one (target recorded)', async () => {
  const seen = [];
  const dead = await deadPort();
  const live = await h2Target(seen, 1);
  const plan = await walletPlan();
  plan.ingress[0].http2 = true;
  const pool = createTargetPool([`127.0.0.1:${dead}`, `127.0.0.1:${live}`]);
  const ingest = makeIngest();
  const ing = await startIngress({
    cfg: { serviceId: 'wallet', runId: 'run-fu' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    targets: pool,
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics,
  });
  closers.push(() => ing.close());
  const port = ing.listeners[0].port;
  // Replica 0 refuses: the call is retried on replica 1 over h2c.
  const r = await h1Post(port, BATCH[0]);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.result.replica, 1);
  assert.equal(r.json.result.httpVersion, '2.0');
  assert.equal(pool.isDown(0), true);
  const [e] = await eventsOf(ingest, r.headers['x-air-trace-id'], 1);
  assert.deepEqual(e.target, { replica: 1, host: '127.0.0.1' });
  assert.equal(e.error, undefined);
  // Batch: the forwarded element carries the replica too.
  const rb = await h1Post(port, BATCH);
  const evs = await eventsOf(ingest, rb.headers['x-air-trace-id'], 3);
  assert.deepEqual(evs.find((x) => x.kind === 'jsonrpc' && x.operationKey === 'account.get').target, { replica: 1, host: '127.0.0.1' });
});

// ── tls on JSON-RPC and WS events ────────────────────────────────────────────

let tlsDir;
let caPem;
before(() => {
  const runTls = createRunTls({ runId: 'run-fu' });
  caPem = runTls.ca.certPem;
  const leaf = runTls.issue(['wallet', 'fleet-gw', 'localhost', '127.0.0.1']);
  tlsDir = mkdtempSync(path.join(os.tmpdir(), 'airsim-fu-tls-'));
  writeFileSync(path.join(tlsDir, 'ca.pem'), caPem);
  for (const id of ['wallet', 'fleet-gw']) {
    writeFileSync(path.join(tlsDir, `${id}.pem`), leaf.certPem);
    writeFileSync(path.join(tlsDir, `${id}-key.pem`), leaf.keyPem, { mode: 0o600 });
  }
  closers.push(async () => rmSync(tlsDir, { recursive: true, force: true }));
});

function httpsPost(port, body, { http2Client = false } = {}) {
  if (http2Client) {
    const session = http2.connect(`https://[::1]:${port}`, { ca: caPem, servername: 'localhost' });
    session.on('error', () => {});
    return h2Post(session, body).finally(() => session.close());
  }
  return new Promise((resolve, reject) => {
    const req = https.request(
      { host: '::1', port, method: 'POST', path: '/v2/rpc', servername: 'localhost', ca: caPem, agent: false, headers: { 'content-type': 'application/json' } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(Buffer.concat(chunks).toString()) }));
      },
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

test('JSON-RPC over the TLS expose listener: tls on the call, the batch container and its elements', async () => {
  const seen = [];
  const plan = await walletPlan();
  plan.ingress[0].targetPort = await h1Target(seen);
  plan.ingress[0].tls = 'terminate';
  const ingest = makeIngest();
  const ing = await startIngress({
    cfg: { serviceId: 'wallet', runId: 'run-fu', tlsDir },
    ips: { sim: '127.0.0.1', ctl: '::1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics,
  });
  closers.push(() => ing.close());
  const port = ing.listeners[0].port;
  assert.equal(ing.listeners[0].tls, 'terminate');

  const r1 = await httpsPost(port, BATCH[0]);
  assert.equal(r1.status, 200);
  const [e1] = await eventsOf(ingest, r1.headers['x-air-trace-id'], 1);
  assert.equal(e1.kind, 'jsonrpc');
  assert.equal(e1.tls.mode, 'terminate');
  assert.equal(e1.tls.sni, 'localhost');
  assert.match(e1.tls.version, /^TLSv1\.[23]$/);
  assert.deepEqual(e1.listener, { port });

  const r2 = await httpsPost(port, BATCH);
  const evs = await eventsOf(ingest, r2.headers['x-air-trace-id'], 3);
  assert.equal(evs.length, 3);
  for (const e of evs) {
    assert.deepEqual(e.tls, e1.tls, `${e.kind}: tls`);
    assert.deepEqual(e.listener, { port });
  }

  // HTTP/2 over TLS (ALPN h2): tls and http on the batch elements.
  const r3 = await httpsPost(port, BATCH, { http2Client: true });
  assert.equal(r3.status, 200);
  const evs3 = await eventsOf(ingest, r3.headers['x-air-trace-id'], 3);
  for (const e of evs3) {
    assert.equal(e.tls?.mode, 'terminate', `${e.kind}: tls`);
    assert.deepEqual(e.http, { version: '2' }, `${e.kind}: http`);
  }

  // The plain sim address keeps M3 shapes (no tls).
  const r4 = await h1Post(port, BATCH[0]);
  const [e4] = await eventsOf(ingest, r4.headers['x-air-trace-id'], 1);
  assert.equal('tls' in e4, false);
});

test('WebSocket over the TLS expose listener: tls and listener on ws-connection and ws-message events', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (offers) => (offers.has('fleet.v1') ? 'fleet.v1' : false) });
  server.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, () => {}));
  const targetPort = await listen(server);
  closers.push(async () => {
    for (const c of wss.clients) c.terminate();
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
  });
  const plan = await compilePlan({
    runId: 'run-fu',
    serviceId: 'fleet-gw',
    revision: 1,
    simulation: {},
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol', targetPort }], egress: [], peers: {}, ctlGateway: null },
    serves: [{ protocolId: FLEET2.protocolId, name: FLEET2.name, type: FLEET2.type, supported: FLEET1, target: FLEET2 }],
  });
  plan.ingress[0].tls = 'terminate';
  const ingest = makeIngest();
  const ing = await startIngress({
    cfg: { serviceId: 'fleet-gw', runId: 'run-fu', tlsDir },
    ips: { sim: '127.0.0.1', ctl: '::1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => createCapture(plan, { serviceId: 'fleet-gw', runId: 'run-fu' }),
    ingest,
    metrics,
  });
  closers.push(() => ing.close());
  const port = ing.listeners[0].port;

  const open = (url, opts = {}) =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(url, opts);
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });
  const msg = JSON.stringify({ type: 'locationUpdate', data: { position: { lat: 1, lng: 2, accuracyM: 3 }, speedKmh: 1, ts: '2026-10-28T09:30:00Z' } });

  const secure = await open(`wss://[::1]:${port}/v1/driver`, { ca: caPem, servername: 'localhost' });
  secure.send(msg);
  const m1 = await waitFor(() => ingest.events.find((e) => e.kind === 'ws-message'));
  const c1 = ingest.events.find((e) => e.kind === 'ws-connection' && e.connectionId === m1.connectionId);
  assert.equal(c1.tls.mode, 'terminate');
  assert.equal(c1.tls.sni, 'localhost');
  assert.deepEqual(m1.tls, c1.tls);
  assert.deepEqual(c1.listener, { port });
  assert.deepEqual(m1.listener, { port });
  secure.close();
  const closed = await waitFor(() => ingest.events.find((e) => e.kind === 'ws-connection' && e.phase === 'closed' && e.connectionId === c1.connectionId));
  assert.deepEqual(closed.tls, c1.tls);

  // Plain sim address: no tls (M3 shape), listener still recorded.
  const plain = await open(`ws://127.0.0.1:${port}/v1/driver`);
  plain.send(msg);
  const m2 = await waitFor(() => ingest.events.find((e) => e.kind === 'ws-message' && e.connectionId !== m1.connectionId));
  const c2 = ingest.events.find((e) => e.kind === 'ws-connection' && e.connectionId === m2.connectionId);
  assert.equal('tls' in c2, false);
  assert.equal('tls' in m2, false);
  assert.deepEqual(m2.listener, { port });
  plain.terminate();
});

// ── replay to the recorded listener ──────────────────────────────────────────

test('replay goes to the recorded listener port, not the one the Host header names', async () => {
  const seen = [];
  const plan = await walletPlan();
  plan.ingress[0].targetPort = await h1Target(seen);
  // A second listener for the same protocol (plan port 0: a different bound port).
  plan.ingress.push({ ...plan.ingress[0] });
  const ingest = makeIngest();
  const ing = await startIngress({
    cfg: { serviceId: 'wallet', runId: 'run-fu' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics,
  });
  closers.push(() => ing.close());
  const [portA, portB] = ing.listeners.map((l) => l.port);
  assert.notEqual(portA, portB);

  // The original request reaches listener A with a Host header naming listener B.
  const r = await h1Post(portA, BATCH[0], { headers: { host: `wallet:${portB}` } });
  assert.equal(r.status, 200);
  const [original] = await eventsOf(ingest, r.headers['x-air-trace-id'], 1);
  assert.deepEqual(original.listener, { port: portA });

  const { request } = buildReplayRequest(original);
  assert.equal(request.port, portA);
  const ack = await handleReplay({ type: 'replay', requestId: 'q1', eventId: original._id, request }, { ips: { sim: '127.0.0.1' }, listeners: ing.listeners });
  assert.equal(ack.ok, true);
  const replayed = await waitFor(() => ingest.events.find((e) => e._id === ack.eventId));
  assert.equal(replayed.replayOf, original._id);
  assert.deepEqual(replayed.listener, { port: portA });

  // An old event without `listener` still replays (Host header fallback → listener B).
  const { listener: _drop, ...old } = original;
  const oldReq = buildReplayRequest(old).request;
  assert.equal('port' in oldReq, false);
  const ack2 = await handleReplay({ type: 'replay', requestId: 'q2', eventId: original._id, request: oldReq }, { ips: { sim: '127.0.0.1' }, listeners: ing.listeners });
  const replayed2 = await waitFor(() => ingest.events.find((e) => e._id === ack2.eventId));
  assert.deepEqual(replayed2.listener, { port: portB });
});
