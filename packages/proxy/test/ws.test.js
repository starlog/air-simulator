// WebSocket ingress (FR-5.3, FR-5-F, AC-12): contract test against the real Plan Compiler output.
// Fleet Dispatch Realtime API S=1.0.0 -> T=2.0.0 from the Designer fixtures, an in-process ws Target
// that behaves like an S 1.0.0 server, and real ws clients talking to the proxy ingress.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { startIngress } from '../src/ingress.js';
import { createMetrics } from '../src/metrics.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const FLEET1 = fixture('fleet-dispatch-realtime-api@1.0.0');
const FLEET2 = fixture('fleet-dispatch-realtime-api@2.0.0');

const TRIGGERS = [
  { message: '/trips/{tripId} › etaUpdated', interval: 200 },
  { message: '/notifications › noticePublished', onConnect: true },
];

function compile(S, T, { simulation = {}, targetPort } = {}) {
  return compilePlan({
    runId: 'run-ws',
    serviceId: 'fleet-gw',
    revision: 3,
    simulation: { triggers: TRIGGERS, ...simulation },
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

// ── S 1.0.0 Target ───────────────────────────────────────────────────────────

const target = { upgrades: [], conns: [] };
let targetServer;
let targetWss;

const S_TRIP = {
  tripId: '3f1c2a9e-0d5b-4c1e-9a77-1b2c3d4e5f60',
  status: 'waiting',
  pickup: { lat: 37.5, lng: 127.0, accuracyM: 5 },
  dropoff: { lat: 37.6, lng: 127.1 },
  requestedAt: '2026-10-28T09:30:00Z',
};

/** Replies like an S 1.0.0 server would (typed envelope { type, data }). */
function behave(conn, msg) {
  const send = (type, data) => conn.ws.send(JSON.stringify({ type, data }));
  if (msg.type === 'hello') {
    send('welcome', { requestId: msg.data.requestId, connectionId: '0b9c2f4e-1111-4222-8333-944455556666', userId: 'u1', channels: ['/driver'], heartbeatSec: 20 });
  } else if (msg.type === 'goOnline') {
    send('driverStatusChanged', { requestId: msg.data.requestId, status: 'available' });
  } else if (msg.type === 'watchTrip') {
    send('tripSnapshot', { requestId: msg.data.requestId, trip: S_TRIP });
  }
}

function startTarget() {
  targetServer = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  targetWss = new WebSocketServer({ noServer: true, handleProtocols: (offers) => (offers.has('fleet.v1') ? 'fleet.v1' : false) });
  targetServer.on('upgrade', (req, socket, head) => {
    target.upgrades.push({ url: req.url, headers: req.headers });
    if (req.url.includes('forbidden')) {
      const body = JSON.stringify({ error: 'forbidden' });
      socket.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
      return;
    }
    targetWss.handleUpgrade(req, socket, head, (ws) => {
      const conn = { url: req.url, ws, received: [], closed: null, protocol: ws.protocol };
      target.conns.push(conn);
      ws.on('message', (data, isBinary) => {
        if (isBinary) {
          conn.received.push({ binary: Buffer.from(data) });
          return;
        }
        const text = data.toString();
        let msg = null;
        try {
          msg = JSON.parse(text);
        } catch {
          // keep the raw text
        }
        conn.received.push({ text, msg });
        if (msg) behave(conn, msg);
      });
      ws.on('close', (code, reason) => {
        conn.closed = { code, reason: reason.toString() };
      });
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
const metrics = createMetrics();
const gaugeLog = [];
const adjust = metrics.adjust;
metrics.adjust = (name, delta) => {
  adjust(name, delta);
  gaugeLog.push({ name, delta, value: metrics.snapshot().gauges[name] });
};
const ingresses = [];

async function startProxy(plan) {
  const ing = await startIngress({
    cfg: { serviceId: 'fleet-gw', runId: 'run-ws' },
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

const clients = new Set();

/** Opens a client. Resolves { ws, inbox, protocol, headers } or { status, headers, body } for a refused handshake. */
function connect(port, path, protocols) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols);
    clients.add(ws);
    const inbox = [];
    let headers = {};
    ws.on('upgrade', (res) => {
      headers = res.headers;
    });
    ws.on('message', (data, isBinary) => {
      if (isBinary) inbox.push({ at: Date.now(), binary: Buffer.from(data) });
      else {
        const text = data.toString();
        let msg = null;
        try {
          msg = JSON.parse(text);
        } catch {
          // raw text
        }
        inbox.push({ at: Date.now(), text, msg });
      }
    });
    ws.on('unexpected-response', (req, res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        req.destroy();
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() });
      });
    });
    ws.once('open', () => resolve({ ws, inbox, protocol: ws.protocol, headers }));
    ws.once('error', (err) => {
      if (ws.readyState !== WebSocket.OPEN) reject(err);
    });
  });
}

const closeOf = (ws) =>
  new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) resolve({ code: null, reason: '' });
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
const send = (c, type, data) => c.ws.send(JSON.stringify({ type, data }));
const ofType = (c, type) => c.inbox.filter((m) => m.msg && m.msg.type === type);
const connEvents = (connectionId) => ingest.events.filter((e) => e.connectionId === connectionId);

let targetPort;
let port;
let virtualPort;
let removedPort;
let plan;

before(async () => {
  targetPort = await startTarget();
  plan = await compile(FLEET1, FLEET2, { targetPort, simulation: { enumMap: { status: { waiting: 'driver_arrived' } } } });
  port = await startProxy(plan);

  const virtualPlan = await compile(null, FLEET2, { targetPort });
  virtualPort = await startProxy(virtualPlan);

  // S with a channel that T no longer has: the compiler classifies it 'removed'.
  const sWithLegacy = structuredClone(FLEET1);
  sWithLegacy.spec.channels.push({
    id: 'legacy-feed',
    address: '/legacy-feed',
    description: '',
    messages: [{ id: 'm1', name: 'feedItem', direction: 'server', summary: '', description: '', reply: '', payload: { type: 'object', properties: [] } }],
  });
  const removedPlan = await compile(sWithLegacy, FLEET2, { targetPort });
  assert.equal(removedPlan.protocols[0].channels.find((c) => c.address === '/legacy-feed').classification, 'removed');
  removedPort = await startProxy(removedPlan);
});

after(async () => {
  for (const c of clients) c.terminate();
  for (const i of ingresses) await i.close();
  for (const c of target.conns) c.ws.terminate();
  targetServer.closeAllConnections?.();
  await new Promise((r) => targetServer.close(r));
});

// ── Tests ────────────────────────────────────────────────────────────────────

test('plan: compiled channels, wire and triggers are what the proxy consumes', () => {
  const ws = plan.protocols[0];
  assert.equal(ws.type, 'websocket');
  assert.equal(ws.wire.envelope, 'typed');
  assert.equal(ws.channels.find((c) => c.address === '/notifications').classification, 'added');
  const eta = ws.operations.find((o) => o.key === '/trips/{tripId} › etaUpdated');
  assert.deepEqual(eta.triggers, [{ intervalMs: 200 }]);
  assert.equal(ws.operations.find((o) => o.key === '/driver › locationUpdate').classification, 'changed');
  assert.equal(plan.policies.changedClientPolicy, 'forward');
  assert.equal(plan.policies.changedPushPolicy, 'synthesize');
});

test('AC-12: a T locationUpdate reaches the Target in S shape with a transform list', async () => {
  const c = await connect(port, '/v1/driver');
  await waitFor(() => target.conns.find((x) => x.url === '/v1/driver' && !x.closed));
  const tconn = target.conns.filter((x) => x.url === '/v1/driver').at(-1);
  send(c, 'locationUpdate', {
    position: { lat: 37.4979, lng: 127.0276, accuracyM: 12.7 },
    headingDeg: 92.5,
    speedKmh: 31.5,
    batteryPct: 77,
    ts: '2026-10-28T09:30:00Z',
  });
  const got = await waitFor(() => tconn.received.find((r) => r.msg?.type === 'locationUpdate'));
  assert.deepEqual(got.msg.data, {
    position: { lat: 37.4979, lng: 127.0276, accuracyM: 13 },
    speedKmh: 31.5,
    ts: '2026-10-28T09:30:00Z',
  });
  assert.equal('headingDeg' in got.msg.data, false);

  const e = await waitFor(() => ingest.events.find((x) => x.kind === 'ws-message' && x.operationKey === '/driver › locationUpdate'));
  assert.equal(e.request.wsDirection, 'client');
  assert.equal(e.request.wsMessage, 'locationUpdate');
  assert.equal(e.classification, 'changed');
  assert.equal(e.decision, 'bypass');
  assert.equal(e.decidedBy, 'policy');
  assert.equal(e.routeKey, '/driver|client|locationUpdate');
  assert.equal(e.planRevision, 3);
  assert.equal(e.protocolType, 'websocket');
  assert.ok(e.transform.some((t) => t.path === 'headingDeg' && t.action === 'removed'));
  assert.ok(e.transform.some((t) => t.path === 'batteryPct' && t.action === 'removed'));
  assert.ok(e.transform.some((t) => t.path === 'position.accuracyM' && t.action === 'coerced' && t.from === 12.7 && t.to === 13));
  assert.equal(JSON.parse(e.request.body).data.headingDeg, 92.5, 'the event keeps the frame the client sent');
  assert.equal(JSON.parse(e.response.body).data.position.accuracyM, 13, 'and the frame sent to the Target');

  // Unchanged / cosmetic client messages are forwarded unchanged; replies come from the Target.
  send(c, 'goOnline', { requestId: 'r-1', vehicleId: 'v-1' });
  const status = await waitFor(() => ofType(c, 'driverStatusChanged')[0]);
  assert.deepEqual(status.msg.data, { requestId: 'r-1', status: 'available' });
  c.ws.close();
});

test('AC-12: Target pushes are synthesized to the T shape (coerced enum, number accuracyM)', async () => {
  const c = await connect(port, '/v1/trips/t-77');
  const tconn = await waitFor(() => target.conns.find((x) => x.url === '/v1/trips/t-77'));
  // tripStatusChanged (changed): S status 'waiting' is not a T value -> enumMap 'driver_arrived'.
  tconn.ws.send(JSON.stringify({ type: 'tripStatusChanged', data: { tripId: S_TRIP.tripId, status: 'waiting', ts: '2026-10-28T09:31:00Z' } }));
  const st = await waitFor(() => ofType(c, 'tripStatusChanged')[0]);
  assert.deepEqual(st.msg.data, { tripId: S_TRIP.tripId, status: 'driver_arrived', ts: '2026-10-28T09:31:00Z' });
  const se = await waitFor(() => ingest.events.find((x) => x.operationKey === '/trips/{tripId} › tripStatusChanged'));
  assert.equal(se.request.wsDirection, 'server');
  assert.ok(se.transform.some((t) => t.path === 'status' && t.action === 'coerced' && t.from === 'waiting' && t.to === 'driver_arrived'));

  // driverLocation (changed via GeoPoint): in these fixtures accuracyM is integer in S and number in T,
  // so a pushed 12.7 is already valid T and is copied (the integer coercion happens on the client side).
  tconn.ws.send(JSON.stringify({ type: 'driverLocation', data: { position: { lat: 37.5, lng: 127.0, accuracyM: 12.7 }, ts: '2026-10-28T09:32:00Z' } }));
  const loc = await waitFor(() => ofType(c, 'driverLocation')[0]);
  assert.equal(loc.msg.data.position.accuracyM, 12.7);

  // watchTrip -> tripSnapshot from the Target: Trip.status 'waiting' -> T enum, T shape returned.
  send(c, 'watchTrip', { requestId: 'w-1' });
  const snap = await waitFor(() => ofType(c, 'tripSnapshot')[0]);
  assert.equal(snap.msg.data.requestId, 'w-1');
  assert.equal(snap.msg.data.trip.tripId, S_TRIP.tripId);
  assert.ok(['searching', 'driver_assigned', 'driver_arrived', 'in_progress', 'completed', 'canceled'].includes(snap.msg.data.trip.status));
  c.ws.close();
});

test('AC-12: etaUpdated arrives repeatedly at the configured interval', async () => {
  const c = await connect(port, '/v1/trips/t-eta');
  await sleep(750);
  const eta = ofType(c, 'etaUpdated');
  assert.ok(eta.length >= 2 && eta.length <= 5, `got ${eta.length} etaUpdated messages`);
  for (let i = 1; i < eta.length; i++) {
    const gap = eta[i].at - eta[i - 1].at;
    assert.ok(gap >= 120 && gap <= 450, `gap ${gap} ms`);
  }
  const data = eta[0].msg.data;
  assert.deepEqual(Object.keys(data).sort(), ['etaSec', 'target', 'tripId', 'ts']);
  assert.equal(data.target, 'pickup');
  const e = await waitFor(() => ingest.events.find((x) => x.operationKey === '/trips/{tripId} › etaUpdated'));
  assert.equal(e.decision, 'simulate');
  assert.equal(e.classification, 'added');
  assert.equal(e.request.wsDirection, 'server');
  assert.match(e.decisionReason, /interval/);

  // Timers stop with the connection.
  const closed = closeOf(c.ws);
  c.ws.close();
  await closed;
  const n = ofType(c, 'etaUpdated').length;
  await sleep(450);
  assert.equal(ofType(c, 'etaUpdated').length, n);
});

test('AC-12: /v1/notifications is a synthesized channel (noticePublished on connect, no Target connection)', async () => {
  const before = target.upgrades.length;
  const c = await connect(port, '/v1/notifications', ['fleet.v2', 'fleet.v1']);
  assert.equal(c.protocol, 'fleet.v2', 'synthesized channels choose the first offer');
  assert.equal(c.headers['x-air-decision'], 'simulate');
  const notice = await waitFor(() => ofType(c, 'noticePublished')[0], 500);
  assert.equal(c.inbox[0].msg.type, 'noticePublished', 'the first frame on the channel');
  assert.deepEqual(Object.keys(notice.msg.data).sort(), ['audience', 'body', 'noticeId', 'publishedAt', 'requiresAck', 'severity', 'title']);

  // Client messages get their synthesized replies (same-named fields echoed).
  send(c, 'ackNotice', { requestId: 'a-1', noticeId: 'n-9' });
  const ack = await waitFor(() => ofType(c, 'noticeAcked')[0]);
  assert.deepEqual(ack.msg.data, { requestId: 'a-1', noticeId: 'n-9' });
  assert.equal(target.upgrades.length, before, 'no Target connection was made');

  const closed = closeOf(c.ws);
  c.ws.close(1000, 'done');
  await closed;
  const ce = await waitFor(() => ingest.events.find((x) => x.kind === 'ws-connection' && x.phase === 'closed' && x.operationKey === '/notifications'));
  assert.equal(ce.decision, 'simulate');
  assert.equal(ce.classification, 'added');
  assert.equal(ce.ws.subprotocol, 'fleet.v2');
  assert.equal(ce.ws.messagesIn, 1);
  assert.equal(ce.ws.messagesOut, 2);
  const msgs = connEvents(ce._id).filter((x) => x.kind === 'ws-message');
  assert.deepEqual(msgs.map((m) => m.request.wsMessage).sort(), ['ackNotice', 'noticeAcked', 'noticePublished']);
  assert.ok(msgs.every((m) => m.decision === 'simulate'));
});

test('removed channel handshake -> 404 and a reject ws-connection event', async () => {
  const before = target.upgrades.length;
  const r = await connect(removedPort, '/v1/legacy-feed');
  assert.equal(r.status, 404);
  assert.equal(r.headers['x-air-decision'], 'reject');
  assert.equal(target.upgrades.length, before);
  const e = await waitFor(() => ingest.events.find((x) => x.kind === 'ws-connection' && x.operationKey === '/legacy-feed'));
  assert.equal(e.decision, 'reject');
  assert.equal(e.classification, 'removed');
  assert.equal(e.response.status, 404);
  assert.equal(e.request.method, 'GET');
  assert.equal(e.request.path, '/v1/legacy-feed');
});

test('subprotocol: the Target chooses among the client offers; offers and trace id are forwarded', async () => {
  const c = await connect(port, '/v1/connection', ['fleet.v2', 'fleet.v1']);
  assert.equal(c.protocol, 'fleet.v1');
  const up = target.upgrades.filter((u) => u.url === '/v1/connection').at(-1);
  assert.equal(up.headers['sec-websocket-protocol'], 'fleet.v2, fleet.v1');
  assert.equal(up.headers['x-air-trace-id'], c.headers['x-air-trace-id']);
  assert.equal(c.headers['x-air-decision'], 'bypass');
  const tconn = target.conns.filter((x) => x.url === '/v1/connection').at(-1);
  assert.equal(tconn.protocol, 'fleet.v1');

  // No offers: no subprotocol on either side.
  const plain = await connect(port, '/v1/connection');
  assert.equal(plain.protocol, '');
  c.ws.close();
  plain.ws.close();
});

test('close codes and reasons propagate both ways', async () => {
  const c = await connect(port, '/v1/ops/zones/z1');
  const tconn = await waitFor(() => target.conns.find((x) => x.url === '/v1/ops/zones/z1' && !x.closed));
  const done = closeOf(c.ws);
  c.ws.close(4001, 'client bye');
  await done;
  await waitFor(() => tconn.closed);
  assert.deepEqual(tconn.closed, { code: 4001, reason: 'client bye' });

  const c2 = await connect(port, '/v1/ops/zones/z2');
  const t2 = await waitFor(() => target.conns.find((x) => x.url === '/v1/ops/zones/z2' && !x.closed));
  const got = closeOf(c2.ws);
  t2.ws.close(4002, 'server bye');
  assert.deepEqual(await got, { code: 4002, reason: 'server bye' });

  const e = await waitFor(() => ingest.events.find((x) => x.kind === 'ws-connection' && x.phase === 'closed' && x.request.path === '/v1/ops/zones/z2'));
  assert.equal(e.ws.closeCode, 4002);
  assert.equal(e.ws.closeReason, 'server bye');
});

test('binary frames and unparsable envelopes pass through with parse-error', async () => {
  const c = await connect(port, '/v1/ops/zones/z3');
  const tconn = await waitFor(() => target.conns.find((x) => x.url === '/v1/ops/zones/z3'));
  c.ws.send('this is not json');
  c.ws.send(JSON.stringify({ kind: 'no type field' }));
  c.ws.send(Buffer.from([0xff, 1, 0xfe]), { binary: true });
  await waitFor(() => tconn.received.length >= 3);
  assert.equal(tconn.received[0].text, 'this is not json');
  assert.equal(tconn.received[1].text, '{"kind":"no type field"}');
  assert.deepEqual([...tconn.received[2].binary], [0xff, 1, 0xfe]);

  tconn.ws.send('server text');
  tconn.ws.send(Buffer.from([9, 8]), { binary: true });
  await waitFor(() => c.inbox.length >= 2);
  assert.equal(c.inbox[0].text, 'server text');
  assert.deepEqual([...c.inbox[1].binary], [9, 8]);

  const evs = await waitFor(() => {
    const list = ingest.events.filter((x) => x.kind === 'ws-message' && x.request.path === '/v1/ops/zones/z3');
    return list.length >= 5 ? list : null;
  });
  assert.ok(evs.every((x) => x.error?.code === 'parse-error'));
  assert.ok(evs.every((x) => x.decision === 'bypass'));
  assert.equal(evs.find((x) => x.request.wsDirection === 'client' && x.request.encoding === 'base64').request.body, Buffer.from([0xff, 1, 0xfe]).toString('base64'));
  c.ws.close();
});

test('a failed Target handshake returns its status and body (upstream-handshake-failed)', async () => {
  const r = await connect(port, '/v1/ops/zones/forbidden');
  assert.equal(r.status, 403);
  assert.deepEqual(JSON.parse(r.body), { error: 'forbidden' });
  assert.equal(r.headers['x-air-decision'], 'bypass');
  const e = await waitFor(() => ingest.events.find((x) => x.kind === 'ws-connection' && x.request.path === '/v1/ops/zones/forbidden'));
  assert.equal(e.error.code, 'upstream-handshake-failed');
  assert.equal(e.response.status, 403);
});

test('unknown channel paths follow unknownPolicy bypass (raw passthrough)', async () => {
  const c = await connect(port, '/v1/somewhere-else');
  assert.equal(c.headers['x-air-decision'], 'bypass');
  const tconn = await waitFor(() => target.conns.find((x) => x.url === '/v1/somewhere-else'));
  c.ws.send('raw');
  await waitFor(() => tconn.received.some((r) => r.text === 'raw'));
  const done = closeOf(c.ws);
  c.ws.close();
  await done;
  const e = await waitFor(() => ingest.events.find((x) => x.request?.path === '/v1/somewhere-else'));
  assert.equal(e.kind, 'http');
  assert.equal(e.decision, 'bypass');
  assert.equal(e.classification, 'unknown');
  assert.equal(e.decisionReason, 'unknown-operation');
  assert.equal(e.response.status, 101);
});

test('virtual plan: every channel is synthesized without a Target', async () => {
  const before = target.upgrades.length;
  const c = await connect(virtualPort, '/v1/driver');
  assert.equal(c.headers['x-air-decision'], 'simulate');
  send(c, 'goOnline', { requestId: 'vr-1', vehicleId: 'v-9' });
  const st = await waitFor(() => ofType(c, 'driverStatusChanged')[0]);
  assert.equal(st.msg.data.requestId, 'vr-1');
  assert.equal(st.msg.data.status, 'offline');
  const n = await connect(virtualPort, '/v1/notifications');
  await waitFor(() => ofType(n, 'noticePublished')[0]);
  assert.equal(target.upgrades.length, before);
  const e = await waitFor(() => ingest.events.find((x) => x.kind === 'ws-connection' && x.request.path === '/v1/driver' && x.decision === 'simulate'));
  assert.equal(e.classification, 'added');
  c.ws.close();
  n.ws.close();
});

test('events: ws-connection open/closed share _id, ws-message per message, wsConnections gauge', async () => {
  await waitFor(() => metrics.snapshot().gauges.wsConnections === 0);
  const mark = gaugeLog.length;
  const c = await connect(port, '/v1/connection', ['fleet.v1']);
  await waitFor(() => metrics.snapshot().gauges.wsConnections === 1);
  send(c, 'hello', { requestId: 'h-1', token: 'tok', role: 'driver' });
  const welcome = await waitFor(() => ofType(c, 'welcome')[0]);
  assert.equal(welcome.msg.data.requestId, 'h-1');
  const done = closeOf(c.ws);
  c.ws.close(1000, 'bye');
  await done;
  await waitFor(() => metrics.snapshot().gauges.wsConnections === 0);
  assert.deepEqual(gaugeLog.slice(mark).map((g) => g.delta), [1, -1]);

  const open = await waitFor(() => ingest.events.find((x) => x.kind === 'ws-connection' && x.phase === 'open' && x.request.path === '/v1/connection' && x.ws.subprotocol === 'fleet.v1' && x.traceId === c.headers['x-air-trace-id']));
  const closed = await waitFor(() => ingest.events.find((x) => x._id === open._id && x.phase === 'closed'));
  assert.equal(open.connectionId, open._id);
  assert.equal(open.operationKey, '/connection');
  assert.equal(open.decision, 'bypass');
  assert.equal(open.classification, 'present');
  assert.equal(open.request.method, 'GET');
  assert.equal(open.response.status, 101);
  assert.equal(open.peer.from, 'driver-app');
  assert.equal(open.peer.to, 'fleet-gw');
  assert.deepEqual(closed.ws, { subprotocol: 'fleet.v1', closeCode: 1000, closeReason: 'bye', messagesIn: 1, messagesOut: 1 });

  const msgs = await waitFor(() => {
    const list = connEvents(open._id).filter((x) => x.kind === 'ws-message');
    return list.length >= 2 ? list : null;
  });
  const hello = msgs.find((m) => m.request.wsMessage === 'hello');
  assert.equal(hello.phase, 'complete');
  assert.equal(hello.operationKey, '/connection › hello');
  assert.equal(hello.classification, 'unchanged');
  assert.equal(hello.decision, 'bypass');
  assert.equal(hello.traceId, open.traceId);
  const w = msgs.find((m) => m.request.wsMessage === 'welcome');
  assert.equal(w.request.wsDirection, 'server');
  assert.equal(w.classification, 'changed');
  assert.ok(Array.isArray(w.transform) && w.transform.length > 0);

  // Metrics: open phases are skipped, closed connections and messages are counted.
  const snap = metrics.snapshot();
  assert.ok(snap.counters.some((k) => k.key.operationKey === '/connection › hello'));
  assert.ok(snap.counters.some((k) => k.key.operationKey === '/connection'));
});
