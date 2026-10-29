// Protocol selection, JSON-RPC / WebSocket matchers, generic capture records, metrics filters and
// ingress dispatch (M2 contract section 3). Plans are compiled with the real Plan Compiler from the
// Designer fixtures of the protocol server.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { createMatcher } from '../src/matcher.js';
import { createCapture } from '../src/capture.js';
import { createMetrics } from '../src/metrics.js';
import { startIngress } from '../src/ingress.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const STORE1 = fixture('online-store-api@1.0.0');
const STORE2 = fixture('online-store-api@2.0.0');
const WALLET1 = fixture('wallet-ledger-rpc@1.0.0');
const WALLET2 = fixture('wallet-ledger-rpc@2.0.0');
const FLEET1 = fixture('fleet-dispatch-realtime-api@1.0.0');
const FLEET2 = fixture('fleet-dispatch-realtime-api@2.0.0');

const serve = (S, T, extra = {}) => ({ protocolId: T.protocolId, name: T.name, type: T.type, supported: S, target: T, ...extra });

function compile(serves, { simulation = {}, ingress = [], systemPaths = ['/health'] } = {}) {
  return compilePlan({
    runId: 'run-dispatch',
    serviceId: 'svc',
    revision: 4,
    simulation,
    capture: { maxBodyBytes: 65536, redact: ['$.params.pin'], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths,
    topology: { ingress, egress: [], peers: { '127.0.0.1': 'client-app' }, ctlGateway: null },
    serves,
  });
}

const json = (v) => Buffer.from(JSON.stringify(v));
const byType = (plan, type) => plan.protocols.find((p) => p.type === type);

// ── selectProtocol ───────────────────────────────────────────────────────────

test('selectProtocol: single-protocol ports', async () => {
  const plan = await compile(
    [
      serve(STORE1, STORE2, { port: 8080 }),
      serve(WALLET1, WALLET2, { port: 8081 }),
      serve(FLEET1, FLEET2, { port: 8082 }),
    ],
    { ingress: [{ port: 8080, mode: 'protocol' }, { port: 8081, mode: 'protocol' }, { port: 8082, mode: 'protocol' }] },
  );
  const m = createMatcher(plan);
  const rest = byType(plan, 'rest');
  const rpc = byType(plan, 'jsonrpc');
  const ws = byType(plan, 'websocket');

  const a = m.selectProtocol({ method: 'GET', url: '/v2/products?limit=1', headers: {}, port: 8080 });
  assert.equal(a.type, 'rest');
  assert.equal(a.protocol, rest);

  const b = m.selectProtocol({ method: 'POST', url: '/v2/rpc', headers: { 'content-type': 'application/json' }, port: 8081 });
  assert.equal(b.type, 'jsonrpc');
  assert.equal(b.protocol, rpc);
  assert.ok(!b.needsBody);

  // Legacy (S) base path of the RPC protocol.
  assert.equal(m.selectProtocol({ method: 'POST', url: '/rpc', headers: {}, port: 8081 }).type, 'jsonrpc');

  // No protocol of the port owns the path.
  const c = m.selectProtocol({ method: 'POST', url: '/elsewhere', headers: {}, port: 8081 });
  assert.equal(c.protocol, null);
  assert.equal(c.type, null);

  // System paths never select a protocol.
  const sys = m.selectProtocol({ method: 'GET', url: '/health', headers: {}, port: 8081 });
  assert.equal(sys.protocol, null);
  assert.equal(sys.system, true);

  // WebSocket handshakes select the websocket protocol of the port.
  const d = m.selectProtocol({ method: 'GET', url: '/v1/trips/t1', headers: { Upgrade: 'websocket', Connection: 'Upgrade' }, port: 8082 });
  assert.equal(d.type, 'websocket');
  assert.equal(d.protocol, ws);

  // A plain GET on a WebSocket-only port is not routed to the websocket protocol.
  assert.equal(m.selectProtocol({ method: 'GET', url: '/v1/trips/t1', headers: {}, port: 8082 }).type, null);
  // An upgrade on a port without a websocket protocol.
  assert.equal(m.selectProtocol({ method: 'GET', url: '/v2/products', headers: { upgrade: 'websocket' }, port: 8080 }).type, null);
});

test('selectProtocol: ingress protocols lists take precedence over protocol ports', async () => {
  const plan = await compile([serve(STORE1, STORE2, { port: 7000 }), serve(WALLET1, WALLET2, { port: 7000 })], {
    ingress: [{ port: 7000, mode: 'protocol', protocols: [WALLET2.protocolId] }],
  });
  const m = createMatcher(plan);
  // Only the RPC protocol is listed: /v2/products is not under its base path.
  assert.equal(m.selectProtocol({ method: 'GET', url: '/v2/products', headers: {}, port: 7000 }).type, null);
  assert.equal(m.selectProtocol({ method: 'POST', url: '/v2/rpc', headers: {}, port: 7000 }).type, 'jsonrpc');
});

test('selectProtocol: REST and JSON-RPC sharing a base path are told apart by the body', async () => {
  const plan = await compile([
    serve(STORE1, STORE2, { port: 9000, basePath: '/api', targetBasePath: '/api' }),
    serve(WALLET1, WALLET2, { port: 9000, basePath: '/api', targetBasePath: '/api' }),
    serve(FLEET1, FLEET2, { port: 9000, basePath: '/api', targetBasePath: '/api' }),
  ]);
  const m = createMatcher(plan);
  const rest = byType(plan, 'rest');
  const rpc = byType(plan, 'jsonrpc');

  const sel = m.selectProtocol({ method: 'POST', url: '/api', headers: { 'content-type': 'application/json; charset=utf-8' }, port: 9000 });
  assert.equal(sel.needsBody, true);
  assert.equal(sel.protocol, null);
  assert.equal(sel.type, null);
  assert.deepEqual(new Set(sel.candidates), new Set([rest, rpc]));

  const single = m.selectProtocolByBody(json({ jsonrpc: '2.0', id: 1, method: 'account.get' }), sel.candidates);
  assert.equal(single.type, 'jsonrpc');
  assert.equal(single.protocol, rpc);
  const batch = m.selectProtocolByBody(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'a' }, { jsonrpc: '2.0', method: 'b' }]), sel.candidates);
  assert.equal(batch.type, 'jsonrpc');
  assert.equal(m.selectProtocolByBody({ jsonrpc: '2.0', method: 'x' }, sel).type, 'jsonrpc');
  const other = m.selectProtocolByBody(json({ name: 'order', jsonrpc: '1.0' }), sel.candidates);
  assert.equal(other.type, 'rest');
  assert.equal(other.protocol, rest);
  assert.equal(m.selectProtocolByBody(Buffer.from('not json'), sel.candidates).type, 'rest');
  assert.equal(m.selectProtocolByBody(json([]), sel.candidates).type, 'rest');

  // Requests that cannot be JSON-RPC calls do not need the body.
  assert.equal(m.selectProtocol({ method: 'GET', url: '/api/products', headers: {}, port: 9000 }).type, 'rest');
  assert.equal(m.selectProtocol({ method: 'POST', url: '/api/orders', headers: { 'content-type': 'text/plain' }, port: 9000 }).type, 'rest');
  // Upgrades on the shared port go to the websocket protocol.
  const up = m.selectProtocol({ method: 'GET', url: '/api/driver', headers: { upgrade: 'WebSocket' }, port: 9000 });
  assert.equal(up.type, 'websocket');
});

// ── matchRpc ─────────────────────────────────────────────────────────────────

test('matchRpc: known, added, removed and unknown methods (Wallet Ledger 1.0.0 -> 2.0.0)', async () => {
  const plan = await compile([serve(WALLET1, WALLET2, { port: 8081 })], { simulation: { unknownPolicy: 'reject' } });
  const m = createMatcher(plan);
  const rpc = plan.protocols[0];

  const known = m.matchRpc(rpc, 'account.get');
  assert.equal(known.key, 'account.get');
  assert.equal(known.operation.key, 'account.get');
  assert.equal(known.classification, known.operation.classification);
  assert.equal(known.decision, known.operation.decision);
  assert.equal(known.decidedBy, known.operation.decidedBy);
  assert.equal(known.reason, undefined);

  const added = m.matchRpc(rpc, 'hold.create');
  assert.equal(added.classification, 'added');
  assert.equal(added.decision, 'simulate');

  const removed = m.matchRpc(rpc, 'account.freeze');
  assert.equal(removed.classification, 'removed');
  assert.equal(removed.decision, 'reject');
  assert.ok(removed.operation);

  const unknown = m.matchRpc(rpc, 'no.such.method');
  assert.equal(unknown.key, 'no.such.method');
  assert.equal(unknown.operation, null);
  assert.equal(unknown.classification, 'unknown');
  assert.equal(unknown.decision, 'reject');
  assert.equal(unknown.decidedBy, 'policy');
  assert.equal(unknown.reason, 'unknown-operation');

  // Default unknownPolicy (bypass) and lookup by protocolId.
  const plan2 = await compile([serve(WALLET1, WALLET2)]);
  const u2 = createMatcher(plan2).matchRpc(WALLET2.protocolId, 'zzz');
  assert.equal(u2.decision, 'bypass');
  assert.equal(u2.classification, 'unknown');

  // 'adapt' is treated as 'bypass'.
  const op = plan2.protocols[0].operations.find((o) => o.key === 'account.get');
  op.decision = 'adapt';
  assert.equal(createMatcher(plan2).matchRpc(plan2.protocols[0], 'account.get').decision, 'bypass');
});

// ── matchChannel / matchWsMessage ────────────────────────────────────────────

test('matchChannel: target, legacy and unknown paths (Fleet 1.0.0 -> 2.0.0)', async () => {
  const plan = await compile([serve(FLEET1, FLEET2, { targetBasePath: '/v2' })]);
  const m = createMatcher(plan);
  const ws = plan.protocols[0];

  const t = m.matchChannel(ws, '/v2/trips/t-42');
  assert.equal(t.mode, 'target');
  assert.equal(t.channel.address, '/trips/{tripId}');
  assert.equal(t.channel.classification, 'present');
  assert.deepEqual(t.params, { tripId: 't-42' });
  assert.equal(t.upstreamPath, '/v1/trips/t-42');
  assert.equal(t.legacyPath, undefined);

  const z = m.matchChannel(ws, '/v2/ops/zones/z%201?token=1');
  assert.equal(z.channel.address, '/ops/zones/{zoneId}');
  assert.deepEqual(z.params, { zoneId: 'z 1' });
  assert.equal(z.upstreamPath, '/v1/ops/zones/z%201');

  const added = m.matchChannel(ws, '/v2/notifications');
  assert.equal(added.channel.classification, 'added');

  const legacy = m.matchChannel(ws, '/v1/driver');
  assert.equal(legacy.mode, 'legacy');
  assert.equal(legacy.channel.address, '/driver');
  assert.equal(legacy.upstreamPath, '/v1/driver');
  assert.equal(legacy.legacyPath, true);
  assert.equal(legacy.decision, 'bypass');

  assert.equal(m.matchChannel(ws, '/v2/nothing'), null);
  assert.equal(m.matchChannel(ws, '/v3/driver'), null);
  assert.equal(m.matchChannel(ws, '/v2/trips/a/b'), null);

  const strict = await compile([serve(FLEET1, FLEET2, { targetBasePath: '/v2' })], { simulation: { legacyPathPolicy: 'reject' } });
  const r = createMatcher(strict).matchChannel(strict.protocols[0], '/v1/driver');
  assert.equal(r.mode, 'legacy');
  assert.equal(r.decision, 'reject');
  assert.equal(r.reason, 'legacy-path');
});

test('matchChannel: channel removed in T', async () => {
  // The fixtures have no channel that exists only in S, so mark the messages of one channel as
  // removed (what the compiler emits for a channel missing in T) and let the matcher derive it.
  const plan = await compile([serve(FLEET1, FLEET2)]);
  delete plan.protocols[0].channels; // exercise the derivation fallback (plans without channels[])
  for (const op of plan.protocols[0].operations) {
    if (op.match.channel === '/notifications') op.classification = 'removed';
  }
  const m = createMatcher(plan);
  const ch = m.matchChannel(plan.protocols[0], '/v1/notifications');
  assert.equal(ch.mode, 'target');
  assert.equal(ch.channel.address, '/notifications');
  assert.equal(ch.channel.classification, 'removed');
  assert.equal(m.matchChannel(plan.protocols[0], '/v1/driver').channel.classification, 'present');
});

test('matchChannel uses plan channels[] when the compiler provides them', async () => {
  const plan = await compile([serve(FLEET1, FLEET2)]);
  plan.protocols[0].channels = [
    { address: '/driver', pattern: '^\\/driver$', literalSegments: 1, classification: 'added' },
  ];
  const m = createMatcher(plan);
  assert.equal(m.matchChannel(plan.protocols[0], '/v1/driver').channel.classification, 'added');
  assert.equal(m.matchChannel(plan.protocols[0], '/v1/connection'), null);
});

test('matchWsMessage finds operations by channel, sender and name', async () => {
  const plan = await compile([serve(FLEET1, FLEET2)]);
  const m = createMatcher(plan);
  const ws = plan.protocols[0];
  const eta = m.matchWsMessage(ws, '/trips/{tripId}', 'server', 'etaUpdated');
  assert.equal(eta.key, '/trips/{tripId} › etaUpdated');
  assert.equal(eta.classification, 'added');
  const watch = m.matchWsMessage(ws, '/trips/{tripId}', 'client', 'watchTrip');
  assert.equal(watch.key, '/trips/{tripId} › watchTrip');
  assert.equal(watch.decision, 'bypass');
  const surge = m.matchWsMessage(ws, '/ops/zones/{zoneId}', 'server', 'surgeChanged');
  assert.equal(surge.classification, 'removed');
  assert.equal(m.matchWsMessage(ws, '/trips/{tripId}', 'client', 'etaUpdated'), null);
  assert.equal(m.matchWsMessage(ws, '/trips/{tripId}', 'server', 'nope'), null);
  assert.equal(m.matchWsMessage(ws, '/nowhere', 'server', 'etaUpdated'), null);
});

// ── capture ──────────────────────────────────────────────────────────────────

const capPlan = {
  revision: 9,
  capture: { maxBodyBytes: 80, redact: ['$.params.pin', '$..secret'] },
};

test('capture.startEvent masks headers and JSON bodies and truncates', async () => {
  const c = createCapture(capPlan, { serviceId: 'svc', runId: 'run1' });
  const rec = c.startEvent({
    kind: 'jsonrpc',
    direction: 'ingress',
    peer: { from: 'app', to: 'svc' },
    batchId: 'B1',
    request: {
      method: 'POST',
      path: '/v2/rpc',
      headers: { Authorization: 'Bearer abcdefgh1234', 'X-Air-Span-Id': 'P1' },
      body: { jsonrpc: '2.0', id: 7, method: 'm', params: { pin: '1234' } },
      rpcId: 7,
    },
  });
  rec.setDecision({ decision: 'simulate', classification: 'added', decidedBy: 'classification', operationKey: 'm', protocolType: 'jsonrpc' });
  rec.setResponse({ status: 200, body: { jsonrpc: '2.0', id: 7, result: { secret: 'x', a: 'a'.repeat(150) } }, rpcError: { code: -1, message: 'boom' } });
  rec.setTransform([{ path: '$.a', action: 'copied' }]);
  rec.setTiming({ upstreamMs: 3 });
  const e = rec.finish();
  assert.equal(typeof e.then, 'undefined', 'finish() is synchronous without pending validation');
  assert.equal(e.kind, 'jsonrpc');
  assert.equal(e.phase, 'complete');
  assert.equal(e.runId, 'run1');
  assert.equal(e.serviceId, 'svc');
  assert.equal(e.planRevision, 9);
  assert.equal(e.batchId, 'B1');
  assert.equal(e.parentSpanId, 'P1');
  assert.equal(e.request.rpcId, 7);
  assert.equal(e.request.headers.authorization, 'Bearer ****1234');
  assert.deepEqual(JSON.parse(e.request.body), { jsonrpc: '2.0', id: 7, method: 'm', params: { pin: '****' } });
  assert.equal(e.request.truncated, false);
  assert.equal(e.response.status, 200);
  assert.deepEqual(e.response.rpcError, { code: -1, message: 'boom' });
  assert.equal(e.response.truncated, true);
  assert.ok(e.response.bodySize > 80);
  assert.ok(e.response.body.includes('"secret":"****"'), e.response.body);
  assert.ok(!e.response.body.includes('"x"'));
  assert.equal(e.decision, 'simulate');
  assert.equal(e.operationKey, 'm');
  assert.equal(e.protocolType, 'jsonrpc');
  assert.deepEqual(e.transform, [{ path: '$.a', action: 'copied' }]);
  assert.equal(e.timing.upstreamMs, 3);
  assert.ok(e.endTs instanceof Date);
});

test('capture.startEvent ws-message: text frames, trace id, validation promise', async () => {
  const c = createCapture(capPlan, { serviceId: 'svc', runId: 'run1' });
  const rec = c.startEvent({
    kind: 'ws-message',
    direction: 'ingress',
    traceId: 'T-1',
    connectionId: 'C-1',
    request: { wsDirection: 'client', wsMessage: 'hello' },
  });
  rec.setRequestBody('{"type":"hello","secret":"s"}');
  rec.setValidation(Promise.resolve([{ where: 'request', path: '/x', message: 'bad' }]));
  rec.setError('adapt-failed', 'nope');
  const e = await rec.finish();
  assert.equal(e.traceId, 'T-1');
  assert.equal(e.connectionId, 'C-1');
  assert.equal(e.request.wsDirection, 'client');
  assert.equal(e.request.wsMessage, 'hello');
  assert.deepEqual(JSON.parse(e.request.body), { type: 'hello', secret: '****' });
  assert.equal(e.validation.length, 1);
  assert.deepEqual(e.error, { code: 'adapt-failed', message: 'nope' });

  const plain = c.startEvent({ kind: 'ws-message', request: { wsDirection: 'server', body: 'just text' } }).finish();
  assert.equal(plain.request.body, 'just text');
  assert.equal(plain.request.encoding, 'utf-8');
  const bin = c.startEvent({ kind: 'ws-message', request: { body: Buffer.from([0xff, 0xfe, 0x00]) } }).finish();
  assert.equal(bin.request.encoding, 'base64');
  // A truncated, unparsable JSON frame is still redacted as a JSON prefix.
  const long = c.startEvent({ kind: 'ws-message', request: { body: `{"secret":"${'z'.repeat(150)}"}` } }).finish();
  assert.equal(long.request.truncated, true);
  assert.ok(!long.request.body.includes('zzz'), long.request.body);
});

test('capture.openConnection: open and closed events share _id = connectionId', () => {
  const c = createCapture(capPlan, { serviceId: 'svc', runId: 'run1' });
  const conn = c.openConnection({
    direction: 'ingress',
    peer: { from: 'app', to: 'svc' },
    request: { path: '/v2/trips/t1', headers: { cookie: 'sid=abcdef' } },
  });
  assert.ok(conn.connectionId);
  assert.ok(conn.traceId);
  conn.setDecision({ decision: 'simulate', classification: 'added', operationKey: '/trips/{tripId}', protocolType: 'websocket' });
  conn.setSubprotocol('fleet.v2');
  conn.setResponse(101, {});
  const open = conn.openEvent();
  assert.equal(open._id, conn.connectionId);
  assert.equal(open.phase, 'open');
  assert.equal(open.kind, 'ws-connection');
  assert.equal(open.request.method, 'GET');
  assert.equal(open.request.headers.cookie, '****cdef');
  assert.equal(open.decision, 'simulate');
  assert.equal(open.operationKey, '/trips/{tripId}');
  assert.equal(open.ws.subprotocol, 'fleet.v2');
  const closed = conn.closedEvent({ closeCode: 1000, closeReason: 'bye', messagesIn: 3, messagesOut: 5, error: { code: 'parse-error', message: 'x' } });
  assert.equal(closed._id, open._id);
  assert.equal(closed.phase, 'closed');
  assert.equal(closed.traceId, open.traceId);
  assert.deepEqual(closed.ws, { subprotocol: 'fleet.v2', closeCode: 1000, closeReason: 'bye', messagesIn: 3, messagesOut: 5 });
  assert.deepEqual(closed.error, { code: 'parse-error', message: 'x' });
  // The open snapshot is not mutated by the close.
  assert.equal(open.phase, 'open');
  assert.equal(open.ws.messagesIn, 0);

  const bypass = c.openConnection({ connectionId: 'fixed', request: { path: '/x' } }).openEvent();
  assert.equal(bypass._id, 'fixed');
  assert.equal(bypass.decision, 'bypass');
});

// ── metrics ──────────────────────────────────────────────────────────────────

test('metrics ignore jsonrpc-batch envelopes and open phases', () => {
  const m = createMetrics();
  const base = { direction: 'ingress', peer: { from: 'a', to: 'b' }, decision: 'simulate', response: { status: 200 }, timing: { totalMs: 2 } };
  assert.equal(m.record({ ...base, kind: 'jsonrpc-batch', phase: 'complete', operationKey: null }), false);
  assert.equal(m.record({ ...base, kind: 'ws-connection', phase: 'open', operationKey: '/trips/{tripId}' }), false);
  assert.equal(m.record({ ...base, kind: 'jsonrpc', phase: 'complete', operationKey: 'account.get' }), true);
  assert.equal(m.record({ ...base, kind: 'ws-connection', phase: 'closed', operationKey: '/trips/{tripId}' }), true);
  assert.equal(m.record({ ...base, kind: 'ws-message', phase: 'complete', operationKey: '/trips/{tripId} › etaUpdated' }), true);
  const snap = m.snapshot();
  assert.deepEqual(snap.counters.map((c) => c.key.operationKey).sort(), ['/trips/{tripId}', '/trips/{tripId} › etaUpdated', 'account.get']);
  assert.equal(snap.gauges.wsConnections, 0);
});

// ── ingress smoke test ───────────────────────────────────────────────────────

const seen = [];
const upgraded = new Set();
let target;

function startTarget() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        seen.push({ method: req.method, url: req.url, headers: req.headers, body });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ target: true, url: req.url, echo: body }));
      });
    });
    server.on('upgrade', (req, socket) => {
      upgraded.add(socket);
      socket.on('close', () => upgraded.delete(socket));
      socket.on('end', () => socket.end());
      seen.push({ method: req.method, url: req.url, upgrade: true });
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

async function waitFor(fn, ms = 2000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const ingest = { events: [], enqueue(e) { this.events.push(e); return true; } };
const metrics = { gauges: {}, record() { return true; }, adjust(n, d) { this.gauges[n] = (this.gauges[n] || 0) + d; } };
const ingresses = [];

async function startFor(plan) {
  const ing = await startIngress({
    cfg: { serviceId: 'svc', runId: 'run-dispatch' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics,
  });
  ingresses.push(ing);
  return ing.listeners[0].port;
}

let splitPort;
let sharedPort;

before(async () => {
  target = await startTarget();
  const up = target.address().port;
  const split = await compile(
    [serve(STORE1, STORE2, { port: 0 }), serve(WALLET1, WALLET2, { port: 0 }), serve(FLEET1, FLEET2, { port: 0 })],
    { ingress: [{ port: 0, mode: 'protocol', targetPort: up }] },
  );
  splitPort = await startFor(split);
  const shared = await compile(
    [
      serve(STORE1, STORE2, { port: 0, basePath: '/api', targetBasePath: '/api' }),
      serve(WALLET1, WALLET2, { port: 0, basePath: '/api', targetBasePath: '/api' }),
    ],
    { ingress: [{ port: 0, mode: 'protocol', targetPort: up }], simulation: { overrides: [{ operation: 'POST /orders', decision: 'bypass' }] } },
  );
  sharedPort = await startFor(shared);
});

after(async () => {
  for (const i of ingresses) await i.close();
  for (const s of upgraded) s.destroy();
  target.closeAllConnections();
  await new Promise((r) => target.close(r));
});

test('ingress: a JSON-RPC POST reaches the JSON-RPC handler', async () => {
  // Unknown method: unknownPolicy (bypass) forwards it unchanged on the S path.
  const call = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'custom.ping', params: { accountId: 'a1' } });
  const n = seen.length;
  const r = await request(splitPort, 'POST', '/v2/rpc', { headers: { 'content-type': 'application/json' }, body: call });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'bypass');
  assert.ok(r.headers['x-air-trace-id']);
  const got = seen.slice(n).find((s) => s.url === '/rpc');
  assert.ok(got, 'Target received the call on the S path');
  assert.equal(got.body, call);
  const e = await waitFor(() => ingest.events.find((x) => x.traceId === r.headers['x-air-trace-id']));
  assert.equal(e.kind, 'jsonrpc');
  assert.equal(e.decision, 'bypass');
  assert.equal(e.decidedBy, 'policy');
  assert.equal(e.decisionReason, 'unknown-operation');
  assert.equal(e.protocolType, 'jsonrpc');
  assert.equal(e.request.body, call);

  // A changed method is simulated locally.
  const m = seen.length;
  const s = await request(splitPort, 'POST', '/v2/rpc', {
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account.get', params: { accountId: 'a1' } }),
  });
  assert.equal(s.headers['x-air-decision'], 'simulate');
  assert.equal(JSON.parse(s.body).id, 2);
  assert.equal(seen.length, m);
});

test('ingress: REST traffic is unchanged next to JSON-RPC and WebSocket protocols', async () => {
  const n = seen.length;
  const r = await request(splitPort, 'GET', '/v2/categories?x=1');
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'bypass');
  assert.ok(seen.slice(n).some((s) => s.url === '/v1/categories?x=1'), 'T base path rewritten to S');
  const e = await waitFor(() => ingest.events.find((x) => x.traceId === r.headers['x-air-trace-id']));
  assert.equal(e.operationKey, 'GET /categories');
  assert.equal(e.protocolType, 'rest');
  assert.deepEqual(e.rewrite, { from: '/v2/categories', to: '/v1/categories?x=1' });

  // Simulated REST operation (added in T) still synthesizes locally.
  const before = seen.length;
  const s = await request(splitPort, 'GET', '/v2/orders/o1/payments');
  assert.equal(s.headers['x-air-decision'], 'simulate');
  assert.equal(seen.length, before);
});

test('ingress: WebSocket upgrades on a protocol listener reach the WebSocket handler', async () => {
  // Unknown channel path: unknownPolicy bypass = raw passthrough to the Target.
  const sock = net.connect(splitPort, '127.0.0.1');
  await new Promise((r) => sock.once('connect', r));
  sock.write('GET /v1/no-such-channel HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  let buf = '';
  sock.on('data', (d) => { buf += d.toString(); });
  await waitFor(() => buf.includes('\r\n\r\n'));
  assert.match(buf, /^HTTP\/1\.1 101/);
  assert.match(buf, /x-air-decision: bypass/i);
  sock.write('ping');
  await waitFor(() => buf.includes('echo:ping'));
  sock.destroy();
  const e = await waitFor(() => ingest.events.find((x) => x.request?.path === '/v1/no-such-channel'));
  assert.equal(e.decision, 'bypass');
  assert.equal(e.classification, 'unknown');
  assert.equal(e.decisionReason, 'unknown-operation');
  assert.equal(e.response.status, 101);

  // Known channel: the proxy terminates the connection itself, so an invalid handshake is refused
  // before any Target connection is made.
  const n = seen.length;
  const bad = net.connect(splitPort, '127.0.0.1');
  await new Promise((r) => bad.once('connect', r));
  bad.write('GET /v1/trips/t1 HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  let out = '';
  bad.on('data', (d) => { out += d.toString(); });
  await waitFor(() => out.includes('\r\n\r\n'));
  bad.destroy();
  assert.match(out, /^HTTP\/1\.1 400/);
  assert.equal(seen.length, n);
  const w = await waitFor(() => ingest.events.find((x) => x.kind === 'ws-connection' && x.request?.path === '/v1/trips/t1'));
  assert.equal(w.operationKey, '/trips/{tripId}');
  assert.equal(w.error.code, 'invalid-handshake');
});

test('ingress: shared base path - the body decides and is forwarded intact', async () => {
  const call = JSON.stringify({ jsonrpc: '2.0', id: 'x', method: 'custom.list' });
  const n = seen.length;
  const r = await request(sharedPort, 'POST', '/api', { headers: { 'content-type': 'application/json' }, body: call });
  assert.equal(r.status, 200);
  const got = seen.slice(n).find((s) => s.url === '/api');
  assert.ok(got);
  assert.equal(got.body, call);
  assert.equal(got.headers['content-length'], String(Buffer.byteLength(call)));
  const e = await waitFor(() => ingest.events.find((x) => x.traceId === r.headers['x-air-trace-id']));
  assert.equal(e.kind, 'jsonrpc');
  assert.equal(e.decisionReason, 'unknown-operation');
  assert.equal(e.request.body, call);

  // A REST body on the same base path takes the REST path, with the pre-read body forwarded.
  const order = JSON.stringify({ customerId: 'c1', items: [] });
  const m = seen.length;
  const o = await request(sharedPort, 'POST', '/api/orders', { headers: { 'content-type': 'application/json' }, body: order });
  assert.equal(o.headers['x-air-decision'], 'bypass');
  const up = seen.slice(m).find((s) => s.url === '/api/orders');
  assert.ok(up);
  assert.equal(up.body, order);
  const oe = await waitFor(() => ingest.events.find((x) => x.traceId === o.headers['x-air-trace-id']));
  assert.equal(oe.operationKey, 'POST /orders');
  assert.equal(oe.request.body, order);
  assert.equal(oe.request.bodySize, Buffer.byteLength(order));

  // Requests that cannot be JSON-RPC calls skip the body check.
  const t = await request(sharedPort, 'GET', '/api/categories');
  assert.equal(t.headers['x-air-decision'], 'bypass');
});
