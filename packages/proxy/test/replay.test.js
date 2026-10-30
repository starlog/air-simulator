// Event replay on the proxy (docs/m4-contracts.md §X3): the 'replay' control handler of main.js, replay.js,
// capture (replayOf, x-air-replay-of stripped), ingress (x-air-event-id on replayed answers only) and ws.js
// replayToTarget.
//
// Contract test: requests are built by the Protocol Server's buildReplayRequest (relative import: worktrees
// resolve workspace packages to the main checkout) from events recorded by a real in-process ingress, then fed
// to the handler, which sends them back through the same ingress to an in-process Target. Plans are compiled by
// the real Plan Compiler from the Designer fixtures. The server side (createReplay) is driven with a fake store
// and a control channel that forwards to the handler and rejects like the real one on { ok: false } acks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { buildReplayRequest, createReplay } from '../../protocol-server/server/replay/index.js';
import { HttpError } from '../../protocol-server/server/errors.js';
import { startIngress, trustedReplayOf, upstreamRequestHeaders, EVENT_ID_HEADER } from '../src/ingress.js';
import { createCapture, REPLAY_HEADER } from '../src/capture.js';
import { createMetrics } from '../src/metrics.js';
import { createControlHandlers, createPlanValidators } from '../src/main.js';
import { openConnectionIds, replayToTarget, injectMessage } from '../src/ws.js';
import { handleReplay, replayRequest, replayTarget, hostHeaderPort } from '../src/replay.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const STORE_S = fixture('online-store-api@1.1.0');
const STORE_T = fixture('online-store-api@2.0.0');
const WALLET_S = fixture('wallet-ledger-rpc@1.1.0');
const WALLET_T = fixture('wallet-ledger-rpc@2.0.0');
const FLEET_S = fixture('fleet-dispatch-realtime-api@1.0.0');
const FLEET_T = fixture('fleet-dispatch-realtime-api@2.0.0');

const RUN = 'run-replay';
const OWNER = { id: 'u-owner', role: 'member' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(5);
  }
}

// ── in-process Target: HTTP (S under /v1, JSON-RPC under /rpc) + WebSocket ───────

const seen = [];
const wsConns = [];
let target;

function targetHandler(req, res) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: text });
    const buf = Buffer.from(JSON.stringify({ ok: true, method: req.method, url: req.url, echo: text || null }));
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': buf.length });
    res.end(buf);
  });
}

function startTarget() {
  target = http.createServer(targetHandler);
  const wss = new WebSocketServer({ noServer: true });
  target.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const conn = { url: req.url, ws, received: [] };
      wsConns.push(conn);
      ws.on('message', (data, isBinary) => conn.received.push({ data: Buffer.from(data), isBinary }));
    });
  });
  return new Promise((resolve) => target.listen(0, '127.0.0.1', () => resolve(target.address().port)));
}

// ── proxy stacks (one ingress per service) ─────────────────────────────────────

const stacks = new Map(); // serviceId -> { plan, ingress, port, events, handlers }
const allEvents = () => [...stacks.values()].flatMap((s) => s.events);

async function startStack(serviceId, S, T, { simulation = {} } = {}) {
  const plan = await compilePlan({
    runId: RUN,
    serviceId,
    revision: 1,
    simulation: { overrides: [], stubs: [], ...simulation },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol', targetPort: target.address().port }], egress: [], peers: {}, ctlGateway: null },
    serves: [{ protocolId: T.protocolId, name: T.name, type: T.type, supported: S, target: T }],
  });
  plan.ingress = [{ port: 0, mode: 'protocol', targetPort: target.address().port }];
  const events = [];
  const capture = createCapture(plan, { serviceId, runId: RUN });
  const validators = createPlanValidators(plan);
  const ingress = await startIngress({
    cfg: { serviceId, runId: RUN },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => validators,
    capture: () => capture,
    ingest: { enqueue: (e) => events.push(e) },
    metrics: createMetrics(),
  });
  const state = { plan, ingressListeners: ingress.listeners };
  const handlers = createControlHandlers({
    cfg: { serviceId, runId: RUN },
    ips: { sim: '127.0.0.1' },
    state,
    planClient: { get: async () => plan },
    ingest: { flush: async () => {}, queueLength: () => 0, dropped: () => 0 },
    metrics: createMetrics(),
    shutdown: () => {},
  });
  const stack = { serviceId, plan, ingress, port: ingress.listeners[0].port, events, handlers, state };
  stacks.set(serviceId, stack);
  return stack;
}

/** Server-side replay service on a fake store; the control channel forwards to the proxy handler. */
const commands = [];
const replayService = createReplay({
  store: {
    runs: { get: async (id) => (id === RUN ? { _id: RUN, status: 'running', owner: { id: OWNER.id } } : null) },
    events: { get: async (id) => allEvents().find((e) => String(e._id) === String(id)) || null },
  },
  ingest: {
    control: {
      async send(runId, serviceId, command) {
        commands.push({ runId, serviceId, command });
        const stack = stacks.get(serviceId);
        if (!stack) throw new Error(`control channel not connected: ${runId}/${serviceId}`);
        try {
          return await stack.handlers[command.type]({ ...command, requestId: `rq-${commands.length}` });
        } catch (err) {
          // ingest/index.js rejects { ok: false } acks with the ack error text.
          throw new Error(err.message);
        }
      },
    },
  },
  auth: { audit: async () => {} },
});

/** One HTTP exchange against an ingress. */
function call(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = { ...headers };
    if (payload) {
      h['content-type'] ??= 'application/json';
      h['content-length'] = payload.length;
    }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = text ? JSON.parse(text) : undefined;
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

/** Sends a request and returns the answer plus the recorded event (matched by trace id). */
async function recorded(stack, method, path, opts) {
  const r = await call(stack.port, method, path, opts);
  const traceId = r.headers['x-air-trace-id'];
  const e = await waitFor(() => stack.events.find((x) => x.traceId === traceId && !x.batchId));
  return { r, e };
}

const eventById = (id) => waitFor(() => allEvents().find((x) => x._id === id));

let store;
let wallet;
let fleet;

before(async () => {
  await startTarget();
  store = await startStack('store-api', STORE_S, STORE_T);
  wallet = await startStack('wallet', WALLET_S, WALLET_T);
  fleet = await startStack('fleet-gw', FLEET_S, FLEET_T);
});

const clients = new Set();
after(async () => {
  for (const c of clients) c.terminate();
  for (const s of stacks.values()) await s.ingress.close();
  for (const c of wsConns) c.ws.terminate();
  target.closeAllConnections?.();
  await new Promise((r) => target.close(r));
});

// ── HTTP / REST ────────────────────────────────────────────────────────────────

test("main.js registers the 'replay' control handler", () => {
  assert.equal(typeof store.handlers.replay, 'function');
});

test('REST bypass with a body: replayed through ingress to the Target; new event has replayOf and the same decision', async () => {
  const mark = seen.length;
  const { r, e } = await recorded(store, 'POST', '/v2/products/p1/reviews?lang=en', {
    headers: { authorization: 'Bearer secret-token-1234', 'x-request-tag': 'orig' },
    body: { rating: 5, comment: 'great' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.headers[EVENT_ID_HEADER], undefined, 'ordinary answers carry no x-air-event-id');
  assert.equal(e.decision, 'bypass');
  assert.equal(e.replayOf, undefined);

  const { request, skippedHeaders } = buildReplayRequest(e);
  assert.ok(skippedHeaders.includes('authorization'), 'the masked authorization header is not replayed');
  const ack = await store.handlers.replay({ type: 'replay', requestId: 'rq-1', eventId: e._id, request });
  assert.equal(ack.ok, true);
  assert.equal(typeof ack.eventId, 'string');
  assert.notEqual(ack.eventId, e._id);

  const n = await eventById(ack.eventId);
  assert.equal(n.replayOf, e._id);
  assert.equal(n.kind, 'http');
  assert.equal(n.direction, 'ingress');
  assert.equal(n.decision, e.decision);
  assert.equal(n.decidedBy, e.decidedBy);
  assert.equal(n.operationKey, e.operationKey);
  assert.equal(n.request.method, 'POST');
  assert.equal(n.request.path, '/v2/products/p1/reviews');
  assert.equal(n.request.query, 'lang=en');
  assert.equal(n.request.body, e.request.body);
  assert.equal(n.request.headers['x-request-tag'], 'orig');
  assert.equal(n.request.headers[REPLAY_HEADER], undefined, 'recorded headers never contain x-air-replay-of');
  assert.equal(n.response.headers[EVENT_ID_HEADER], ack.eventId, 'the replayed answer carried x-air-event-id');
  assert.equal(n.response.status, 200);

  const up = seen.slice(mark);
  assert.equal(up.length, 2, 'the Target received the original and the replay');
  assert.equal(up[1].url, up[0].url);
  assert.equal(up[1].body, up[0].body);
  assert.equal(up[1].headers[REPLAY_HEADER], undefined, 'the Target never sees x-air-replay-of');
  assert.equal(up[1].headers.authorization, undefined);
});

test('REST simulate and reject decisions are reproduced', async () => {
  for (const [method, path, decision] of [
    ['GET', '/v2/products/p7', 'simulate'],
    ['POST', '/v2/products/p7/archive', 'simulate'],
    ['DELETE', '/v2/products/p7', 'reject'],
  ]) {
    const { r, e } = await recorded(store, method, path);
    assert.equal(e.decision, decision, `${method} ${path}`);
    const { request } = buildReplayRequest(e);
    const ack = await store.handlers.replay({ type: 'replay', eventId: e._id, request });
    const n = await eventById(ack.eventId);
    assert.equal(n.replayOf, e._id);
    assert.equal(n.decision, decision);
    assert.equal(n.decidedBy, e.decidedBy);
    assert.equal(n.operationKey, e.operationKey);
    assert.equal(n.response.status, r.status);
  }
});

test('server createReplay → control → proxy handler: route answer { eventId, replayOf, skippedHeaders }', async () => {
  const { e } = await recorded(store, 'GET', '/v2/categories', { headers: { cookie: 'sid=abcdef123456', connection: 'keep-alive' } });
  assert.equal(e.decision, 'bypass');
  const answer = await replayService.replay(RUN, e._id, { user: OWNER });
  assert.equal(answer.replayOf, e._id);
  assert.ok(answer.skippedHeaders.includes('cookie'));
  const last = commands.at(-1);
  assert.equal(last.serviceId, 'store-api');
  assert.equal(last.command.type, 'replay');
  assert.equal(last.command.eventId, e._id);
  const n = await eventById(answer.eventId);
  assert.equal(n.replayOf, e._id);
  assert.equal(n.decision, 'bypass');
  assert.equal(n.request.headers.cookie, undefined);
});

// ── JSON-RPC ───────────────────────────────────────────────────────────────────

test('JSON-RPC single call: replayed as a jsonrpc event with replayOf and the same decision', async () => {
  const { e } = await recorded(wallet, 'POST', '/v2/rpc', { body: { jsonrpc: '2.0', id: 7, method: 'account.get', params: { accountId: 'acc-1' } } });
  assert.equal(e.kind, 'jsonrpc');
  const { request } = buildReplayRequest(e);
  assert.equal(request.kind, 'http');
  const ack = await wallet.handlers.replay({ type: 'replay', eventId: e._id, request });
  const n = await eventById(ack.eventId);
  assert.equal(n.kind, 'jsonrpc');
  assert.equal(n.replayOf, e._id);
  assert.equal(n.decision, e.decision);
  assert.equal(n.decidedBy, e.decidedBy);
  assert.equal(n.operationKey, 'account.get');
  assert.equal(n.request.rpcId, 7);
  assert.equal(n.request.headers[REPLAY_HEADER], undefined);
});

test('JSON-RPC batch: replayed as a jsonrpc-batch event with replayOf; elements reference the new batch', async () => {
  const batch = [
    { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'acc-1' } },
    { jsonrpc: '2.0', id: 2, method: 'system.ping', params: {} },
  ];
  const r = await call(wallet.port, 'POST', '/v2/rpc', { body: batch });
  const traceId = r.headers['x-air-trace-id'];
  const e = await waitFor(() => wallet.events.find((x) => x.traceId === traceId && x.kind === 'jsonrpc-batch'));
  const elems = await waitFor(() => {
    const l = wallet.events.filter((x) => x.batchId === e._id);
    return l.length === 2 ? l : null;
  });
  const answer = await replayService.replay(RUN, e._id, { user: OWNER });
  const n = await eventById(answer.eventId);
  assert.equal(n.kind, 'jsonrpc-batch');
  assert.equal(n.replayOf, e._id);
  assert.equal(n.decision, e.decision);
  const newElems = await waitFor(() => {
    const l = wallet.events.filter((x) => x.batchId === n._id);
    return l.length === 2 ? l : null;
  });
  const byOp = (l) => Object.fromEntries(l.map((x) => [x.operationKey, x.decision]));
  assert.deepEqual(byOp(newElems), byOp(elems));
  assert.equal(byOp(newElems)['system.ping'], 'reject');
});

// ── WebSocket ──────────────────────────────────────────────────────────────────

function connect(path) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${fleet.port}${path}`);
    clients.add(ws);
    const inbox = [];
    ws.on('message', (data, isBinary) => inbox.push({ text: Buffer.from(data).toString('utf8'), isBinary }));
    ws.once('open', () => resolve({ ws, inbox }));
    ws.once('error', (err) => {
      if (ws.readyState !== WebSocket.OPEN) reject(err);
    });
  });
}

async function openOn(path) {
  const c = await connect(path);
  const open = await waitFor(() => fleet.events.find((e) => e.kind === 'ws-connection' && e.phase === 'open' && e.request.path === path));
  await waitFor(() => openConnectionIds().includes(open._id));
  const t = await waitFor(() => wsConns.find((x) => x.url === path.replace(/^\/v1/, '/v1')));
  return { ...c, connectionId: open._id, target: t };
}

const wsMessages = (connectionId, dir) =>
  fleet.events.filter((e) => e.kind === 'ws-message' && e.connectionId === connectionId && e.request.wsDirection === dir);

test('WS client direction: the frame is replayed to the Target over the open connection (same decision)', async () => {
  const c = await openOn('/v1/ops/zones/z1');
  const frame = JSON.stringify({ type: 'watchZone', data: { requestId: 'req-1' } });
  c.ws.send(frame);
  await waitFor(() => c.target.received.length === 1);
  const e = await waitFor(() => wsMessages(c.connectionId, 'client')[0]);
  assert.equal(e.decision, 'bypass');

  const { request } = buildReplayRequest(e);
  assert.equal(request.kind, 'ws-message');
  assert.equal(request.wsDirection, 'client');
  const ack = await fleet.handlers.replay({ type: 'replay', eventId: e._id, request });
  assert.equal(ack.ok, true);
  await waitFor(() => c.target.received.length === 2);
  assert.equal(c.target.received[1].data.toString('utf8'), frame);
  assert.equal(c.target.received[1].isBinary, false);

  const n = await eventById(ack.eventId);
  assert.equal(n.kind, 'ws-message');
  assert.equal(n.connectionId, c.connectionId);
  assert.equal(n.replayOf, e._id);
  assert.equal(n.decision, e.decision);
  assert.equal(n.decidedBy, e.decidedBy);
  assert.equal(n.operationKey, e.operationKey);
  assert.equal(n.request.wsDirection, 'client');
  assert.equal(n.request.body, frame);

  // Binary frame: only bodyBase64 is recorded; replayed as a binary frame.
  const bytes = Buffer.from([0, 1, 2, 250, 251]);
  c.ws.send(bytes, { binary: true });
  await waitFor(() => c.target.received.length === 3);
  const b = await waitFor(() => wsMessages(c.connectionId, 'client').find((x) => x.request.encoding === 'base64'));
  const rb = buildReplayRequest(b).request;
  assert.equal(rb.payload, undefined);
  const ackB = await fleet.handlers.replay({ type: 'replay', eventId: b._id, request: rb });
  await waitFor(() => c.target.received.length === 4);
  assert.equal(c.target.received[3].isBinary, true);
  assert.deepEqual(c.target.received[3].data, bytes);
  assert.equal((await eventById(ackB.eventId)).replayOf, b._id);

  // Replays are not counted as client messages.
  c.ws.close();
  const closed = await waitFor(() => fleet.events.find((x) => x._id === c.connectionId && x.phase === 'closed'));
  assert.equal(closed.ws.messagesIn, 2);
});

test('WS server direction: the recorded frame is unwrapped and injected to the client with replayOf', async () => {
  const c = await openOn('/v1/ops/zones/z2');
  const frame = JSON.stringify({ type: 'zoneStats', data: { zoneId: 'z2', onlineDrivers: 12, openRequests: 3 } });
  c.target.ws.send(frame);
  await waitFor(() => c.inbox.length === 1);
  const e = await waitFor(() => wsMessages(c.connectionId, 'server')[0]);
  assert.equal(e.request.wsMessage, 'zoneStats');

  const answer = await replayService.replay(RUN, e._id, { user: OWNER });
  assert.equal(answer.replayOf, e._id);
  await waitFor(() => c.inbox.length === 2);
  assert.deepEqual(JSON.parse(c.inbox[1].text), JSON.parse(frame), 'the client receives the recorded message again');

  const n = await eventById(answer.eventId);
  assert.equal(n.replayOf, e._id);
  assert.equal(n.request.wsDirection, 'server');
  assert.equal(n.request.wsMessage, 'zoneStats');
  assert.equal(n.decidedBy, 'override');
  assert.equal(n.decisionReason, 'replay');
  assert.equal(c.target.received.length, 0, 'nothing is sent to the Target');
  c.ws.close();
});

// ── errors ─────────────────────────────────────────────────────────────────────

test('WS replay on a closed connection: replay-failed connection-not-found (server: 409)', async () => {
  const c = await openOn('/v1/ops/zones/z3');
  c.ws.send(JSON.stringify({ type: 'watchZone', data: { requestId: 'req-3' } }));
  const e = await waitFor(() => wsMessages(c.connectionId, 'client')[0]);
  c.ws.close();
  await waitFor(() => !openConnectionIds().includes(c.connectionId));

  const { request } = buildReplayRequest(e);
  await assert.rejects(fleet.handlers.replay({ type: 'replay', eventId: e._id, request }), (err) => {
    assert.match(err.message, /^replay-failed: connection-not-found/);
    return true;
  });
  await assert.rejects(replayService.replay(RUN, e._id, { user: OWNER }), (err) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status ?? err.statusCode, 409);
    assert.equal(err.code, 'connection-not-found');
    return true;
  });
  assert.throws(() => replayToTarget({ connectionId: c.connectionId, payload: 'x' }), (err) => err.code === 'connection-not-found');
});

test('WS server replay of a message not on the channel: replay-failed message-not-found (server: 502)', async () => {
  const c = await openOn('/v1/ops/zones/z4');
  const request = {
    kind: 'ws-message',
    wsDirection: 'server',
    connectionId: c.connectionId,
    message: 'etaUpdated',
    payload: JSON.stringify({ type: 'etaUpdated', data: {} }),
  };
  await assert.rejects(fleet.handlers.replay({ type: 'replay', eventId: 'evt-x', request }), /^Error: replay-failed: message-not-found/);
  // A frame of another message than the recorded name cannot be unwrapped as that message.
  await assert.rejects(
    handleReplay({ eventId: 'evt-y', request: { ...request, message: 'zoneStats' } }, {}),
    /replay-failed: invalid-frame/,
  );
  // ws.inject keeps its behaviour.
  assert.throws(() => injectMessage({ connectionId: c.connectionId, message: 'nope' }), (err) => err.message === 'message-not-found');
  c.ws.close();
});

test('command validation: eventId and request are required, unknown kinds are refused', async () => {
  await assert.rejects(store.handlers.replay({ type: 'replay', request: { kind: 'http', method: 'GET', path: '/' } }), /replay-failed: eventId is required/);
  await assert.rejects(store.handlers.replay({ type: 'replay', eventId: 'e1' }), /replay-failed: request is required/);
  await assert.rejects(store.handlers.replay({ type: 'replay', eventId: 'e1', request: { kind: 'tcp' } }), /replay-failed: unsupported request kind tcp/);
  await assert.rejects(
    store.handlers.replay({ type: 'replay', eventId: 'e1', request: { kind: 'ws-message', wsDirection: 'client' } }),
    /replay-failed: connection-not-found/,
  );
});

test('HTTP replay failures: no ingress listener, refused connection, missing x-air-event-id', async () => {
  const request = { kind: 'http', method: 'GET', path: '/v2/categories', query: '', headers: {} };
  await assert.rejects(replayRequest(request, { eventId: 'e1', ips: { sim: '127.0.0.1' }, plan: { ingress: [{ port: 6379, mode: 'tcp' }] } }), /replay-failed: no-ingress-listener/);

  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const deadPort = closed.address().port;
  await new Promise((r) => closed.close(r));
  await assert.rejects(
    replayRequest(request, { eventId: 'e1', ips: { sim: '127.0.0.1' }, listeners: [{ direction: 'ingress', port: deadPort, mode: 'protocol' }] }),
    /replay-failed: .*ECONNREFUSED/,
  );

  // A listener that is not an air-proxy ingress answers without x-air-event-id.
  const plain = http.createServer((req, res) => res.end('ok'));
  await new Promise((r) => plain.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(
      replayRequest(request, { eventId: 'e1', ips: { sim: '127.0.0.1' }, listeners: [{ direction: 'ingress', port: plain.address().port, mode: 'http' }] }),
      /replay-failed: ingress did not report the replayed event/,
    );
  } finally {
    plain.closeAllConnections?.();
    await new Promise((r) => plain.close(r));
  }
});

// ── pure helpers ───────────────────────────────────────────────────────────────

test('replayTarget: explicit port, Host header port (80 without one), else the first listener', () => {
  const deps = { ips: { sim: '10.1.0.2', ctl: '10.0.0.5' }, listeners: [{ direction: 'ingress', port: 8080, mode: 'protocol' }, { direction: 'ingress', port: 80, mode: 'http' }, { direction: 'ingress', port: 6379, mode: 'tcp' }] };
  assert.deepEqual(replayTarget({ headers: { host: 'orders:8080' } }, deps), { host: '10.1.0.2', port: 8080 });
  assert.deepEqual(replayTarget({ headers: { host: 'orders' } }, deps), { host: '10.1.0.2', port: 80 });
  assert.deepEqual(replayTarget({ headers: { host: 'orders:9999' } }, deps), { host: '10.1.0.2', port: 8080 });
  assert.deepEqual(replayTarget({ headers: {}, port: 80 }, deps), { host: '10.1.0.2', port: 80 });
  assert.deepEqual(replayTarget({ headers: { host: 'x:6379' } }, deps), { host: '10.1.0.2', port: 8080 }, 'tcp listeners are never used');
  assert.deepEqual(replayTarget({ headers: {} }, { ips: { ctl: '10.0.0.5' }, plan: { ingress: [{ port: 3000, mode: 'http' }] } }), { host: '10.0.0.5', port: 3000 });
  assert.equal(hostHeaderPort('[::1]:8443'), 8443);
  assert.equal(hostHeaderPort('[::1]'), null);
  assert.equal(hostHeaderPort('svc'), null);
});

test('trustedReplayOf: the marker counts only on connections the proxy opened to itself', () => {
  const req = (remoteAddress, localAddress, v = 'evt-1') => ({ headers: { [REPLAY_HEADER]: v }, socket: { remoteAddress, localAddress } });
  assert.equal(trustedReplayOf(req('10.1.0.2', '10.1.0.2')), 'evt-1');
  assert.equal(trustedReplayOf(req('::ffff:10.1.0.2', '10.1.0.2')), 'evt-1');
  assert.equal(trustedReplayOf(req('10.1.0.3', '10.1.0.2')), null, 'a client cannot tag its own request as a replay');
  assert.equal(trustedReplayOf(req('10.1.0.2', '10.1.0.2', ' ')), null);
  assert.equal(trustedReplayOf({ headers: {}, socket: { remoteAddress: 'a', localAddress: 'a' } }), null);
});

test('capture: x-air-replay-of is stripped from recorded headers; replayOf only from the explicit info', () => {
  const capture = createCapture({ revision: 1 }, { serviceId: 'svc', runId: RUN });
  const a = capture.startHttp({ method: 'GET', path: '/', headers: { [REPLAY_HEADER]: 'evt-1', 'x-other': '1' } });
  assert.equal(a.event.request.headers[REPLAY_HEADER], undefined);
  assert.equal(a.event.request.headers['x-other'], '1');
  assert.equal(a.event.replayOf, undefined);
  const b = capture.startHttp({ method: 'GET', path: '/', headers: { [REPLAY_HEADER]: 'evt-1' }, replayOf: 'evt-1' });
  assert.equal(b.event.replayOf, 'evt-1');
  const c = capture.startEvent({ kind: 'ws-message', replayOf: 'evt-2', request: { path: '/', headers: {} } });
  assert.equal(c.event.replayOf, 'evt-2');
  assert.equal(upstreamRequestHeaders({ [REPLAY_HEADER]: 'evt-1', accept: '*/*' })[REPLAY_HEADER], undefined);
});
