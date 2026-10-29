import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createTraces } from '../server/traces/index.js';
import { createTracesRouter } from '../server/routes/traces.js';
import { errorMiddleware } from '../server/errors.js';
import { createCapture } from '../../proxy/src/capture.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
let client;
let server;
let base;
const T0 = Date.parse('2025-03-01T10:00:00Z');

/** Builds a proxy-shaped event with the real capture module. */
async function mk(serviceId, direction, peer, offset, dur, { traceId, parentSpan, status = 200, op = 'GET /x', decision = 'passthrough' }) {
  const cap = createCapture({ revision: 1 }, { serviceId, runId: 'r1' });
  const headers = { 'x-air-trace-id': traceId };
  if (parentSpan) headers['x-air-span-id'] = parentSpan;
  const rec = cap.startHttp({ direction, peer, method: 'GET', path: '/x', headers, ts: T0 + offset });
  rec.setResponse(status, {});
  rec.event.operationKey = op;
  rec.event.decision = decision;
  const ev = await rec.finish();
  ev.endTs = new Date(T0 + offset + dur);
  return ev;
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const store = createStore(client.db(dbName));
  await store.ensureIndexes();
  const ctx = { store };
  ctx.traces = createTraces(ctx);

  // Full chain host -> web-a -> web-b -> store-api (span ids link the hops).
  const t = 'trace-full';
  const a = await mk('web-a', 'ingress', { from: 'host', to: 'web-a' }, 0, 100, { traceId: t });
  const aOut = await mk('web-a', 'egress', { from: 'web-a', to: 'web-b' }, 10, 80, { traceId: t });
  const b = await mk('web-b', 'ingress', { from: 'web-a', to: 'web-b' }, 20, 60, { traceId: t, parentSpan: aOut.spanId });
  const bOut = await mk('web-b', 'egress', { from: 'web-b', to: 'store-api' }, 30, 40, { traceId: t });
  const s = await mk('store-api', 'ingress', { from: 'web-b', to: 'store-api' }, 35, 20, { traceId: t, parentSpan: bOut.spanId, op: 'GET /items', decision: 'simulate', status: 201 });
  // Missing hop: web-b ingress without any recorded web-a egress; matched by peers only for store-api.
  const t2 = 'trace-missing';
  const a2 = await mk('web-a', 'ingress', { from: 'host', to: 'web-a' }, 1000, 100, { traceId: t2 });
  const b2 = await mk('web-b', 'ingress', { from: 'web-a', to: 'web-b' }, 1020, 60, { traceId: t2 });
  const b2Out = await mk('web-b', 'egress', { from: 'web-b', to: 'store-api' }, 1030, 40, { traceId: t2 });
  const s2 = await mk('store-api', 'ingress', { from: 'web-b', to: 'store-api' }, 1035, 20, { traceId: t2 });
  // Other run with the same trace id must not leak.
  const other = await mk('web-a', 'ingress', { from: 'host', to: 'web-a' }, 0, 10, { traceId: t });
  other.runId = 'r2';
  await store.events.insertBatch([a, aOut, b, bOut, s, a2, b2, b2Out, s2, other]);
  ctx.ids = { a, aOut, b, bOut, s, a2, b2, b2Out, s2 };
  globalThis.__traceIds = ctx.ids;

  const app = express();
  app.use('/api/sim/runs', createTracesRouter(ctx));
  app.use(errorMiddleware);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => {
    server?.close(() => resolve());
    server?.closeAllConnections?.();
    if (!server) resolve();
  });
  if (client) {
    await client.db(dbName).dropDatabase();
    await client.close();
  }
});

const get = async (p) => {
  const res = await fetch(`${base}/api/sim/runs/${p}`);
  return { status: res.status, body: await res.json() };
};

test('full chain has hop depths and parents', async () => {
  const ids = globalThis.__traceIds;
  const { status, body } = await get('r1/traces/trace-full');
  assert.equal(status, 200);
  assert.equal(body.traceId, 'trace-full');
  assert.equal(body.spans.length, 5);
  const by = Object.fromEntries(body.spans.map((s) => [s.eventId, s]));
  assert.deepEqual(body.spans.map((s) => s.serviceId), ['web-a', 'web-a', 'web-b', 'web-b', 'store-api']);
  assert.equal(by[ids.a._id].depth, 0);
  assert.equal(by[ids.a._id].parentEventId, null);
  assert.equal(by[ids.aOut._id].depth, 1);
  assert.equal(by[ids.aOut._id].parentEventId, ids.a._id);
  assert.equal(by[ids.b._id].depth, 1);
  assert.equal(by[ids.b._id].parentEventId, ids.aOut._id);
  assert.equal(by[ids.bOut._id].depth, 2);
  assert.equal(by[ids.bOut._id].parentEventId, ids.b._id);
  assert.equal(by[ids.s._id].depth, 2);
  assert.equal(by[ids.s._id].parentEventId, ids.bOut._id);
  const s = by[ids.s._id];
  assert.equal(s.operationKey, 'GET /items');
  assert.equal(s.decision, 'simulate');
  assert.equal(s.status, 201);
  assert.equal(s.durationMs, 20);
  assert.equal(s.ts, new Date(T0 + 35).toISOString());
  assert.equal(s.endTs, new Date(T0 + 55).toISOString());
  assert.deepEqual(s.peer, { from: 'web-b', to: 'store-api' });
});

test('missing hop keeps the chain under the calling service and matches by peers', async () => {
  const ids = globalThis.__traceIds;
  const { status, body } = await get('r1/traces/trace-missing');
  assert.equal(status, 200);
  const by = Object.fromEntries(body.spans.map((s) => [s.eventId, s]));
  assert.equal(by[ids.a2._id].depth, 0);
  // web-a egress is missing: web-b ingress hangs below web-a ingress.
  assert.equal(by[ids.b2._id].depth, 1);
  assert.equal(by[ids.b2._id].parentEventId, ids.a2._id);
  assert.equal(by[ids.b2Out._id].depth, 2);
  assert.equal(by[ids.b2Out._id].parentEventId, ids.b2._id);
  // Without span ids the hop is matched by peer.from/peer.to and time order.
  assert.equal(by[ids.s2._id].depth, 2);
  assert.equal(by[ids.s2._id].parentEventId, ids.b2Out._id);
});

test('traces are scoped to the run', async () => {
  const { status, body } = await get('r2/traces/trace-full');
  assert.equal(status, 200);
  assert.equal(body.spans.length, 1);
  assert.equal(body.spans[0].depth, 0);
});

test('unknown trace answers 404', async () => {
  const res = await get('r1/traces/nope');
  assert.equal(res.status, 404);
  assert.equal(res.body.code, 'not_found');
  assert.equal((await get('rX/traces/trace-full')).status, 404);
});
