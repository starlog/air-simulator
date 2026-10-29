import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createEventsRouter } from '../server/routes/events.js';
import { createMetricsRouter } from '../server/routes/metrics.js';
import { errorMiddleware } from '../server/errors.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
let client;
let server;
let base;
const T0 = Date.parse('2025-03-01T10:00:00Z');

function ev(i, over = {}) {
  return {
    _id: `e${String(i).padStart(4, '0')}`,
    phase: 'complete',
    runId: 'r1',
    serviceId: 'a',
    ts: new Date(T0 + i * 1000),
    kind: 'http',
    system: false,
    direction: 'ingress',
    peer: { from: 'driver', to: 'a' },
    traceId: `t${i}`,
    operationKey: 'GET /products/{productId}',
    classification: 'unchanged',
    decision: 'bypass',
    request: { method: 'GET', path: `/products/${i}`, headers: { host: 'a:8080', authorization: '***' }, body: { n: i }, bodySize: 10 },
    response: { status: 200, headers: { 'content-type': 'application/json' }, body: { ok: true, name: `item-${i}` }, bodySize: 20 },
    timing: { totalMs: 12, upstreamMs: 8 },
    ...over,
  };
}

async function get(path) {
  const res = await fetch(`${base}/api/sim/runs/r1${path}`);
  return res;
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const store = createStore(client.db(dbName));
  await store.ensureIndexes();
  await store.runs.create({ _id: 'r1', status: 'running' });
  const events = [];
  for (let i = 0; i < 20; i += 1) events.push(ev(i));
  events[3] = ev(3, { decision: 'simulate', response: { status: 500, headers: {}, body: { error: 'Boom' }, bodySize: 5 } });
  events[4] = ev(4, { response: { status: 404, headers: {}, bodySize: 0 }, validation: [{ against: 'supported', where: 'response', path: '/x', message: 'bad' }] });
  events[5] = ev(5, { system: true, request: { method: 'GET', path: '/health', headers: {}, bodySize: 0 } });
  events[6] = ev(6, { kind: 'ws-message', operationKey: 'ch › msg', request: { wsDirection: 'client', headers: {}, bodySize: 0 }, response: { headers: {}, bodySize: 0 } });
  await store.events.insertBatch(events);

  const m = (ts, op, decision, statusClass, count, errors, latency) => ({
    ts: new Date(ts),
    meta: { runId: 'r1', serviceId: 'a', direction: 'ingress', peer: { from: 'driver', to: 'a' }, operationKey: op, decision, statusClass },
    count,
    errors,
    bytesIn: 1,
    bytesOut: 2,
    latency,
  });
  const lat = (i, n) => {
    const a = new Array(13).fill(0);
    a[i] = n;
    return a;
  };
  await store.metrics.insertDeltas([
    m(T0, 'GET /products/{productId}', 'bypass', '2xx', 90, 0, lat(3, 90)),
    m(T0 + 1000, 'GET /products/{productId}', 'bypass', '5xx', 10, 10, lat(8, 10)),
  ]);

  await store.services.upsert('r1', 'a', { image: 'x' });
  await store.plans.save({
    runId: 'r1',
    serviceId: 'a',
    revision: 1,
    protocols: [
      {
        protocolId: 'p1',
        operations: [
          { key: 'GET /products/{productId}', classification: 'changed', decision: 'simulate', decidedBy: 'classification', causes: [{ path: 'Models.Product.price', cosmetic: false, serverImpact: true }] },
          { key: 'DELETE /products/{productId}', classification: 'removed', decision: 'reject', decidedBy: 'policy', causes: [] },
        ],
      },
    ],
  });

  const ctx = { store };
  const app = express();
  app.use('/api/sim/runs', createEventsRouter(ctx));
  app.use('/api/sim/runs', createMetricsRouter(ctx));
  app.use(errorMiddleware);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

test('list: newest first, no bodies, system hidden by default', async () => {
  const body = await (await get('/events?limit=500')).json();
  assert.equal(body.items.length, 19);
  assert.equal(body.items[0]._id, 'e0019');
  assert.equal(body.items[0].request.body, undefined);
  assert.equal(body.items[0].response.body, undefined);
  assert.ok(!body.items.some((e) => e.system));
  const all = await (await get('/events?system=true&limit=500')).json();
  assert.equal(all.items.length, 20);
});

test('filters', async () => {
  const j = async (q) => (await (await get(`/events?${q}`)).json()).items;
  assert.deepEqual((await j('decision=simulate')).map((e) => e._id), ['e0003']);
  assert.deepEqual((await j('status=5xx')).map((e) => e._id), ['e0003']);
  assert.deepEqual((await j('status=404')).map((e) => e._id), ['e0004']);
  assert.equal((await j('status=400-499')).length, 1);
  assert.equal((await j('status=2xx&limit=500')).length, 16);
  assert.deepEqual((await j('violations=true')).map((e) => e._id), ['e0004']);
  assert.deepEqual((await j('trace=t7')).map((e) => e._id), ['e0007']);
  assert.deepEqual((await j('kind=ws-message')).map((e) => e._id), ['e0006']);
  assert.equal((await j('op=' + encodeURIComponent('ch › msg'))).length, 1);
  assert.equal((await j('peer=driver&limit=500')).length, 19);
  assert.equal((await j('peer=nobody')).length, 0);
  const from = new Date(T0 + 10000).toISOString();
  const to = new Date(T0 + 12000).toISOString();
  assert.equal((await j(`from=${from}&to=${to}`)).length, 3);
});

test('cursor paging', async () => {
  const p1 = await (await get('/events?limit=8')).json();
  assert.equal(p1.items.length, 8);
  assert.ok(p1.nextCursor);
  const p2 = await (await get(`/events?limit=8&cursor=${p1.nextCursor}`)).json();
  const p3 = await (await get(`/events?limit=8&cursor=${p2.nextCursor}`)).json();
  const ids = [...p1.items, ...p2.items, ...p3.items].map((e) => e._id);
  assert.equal(ids.length, 19);
  assert.equal(new Set(ids).size, 19);
  assert.equal(p3.nextCursor, null);
});

test('get one event includes bodies', async () => {
  const e = await (await get('/events/e0003')).json();
  assert.deepEqual(e.response.body, { error: 'Boom' });
  assert.equal((await get('/events/nope')).status, 404);
});

test('search range validation and matching', async () => {
  let res = await get('/events/search?q=boom');
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'search-range');
  const from = new Date(T0 - 1000).toISOString();
  res = await get(`/events/search?q=boom&from=${from}&to=${new Date(T0 + 2 * 3600000).toISOString()}`);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'search-range');
  const to = new Date(T0 + 60000).toISOString();
  const r = await (await get(`/events/search?q=BOOM&from=${from}&to=${to}`)).json();
  assert.deepEqual(r.items.map((e) => e._id), ['e0003']);
  assert.equal(r.items[0].response.body, undefined);
  assert.equal(r.truncated, false);
  assert.ok(r.scanned >= 19);
  const byPath = await (await get(`/events/search?q=/products/12&from=${from}&to=${to}`)).json();
  assert.equal(byPath.items.length, 1);
});

test('export ndjson is gzip with one line per event', async () => {
  const res = await get('/events/export?format=ndjson&system=true');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/x-ndjson');
  assert.match(res.headers.get('content-disposition'), /air-r1\.ndjson\.gz/);
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  // fetch transparently gunzips; the payload is the NDJSON text.
  const lines = (await res.text()).split('\n').filter(Boolean);
  assert.equal(lines.length, 20);
  assert.equal(JSON.parse(lines[0])._id, 'e0019');
  assert.deepEqual(JSON.parse(lines.find((l) => l.includes('"e0003"'))).response.body, { error: 'Boom' });
});

test('export har is valid HAR 1.2', async () => {
  const res = await get('/events/export?format=har');
  assert.equal(res.status, 200);
  const har = await res.json();
  assert.equal(har.log.version, '1.2');
  assert.equal(har.log.entries.length, 18);
  for (const en of har.log.entries) {
    assert.ok(en._air.decision);
    assert.ok(Array.isArray(en.request.headers));
    assert.ok(en.response.content.mimeType);
  }
  const first = har.log.entries[0];
  assert.equal(first.request.postData.mimeType, 'application/json');
  assert.equal(first.timings.wait, 8);
  assert.equal(first.time, 12);
  assert.ok(first.request.headers.some((h) => h.name === 'authorization' && h.value === '***'));
  assert.equal(first._air.operationKey, 'GET /products/{productId}');
});

test('export har with a comma kind list keeps the HTTP kinds', async () => {
  const all = await (await get('/events/export?format=har')).json();
  const mixed = await (await get('/events/export?format=har&kind=http,ws-message')).json();
  assert.equal(mixed.log.entries.length, all.log.entries.length);
  const none = await (await get('/events/export?format=har&kind=ws-message')).json();
  assert.equal(none.log.entries.length, 0);
});

test('metrics series with percentiles and error rate', async () => {
  const body = await (await get('/metrics?step=1m&groupBy=service')).json();
  assert.equal(body.series.length, 1);
  const row = body.series[0];
  assert.equal(row.count, 100);
  assert.equal(row.errors, 10);
  assert.equal(row.errorRate, 0.1);
  assert.equal(row.group.serviceId, 'a');
  assert.ok(row.p50 > 5 && row.p50 <= 10);
  assert.ok(row.p99 > 200 && row.p99 <= 500);
  assert.ok(row.p50 <= row.p95 && row.p95 <= row.p99);
  assert.equal((await get('/metrics?step=2h')).status, 400);
});

test('coverage joins plan operations with metrics and violations', async () => {
  const body = await (await get('/coverage')).json();
  assert.equal(body.items.length, 2);
  const get1 = body.items.find((i) => i.operationKey === 'GET /products/{productId}');
  assert.equal(get1.classification, 'changed');
  assert.equal(get1.decision, 'simulate');
  assert.equal(get1.decidedBy, 'classification');
  assert.equal(get1.causes.count, 1);
  assert.equal(get1.causes.serverImpact, 1);
  assert.equal(get1.calls, 100);
  assert.equal(get1.errorRate, 0.1);
  assert.ok(get1.p95 > 0);
  assert.equal(get1.violations, 1);
  const del = body.items.find((i) => i.operationKey.startsWith('DELETE'));
  assert.equal(del.decision, 'reject');
  assert.equal(del.calls, 0);
});
