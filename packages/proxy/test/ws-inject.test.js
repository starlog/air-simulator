// WS inject (§X8): connection registry in ws.js and the 'ws.inject' control command of main.js.
// Fleet Dispatch Realtime API S=1.0.0 -> T=2.0.0 compiled by the real Plan Compiler, an in-process
// ws Target and real ws clients talking to the proxy ingress.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { startIngress } from '../src/ingress.js';
import { createMetrics } from '../src/metrics.js';
import { injectMessage, openConnectionIds } from '../src/ws.js';
import { createControlHandlers } from '../src/main.js';
import { connectControl } from '../src/control.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const FLEET1 = fixture('fleet-dispatch-realtime-api@1.0.0');
const FLEET2 = fixture('fleet-dispatch-realtime-api@2.0.0');

const ETA = '/trips/{tripId} › etaUpdated';

function compile(S, T, targetPort) {
  return compilePlan({
    runId: 'run-inject',
    serviceId: 'fleet-gw',
    revision: 1,
    simulation: {},
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol', targetPort }], egress: [], peers: { '127.0.0.1': 'driver-app' }, ctlGateway: null },
    serves: [{ protocolId: T.protocolId, name: T.name, type: T.type, supported: S, target: T }],
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

// ── Target (S 1.0.0 ws server that only accepts connections) ────────────────

const targetConns = [];
let targetServer;
function startTarget() {
  targetServer = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true });
  targetServer.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const conn = { url: req.url, ws, received: [] };
      targetConns.push(conn);
      ws.on('message', (data) => conn.received.push(data.toString()));
    });
  });
  return new Promise((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve(targetServer.address().port)));
}

// ── Proxy ────────────────────────────────────────────────────────────────────

const ingest = {
  events: [],
  enqueue(e) {
    this.events.push(e);
    return true;
  },
};
let ingress;
let port;
let plan;

const clients = new Set();
function connect(path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    clients.add(ws);
    const inbox = [];
    ws.on('message', (data) => {
      const text = data.toString();
      let msg = null;
      try {
        msg = JSON.parse(text);
      } catch {
        // raw text
      }
      inbox.push({ text, msg });
    });
    ws.once('open', () => resolve({ ws, inbox }));
    ws.once('error', (err) => {
      if (ws.readyState !== WebSocket.OPEN) reject(err);
    });
  });
}
const ofType = (c, type) => c.inbox.filter((m) => m.msg && m.msg.type === type);

/** Opens a client on a path and returns it with the proxy connectionId (ws-connection open event _id). */
async function openOn(path) {
  const c = await connect(path);
  const open = await waitFor(() => ingest.events.find((e) => e.kind === 'ws-connection' && e.phase === 'open' && e.request.path === path));
  await waitFor(() => openConnectionIds().includes(open._id));
  return { ...c, connectionId: open._id };
}

const handlers = createControlHandlers({
  cfg: { serviceId: 'fleet-gw', runId: 'run-inject' },
  ips: {},
  state: { plan: null },
  planClient: { get: async () => null },
  ingest: { flush: async () => {}, queueLength: () => 0, dropped: () => 0 },
  metrics: createMetrics(),
  shutdown: () => {},
});

before(async () => {
  const targetPort = await startTarget();
  plan = await compile(FLEET1, FLEET2, targetPort);
  ingress = await startIngress({
    cfg: { serviceId: 'fleet-gw', runId: 'run-inject' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics: createMetrics(),
  });
  port = ingress.listeners[0].port;
});

after(async () => {
  for (const c of clients) c.terminate();
  await ingress.close();
  for (const c of targetConns) c.ws.terminate();
  targetServer.closeAllConnections?.();
  await new Promise((r) => targetServer.close(r));
});

// ── Tests ────────────────────────────────────────────────────────────────────

test('plan: etaUpdated is a server message of /trips/{tripId}, watchTrip a client one', () => {
  const ws = plan.protocols[0];
  assert.equal(ws.type, 'websocket');
  const eta = ws.operations.find((o) => o.key === ETA);
  assert.ok(eta, 'etaUpdated is in the plan');
  assert.equal(eta.match.direction ?? eta.direction, 'server');
  assert.ok(eta.target, 'etaUpdated has a T message');
  const watch = ws.operations.find((o) => o.key === '/trips/{tripId} › watchTrip');
  assert.equal(watch.match.direction ?? watch.direction, 'client');
});

test("control 'ws.inject' (handler map): etaUpdated reaches the client and is recorded as an injected ws-message", async () => {
  assert.equal(typeof handlers['ws.inject'], 'function', "main.js registers 'ws.inject'");
  const c = await openOn('/v1/trips/t-1');
  await waitFor(() => targetConns.find((x) => x.url === '/v1/trips/t-1'));

  const result = await handlers['ws.inject']({ type: 'ws.inject', requestId: 'r-1', connectionId: c.connectionId, message: ETA });
  assert.equal(result.ok, true);
  assert.equal(typeof result.eventId, 'string');

  const got = await waitFor(() => ofType(c, 'etaUpdated')[0]);
  assert.deepEqual(Object.keys(got.msg.data).sort(), ['etaSec', 'target', 'tripId', 'ts'], 'T sample payload in the typed envelope');

  const e = await waitFor(() => ingest.events.find((x) => x._id === result.eventId));
  assert.equal(e.kind, 'ws-message');
  assert.equal(e.connectionId, c.connectionId);
  assert.equal(e.decision, 'simulate');
  assert.equal(e.decidedBy, 'override');
  assert.equal(e.decisionReason, 'injected');
  assert.equal(e.operationKey, ETA);
  assert.equal(e.request.wsDirection, 'server');
  assert.equal(e.request.wsMessage, 'etaUpdated');
  assert.equal(e.protocolType, 'websocket');
  assert.equal(JSON.parse(e.request.body).type, 'etaUpdated');
  assert.equal(e.error, undefined);

  // Nothing is sent to the Target for an injected frame.
  const tconn = targetConns.find((x) => x.url === '/v1/trips/t-1');
  assert.equal(tconn.received.length, 0);
  c.ws.close();
});

test('injectMessage: an explicit payload replaces the sample', async () => {
  const c = await openOn('/v1/trips/t-2');
  const payload = { tripId: 't-2', etaSec: 42, target: 'dropoff', ts: '2026-10-29T10:00:00Z' };
  const { eventId } = injectMessage({ connectionId: c.connectionId, message: ETA, payload });
  const got = await waitFor(() => ofType(c, 'etaUpdated')[0]);
  assert.deepEqual(got.msg, { type: 'etaUpdated', data: payload });
  const e = await waitFor(() => ingest.events.find((x) => x._id === eventId));
  assert.equal(e.decidedBy, 'override');
  assert.equal(e.decisionReason, 'injected');
  c.ws.close();
});

test('errors: unknown connection, client-direction message, closed connection', async () => {
  await assert.rejects(handlers['ws.inject']({ type: 'ws.inject', connectionId: 'no-such-connection', message: ETA }), (err) => {
    assert.equal(err.code, 'connection-not-found');
    assert.equal(err.message, 'connection-not-found');
    return true;
  });

  const c = await openOn('/v1/trips/t-3');
  const msgsOf = () => ingest.events.filter((e) => e.kind === 'ws-message' && e.connectionId === c.connectionId).length;
  assert.throws(
    () => injectMessage({ connectionId: c.connectionId, message: '/trips/{tripId} › watchTrip' }),
    (err) => err.code === 'message-not-server-direction' && err.message === 'message-not-server-direction',
  );
  await assert.rejects(
    handlers['ws.inject']({ type: 'ws.inject', connectionId: c.connectionId, message: '/trips/{tripId} › watchTrip' }),
    (err) => err.code === 'message-not-server-direction',
  );
  // A message of another channel is not on this connection.
  assert.throws(() => injectMessage({ connectionId: c.connectionId, message: '/notifications › noticePublished' }), (err) => err.code === 'message-not-found');
  assert.throws(() => injectMessage({ connectionId: c.connectionId, message: '/trips/{tripId} › nope' }), (err) => err.code === 'message-not-found');
  await sleep(50);
  assert.equal(msgsOf(), 0, 'failed injects record no event');
  assert.equal(c.inbox.length, 0);

  // Closed connections leave the registry.
  const closed = new Promise((r) => c.ws.once('close', r));
  c.ws.close();
  await closed;
  await waitFor(() => !openConnectionIds().includes(c.connectionId));
  assert.throws(() => injectMessage({ connectionId: c.connectionId, message: ETA }), (err) => err.code === 'connection-not-found');
});

test('control channel: ws.inject acks { ok: true, eventId } and the error code as the ack error', async () => {
  const c = await openOn('/v1/trips/t-4');
  const acks = [];
  const encoder = new TextEncoder();
  let served = false;
  const commands = [
    { type: 'ws.inject', requestId: 'q-ok', connectionId: c.connectionId, message: ETA },
    { type: 'ws.inject', requestId: 'q-missing', connectionId: 'gone', message: ETA },
    { type: 'ws.inject', requestId: 'q-dir', connectionId: c.connectionId, message: '/trips/{tripId} › watchTrip' },
  ];
  const fakeFetch = async (url, init = {}) => {
    if (String(url).endsWith('/control/ack')) {
      acks.push(JSON.parse(init.body));
      return new Response('{}', { status: 200 });
    }
    if (served) return new Promise(() => {});
    served = true;
    const body = new ReadableStream({
      start(ctrl) {
        for (const cmd of commands) ctrl.enqueue(encoder.encode(`event: command\ndata: ${JSON.stringify(cmd)}\n\n`));
        init.signal?.addEventListener('abort', () => ctrl.error(new Error('aborted')), { once: true });
      },
    });
    return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const control = connectControl({ ingestUrl: 'http://ingest.invalid', token: 't' }, handlers, { fetch: fakeFetch, onError: () => {} });
  try {
    await waitFor(() => acks.length === 3);
    const byId = Object.fromEntries(acks.map((a) => [a.requestId, a]));
    assert.equal(byId['q-ok'].ok, true);
    assert.equal(byId['q-ok'].result.ok, true);
    assert.equal(typeof byId['q-ok'].result.eventId, 'string');
    assert.deepEqual(byId['q-missing'], { requestId: 'q-missing', ok: false, error: 'connection-not-found' });
    assert.deepEqual(byId['q-dir'], { requestId: 'q-dir', ok: false, error: 'message-not-server-direction' });
    await waitFor(() => ofType(c, 'etaUpdated').length === 1);
    const e = await waitFor(() => ingest.events.find((x) => x._id === byId['q-ok'].result.eventId));
    assert.equal(e.decisionReason, 'injected');
  } finally {
    control.close();
    c.ws.close();
  }
});
