#!/usr/bin/env node
// Records real JSON-RPC and WebSocket traffic events for the LogsPage render tests (FR-8.4/8.5).
//
// Usage (needs the test MongoDB only - no Docker images, no external network):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-rpc-ws-events.mjs
//
// 1. Compiles real plans with the Plan Compiler: Wallet Ledger RPC S=1.1.0 -> T=2.0.0 and Fleet Dispatch
//    Realtime API S=1.0.0 -> T=2.0.0 (Designer fixtures in test/fixtures/designer), like
//    packages/proxy/test/jsonrpc.test.js and ws.test.js.
// 2. Runs the real proxy ingress (packages/proxy/src/ingress.js -> jsonrpc.js / ws.js) in-process in front of
//    in-process Targets and sends JSON-RPC calls/batches and WebSocket messages through it.
// 3. Ingests the events the proxy enqueued (as NDJSON, like the proxy's ingest client) through the real
//    server ingest module into a throwaway test database, saves the compiled plans, and records the real
//    GET /api/sim/runs/:id/events (list, ?kind=, ?batchId=, ?connectionId=), GET /events/:id and
//    GET /services/:id/plan?revision= responses to fixtures/events-rpc-ws.json as
//    { "_recorded": { at, runId, ... }, "responses": { "<path?query>": body } }.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { MongoClient } from 'mongodb';
import { WebSocket, WebSocketServer } from 'ws';
import { compilePlan } from '../../server/compiler/index.js';
import { createStore } from '../../server/store/index.js';
import { createIngest } from '../../server/ingest/index.js';
import { createEventsRouter } from '../../server/routes/events.js';
import { createRunsRouter } from '../../server/routes/runs.js';
import { errorMiddleware } from '../../server/errors.js';
import { startIngress } from '../../../proxy/src/ingress.js';
import { createMetrics } from '../../../proxy/src/metrics.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/events-rpc-ws.json');
const RUN_ID = 'r-20261029-rpcws';
const WALLET = 'wallet';
const FLEET = 'fleet-gw';
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[record-rpc-ws]', ...a);

const designer = (name) =>
  JSON.parse(readFileSync(resolve(here, `../fixtures/designer/${name}.json`), 'utf8'));

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

function compile(serviceId, S, T, simulation, revision) {
  return compilePlan({
    runId: RUN_ID,
    serviceId,
    revision,
    simulation,
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol' }], egress: [], peers: { '127.0.0.1': 'client-app' }, ctlGateway: null },
    serves: [{ protocolId: T.protocolId, name: T.name, type: T.type, supported: S, target: T }],
  });
}

/** Event collector standing in for the proxy's ingest client (enqueue order kept). */
function collector() {
  return {
    events: [],
    enqueue(e) {
      // Snapshot like the ingest client does when it serializes the event to an NDJSON line.
      this.events.push(JSON.parse(JSON.stringify(e)));
      return true;
    },
  };
}

const closers = [];

async function startProxy(serviceId, plan, targetPort, ingest) {
  plan.ingress = [{ port: 0, mode: 'protocol', targetPort }];
  const ing = await startIngress({
    cfg: { serviceId, runId: RUN_ID },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics: createMetrics(),
  });
  closers.push(() => ing.close());
  return ing.listeners[0].port;
}

// ── JSON-RPC Target (S 1.1.0): answers every call with { echo: method } ─────────────────────────

function startRpcTarget() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let doc;
      try {
        doc = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
        return;
      }
      const answer = (call) => ('id' in call ? { jsonrpc: '2.0', id: call.id, result: { echo: call.method } } : null);
      const out = Array.isArray(doc) ? doc.map(answer).filter(Boolean) : answer(doc);
      if (out === null || (Array.isArray(out) && !out.length)) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  closers.push(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

function rpc(port, body) {
  return new Promise((resolveP, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path: '/v2/rpc', headers: { 'content-type': 'application/json' }, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolveP({ status: res.statusCode, trace: res.headers['x-air-trace-id'], text: Buffer.concat(chunks).toString() }));
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

// ── WebSocket Target (Fleet S 1.0.0, typed envelope { type, data }) ─────────────────────────────

const S_TRIP = {
  tripId: '3f1c2a9e-0d5b-4c1e-9a77-1b2c3d4e5f60',
  status: 'waiting',
  pickup: { lat: 37.5, lng: 127.0, accuracyM: 5 },
  dropoff: { lat: 37.6, lng: 127.1 },
  requestedAt: '2026-10-28T09:30:00Z',
};
const targetConns = [];

function startWsTarget() {
  const server = http.createServer((req, res) => {
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (offers) => (offers.has('fleet.v1') ? 'fleet.v1' : false) });
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (ws) => {
      const conn = { url: req.url, ws, received: [] };
      targetConns.push(conn);
      const send = (type, data) => ws.send(JSON.stringify({ type, data }));
      ws.on('message', (data) => {
        let msg = null;
        try {
          msg = JSON.parse(data.toString());
        } catch {
          return;
        }
        conn.received.push(msg);
        if (msg.type === 'hello') {
          send('welcome', { requestId: msg.data.requestId, connectionId: '0b9c2f4e-1111-4222-8333-944455556666', userId: 'u1', channels: ['/driver'], heartbeatSec: 20 });
        } else if (msg.type === 'goOnline') {
          send('driverStatusChanged', { requestId: msg.data.requestId, status: 'available' });
        } else if (msg.type === 'watchTrip') {
          send('tripSnapshot', { requestId: msg.data.requestId, trip: S_TRIP });
        }
      });
    });
  });
  closers.push(() => new Promise((r) => {
    for (const c of targetConns) c.ws.terminate();
    server.closeAllConnections?.();
    server.close(r);
  }));
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

function connect(port, path, protocols) {
  return new Promise((resolveP, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, protocols);
    const inbox = [];
    ws.on('message', (data) => {
      try {
        inbox.push(JSON.parse(data.toString()));
      } catch {
        inbox.push({ raw: data.toString() });
      }
    });
    ws.once('open', () => resolveP({ ws, inbox }));
    ws.once('error', reject);
    closers.push(() => ws.terminate());
  });
}
const sendWs = (c, type, data) => c.ws.send(JSON.stringify({ type, data }));
const closeWs = (c, code, reason) =>
  new Promise((r) => {
    c.ws.once('close', () => r());
    c.ws.close(code, reason);
  });

// ── main ────────────────────────────────────────────────────────────────────────────────────────

let client = null;
let server = null;
let exitCode = 0;
try {
  // Plans.
  const walletPlan = await compile(WALLET, designer('wallet-ledger-rpc@1.1.0'), designer('wallet-ledger-rpc@2.0.0'), {
    overrides: [
      { operation: 'account.get', decision: 'bypass' },
      { operation: 'transfer.get', decision: 'bypass' },
      { operation: 'account.list', decision: 'bypass' },
    ],
    stubs: [{ operation: 'hold.capture', respond: { rpcError: { code: 4001, message: 'hold expired' } } }],
  }, 1);
  const fleetPlan = await compile(FLEET, designer('fleet-dispatch-realtime-api@1.0.0'), designer('fleet-dispatch-realtime-api@2.0.0'), {
    triggers: [
      { message: '/trips/{tripId} › etaUpdated', interval: 200 },
      { message: '/notifications › noticePublished', onConnect: true },
    ],
    enumMap: { status: { waiting: 'driver_arrived' } },
  }, 1);

  const walletIngest = collector();
  const fleetIngest = collector();
  const rpcPort = await startProxy(WALLET, walletPlan, await startRpcTarget(), walletIngest);
  const wsPort = await startProxy(FLEET, fleetPlan, await startWsTarget(), fleetIngest);

  // JSON-RPC traffic.
  const traces = [];
  const mixed = await rpc(rpcPort, [
    { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'acc_1' } },
    { jsonrpc: '2.0', id: 2, method: 'hold.create', params: { accountId: 'acc_1', amount: { amount: '5.00', currency: 'EUR' }, expiresAt: '2026-11-01T00:00:00Z', idempotencyKey: '8f0c1f1e-3d0e-4f0e-9a52-0b7e3c1a2b4d' } },
    { jsonrpc: '2.0', id: 3, method: 'hold.capture', params: { holdId: 'h1' } },
    { jsonrpc: '2.0', id: 4, method: 'account.freeze', params: { accountId: 'acc_1', reason: 'fraud' } },
    { jsonrpc: '2.0', method: 'hold.release', params: { holdId: 'h1' } },
  ]);
  traces.push(mixed.trace);
  log('batch ->', mixed.status, mixed.text.slice(0, 120));
  for (const call of [
    { jsonrpc: '2.0', id: 11, method: 'account.list', params: { ownerId: 'usr_1' } },
    { jsonrpc: '2.0', id: 12, method: 'account.freeze', params: { accountId: 'acc_2', reason: 'r' } },
  ]) {
    const r = await rpc(rpcPort, call);
    traces.push(r.trace);
    log('call', call.method, '->', r.status, r.text.slice(0, 120));
  }
  await waitFor(() => traces.every((tr) => walletIngest.events.some((e) => e.traceId === tr)) && walletIngest.events.length >= 8);

  // WebSocket traffic.
  // a) /v1/driver (present channel, bypass): a changed client message with a transform list + a reply.
  const driver = await connect(wsPort, '/v1/driver');
  sendWs(driver, 'locationUpdate', {
    position: { lat: 37.4979, lng: 127.0276, accuracyM: 12.7 },
    headingDeg: 92.5,
    speedKmh: 31.5,
    batteryPct: 77,
    ts: '2026-10-28T09:30:00Z',
  });
  await sleep(30);
  sendWs(driver, 'goOnline', { requestId: 'r-1', vehicleId: 'v-1' });
  await waitFor(() => driver.inbox.some((m) => m.type === 'driverStatusChanged'));
  await closeWs(driver, 4001, 'client bye');

  // b) /v1/trips/t-77: a Target push coerced through enumMap, a reply, and interval-triggered etaUpdated.
  const trip = await connect(wsPort, '/v1/trips/t-77');
  const tconn = await waitFor(() => targetConns.find((x) => x.url === '/v1/trips/t-77'));
  tconn.ws.send(JSON.stringify({ type: 'tripStatusChanged', data: { tripId: S_TRIP.tripId, status: 'waiting', ts: '2026-10-28T09:31:00Z' } }));
  await waitFor(() => trip.inbox.some((m) => m.type === 'tripStatusChanged'));
  sendWs(trip, 'watchTrip', { requestId: 'w-1' });
  await waitFor(() => trip.inbox.some((m) => m.type === 'tripSnapshot'));
  await waitFor(() => trip.inbox.filter((m) => m.type === 'etaUpdated').length >= 2, 2000);
  await closeWs(trip, 1000, 'done');

  // c) /v1/notifications: synthesized channel (noticePublished on connect, ackNotice -> noticeAcked).
  const notes = await connect(wsPort, '/v1/notifications', ['fleet.v2', 'fleet.v1']);
  await waitFor(() => notes.inbox.some((m) => m.type === 'noticePublished'));
  sendWs(notes, 'ackNotice', { requestId: 'a-1', noticeId: 'n-9' });
  await waitFor(() => notes.inbox.some((m) => m.type === 'noticeAcked'));
  await closeWs(notes, 1000, 'done');

  // d) /v1/connection: still open when the responses are recorded.
  const conn = await connect(wsPort, '/v1/connection', ['fleet.v1']);
  sendWs(conn, 'hello', { requestId: 'h-1', token: 'tok', role: 'driver' });
  await waitFor(() => conn.inbox.some((m) => m.type === 'welcome'));

  const closedCount = () => fleetIngest.events.filter((e) => e.kind === 'ws-connection' && e.phase === 'closed').length;
  await waitFor(() => closedCount() >= 3);
  await waitFor(() => fleetIngest.events.some((e) => e.kind === 'ws-message' && e.request?.wsMessage === 'welcome'));
  await sleep(100);
  log('events: wallet', walletIngest.events.length, 'fleet', fleetIngest.events.length);

  // Server: test database, real ingest module, real routers.
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const store = createStore(client.db(dbName));
  await store.ensureIndexes();
  await store.runs.create({ _id: RUN_ID, status: 'running', name: 'rpc-ws-recording' });
  await store.services.upsert(RUN_ID, WALLET, { image: 'aircode/wallet-ledger:1.1.0' });
  await store.services.upsert(RUN_ID, FLEET, { image: 'aircode/fleet-gw:1.0.0' });
  await store.plans.save(walletPlan);
  await store.plans.save(fleetPlan);
  const ctx = { store, config: { ingestHost: '127.0.0.1' }, hub: null, log: null };
  const ingest = createIngest(ctx);
  const ndjson = (list) => `${list.map((e) => JSON.stringify(e)).join('\n')}\n`;
  for (const [serviceId, col] of [[WALLET, walletIngest], [FLEET, fleetIngest]]) {
    const r = await ingest.ingestEvents({ runId: RUN_ID, serviceId }, ndjson(col.events));
    log('ingest', serviceId, JSON.stringify(r));
    if (r.rejected.length) throw new Error(`ingest rejected events: ${JSON.stringify(r.rejected)}`);
  }

  const app = express();
  app.use('/api/sim/runs', createEventsRouter(ctx));
  app.use('/api/sim/runs', createRunsRouter(ctx));
  app.use(errorMiddleware);
  await new Promise((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const responses = {};
  const get = async (path) => {
    const res = await fetch(`${base}${path}`);
    const body = await res.json();
    if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status} ${JSON.stringify(body)}`);
    responses[path] = body;
    return body;
  };

  const ev = (path) => `/api/sim/runs/${enc(RUN_ID)}/events${path}`;
  // The page's first request and the kind filters.
  const list = await get(ev('?limit=100'));
  await get(ev(`?kind=${enc('jsonrpc,jsonrpc-batch')}&limit=100`));
  await get(ev(`?kind=${enc('ws-connection,ws-message')}&limit=100`));
  await get(ev('?kind=jsonrpc-batch&limit=100'));

  // Batch tree, element and back-link targets.
  const batch = list.items.find((e) => e.kind === 'jsonrpc-batch');
  if (!batch) throw new Error('no jsonrpc-batch event');
  await get(ev(`/${enc(batch._id)}`));
  const elements = await get(ev(`?batchId=${enc(batch._id)}&limit=500`));
  // "Show in the table" (batchId / connectionId as list filters of the page).
  await get(ev(`?batchId=${enc(batch._id)}&limit=100`));
  for (const e of elements.items) await get(ev(`/${enc(e._id)}`));
  const single = list.items.find((e) => e.kind === 'jsonrpc' && !e.batchId && e.operationKey === 'account.list');
  if (single) await get(ev(`/${enc(single._id)}`));

  // Connections: timelines and their message events.
  const conns = list.items.filter((e) => e.kind === 'ws-connection');
  for (const c of conns) {
    await get(ev(`/${enc(c._id)}`));
    const msgs = await get(ev(`?connectionId=${enc(c._id)}&limit=500`));
    await get(ev(`?connectionId=${enc(c._id)}&limit=100`));
    for (const m of msgs.items) if (m.kind === 'ws-message') await get(ev(`/${enc(m._id)}`));
  }

  // Plans of the decisions (the drawer's decision tab looks up the plan operation).
  await get(`/api/sim/runs/${enc(RUN_ID)}/services/${enc(WALLET)}/plan?revision=1`);
  await get(`/api/sim/runs/${enc(RUN_ID)}/services/${enc(FLEET)}/plan?revision=1`);

  const doc = {
    _recorded: {
      at: new Date().toISOString(),
      by: 'packages/protocol-server/test/client/record-rpc-ws-events.mjs',
      runId: RUN_ID,
      services: { [WALLET]: 'wallet-ledger-rpc 1.1.0 -> 2.0.0', [FLEET]: 'fleet-dispatch-realtime-api 1.0.0 -> 2.0.0' },
      batchId: batch._id,
      connections: Object.fromEntries(conns.map((c) => [c.request?.path, c._id])),
    },
    responses,
  };
  writeFileSync(OUT, `${JSON.stringify(doc, null, 2)}\n`);
  log('wrote', OUT, Object.keys(responses).length, 'responses');
} catch (err) {
  console.error('[record-rpc-ws] failed:', err?.stack || err);
  exitCode = 1;
} finally {
  for (const c of closers.reverse()) {
    try {
      await c();
    } catch {
      // ignore
    }
  }
  if (server) await new Promise((r) => server.close(r));
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}
process.exit(exitCode);
