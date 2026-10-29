import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createIngestApp } from '../server/app.js';
import { createIngest } from '../server/ingest/index.js';

const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
let client;
let store;
let ctx;
let server;
let base;
let tokenA;
let tokenB;
const published = [];

const ev = (id, serviceId = 'a', runId = 'r1') => ({ id, runId, serviceId, ts: new Date().toISOString(), phase: 'closed', operationKey: 'GET /x' });
const nd = (list) => list.map((e) => JSON.stringify(e)).join('\n') + '\n';
const call = (path, { token = tokenA, method = 'GET', body, headers = {} } = {}) =>
  fetch(`${base}/ingest/v1${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body,
  });
const postJson = (path, obj, token) =>
  call(path, { method: 'POST', token, body: JSON.stringify(obj), headers: { 'content-type': 'application/json' } });

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  store = createStore(client.db(dbName));
  await store.ensureIndexes();
  ctx = {
    config: { ingestHost: '127.0.0.1', subnetPool: '10.231.0.0/16' },
    store,
    hub: { publish: (runId, type, data) => published.push({ runId, type, data }) },
    log: {},
  };
  ctx.ingest = createIngest(ctx);
  await store.runs.create({ _id: 'r1', status: 'running' });
  await store.services.upsert('r1', 'a', {});
  await store.services.upsert('r1', 'b', {});
  tokenA = await ctx.ingest.issueToken('r1', 'a');
  tokenB = await ctx.ingest.issueToken('r1', 'b');
  server = createIngestApp(ctx).listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  server?.closeAllConnections?.();
  await new Promise((r) => (server ? server.close(r) : r()));
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

test('auth: missing/invalid token 401, valid ok, stopped run rejected', async () => {
  assert.equal((await call('/plans/a', { token: null })).status, 401);
  assert.equal((await call('/plans/a', { token: 'nope' })).status, 401);
  assert.equal((await call('/plans/a')).status, 404); // authenticated, no plan yet
  await store.runs.create({ _id: 'r2', status: 'stopped' });
  await store.services.upsert('r2', 'a', {});
  const t = await ctx.ingest.issueToken('r2', 'a');
  assert.equal((await call('/plans/a', { token: t })).status, 403);
});

test('events: scope rejection, gzip NDJSON, duplicates, sampling', async () => {
  const body = nd([ev('e1'), ev('e2'), ev('e3', 'b'), ev('e4', 'a', 'other')]);
  const res = await call('/events', { method: 'POST', body: gzipSync(body), headers: { 'content-encoding': 'gzip', 'content-type': 'application/x-ndjson' } });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.accepted, 2);
  assert.equal(j.duplicates, 0);
  assert.deepEqual(j.rejected.map((r) => [r.id, r.reason]), [['e3', 'scope'], ['e4', 'scope']]);
  assert.equal(await store.events.countByRun('r1'), 2);
  assert.equal((await store.runs.get('r1')).eventCount, 2, 'run eventCount follows accepted events');
  assert.equal(published.filter((p) => p.type === 'event.sample').length, 2);
  const sample = published.find((p) => p.type === 'event.sample');
  const sampleData = sample.data ?? sample.payload ?? sample;
  for (const k of ['kind', 'system', 'traceId', 'latencyMs']) assert.ok(k in sampleData, `sample has ${k}: ${JSON.stringify(sampleData)}`);

  const again = await (await call('/events', { method: 'POST', body: nd([ev('e1'), ev('e5')]), headers: { 'content-type': 'application/x-ndjson' } })).json();
  assert.equal(again.accepted, 1);
  assert.equal(again.duplicates, 1);
});

test('heartbeat: deltas and epoch reset', async () => {
  const key = { direction: 'in', peer: 'p', operationKey: 'GET /x', decision: 'bypass', statusClass: '2xx' };
  const hb = (epoch, seq, count) => ({
    epoch, seq, planRevision: 1, queue: 3, dropped: 0, health: { status: 'ok', detail: null },
    counters: [{ key, count, errors: 0, bytesIn: count * 10, bytesOut: 0, latency: [count, 0], violations: { request: 0, response: 0 } }],
    gauges: { wsConnections: 1 },
  });
  assert.equal((await postJson('/heartbeat', hb(1, 1, 5))).status, 200);
  await postJson('/heartbeat', hb(1, 2, 8));
  await postJson('/heartbeat', hb(1, 3, 8)); // no change -> no delta
  await postJson('/heartbeat', hb(2, 1, 2)); // new epoch starts from zero
  const rows = await client.db(dbName).collection('metrics').find({ 'meta.runId': 'r1' }).sort({ ts: 1 }).toArray();
  assert.deepEqual(rows.map((r) => r.count), [5, 3, 2]);
  assert.equal(rows[0].meta.serviceId, 'a');
  assert.equal(rows[0].meta.decision, 'bypass');
  assert.equal(rows[0].bytesIn, 50);
  const svc = await store.services.get('r1', 'a');
  assert.equal(svc.proxy.epoch, 2);
  assert.equal(svc.proxy.queue, 3);
  assert.ok(svc.proxy.lastHeartbeatAt);
  assert.ok(published.some((p) => p.type === 'metrics.tick'));
});

test('plans: ETag, 304, other service forbidden', async () => {
  await store.plans.save({ runId: 'r1', serviceId: 'a', revision: 3, doc: 1 });
  const res = await call('/plans/a');
  assert.equal(res.status, 200);
  const etag = res.headers.get('etag');
  assert.equal(etag, '"3"');
  assert.equal((await res.json()).revision, 3);
  assert.equal((await call('/plans/a', { headers: { 'if-none-match': etag } })).status, 304);
  assert.equal((await call('/plans/b')).status, 403);
  assert.equal((await call('/plans/b', { token: tokenB })).status, 404);
});

test('proxy ready, probe meta', async () => {
  const waiting = ctx.ingest.waitForProxyReady('r1', 'b', 5000);
  assert.equal((await postJson('/proxy/ready', { listeners: [8080], ips: ['10.0.0.2'], version: '1', epoch: 1 }, tokenB)).status, 200);
  assert.equal(await waiting, true);
  assert.ok(published.some((p) => p.type === 'service.status'));
  await postJson('/probe/meta', { ok: true, metadata: { version: '1.2.3' } }, tokenB);
  assert.equal((await store.services.get('r1', 'b')).runtimeMetadata.version, '1.2.3');
});

test('control: send and ack, conform.run results, timeout', async () => {
  const results = [];
  ctx.conformance = { recordResults: (id, r) => results.push([id, r]) };
  const res = await call('/control', { headers: { accept: 'text/event-stream' } });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const readCommand = async () => {
    let buf = '';
    for (;;) {
      const { value } = await reader.read();
      buf += dec.decode(value);
      const m = /data: (.*)\n\n/.exec(buf);
      if (m) return JSON.parse(m[1]);
    }
  };
  assert.equal(ctx.ingest.control.connected('r1', 'a'), true);

  const p1 = ctx.ingest.control.send('r1', 'a', { type: 'flush' });
  const c1 = await readCommand();
  assert.equal(c1.type, 'flush');
  await postJson('/control/ack', { requestId: c1.requestId, ok: true, result: { flushed: 1 } });
  assert.deepEqual(await p1, { flushed: 1 });

  const p2 = ctx.ingest.control.send('r1', 'a', { type: 'conform.run', reportId: 'rep9', job: {} });
  const c2 = await readCommand();
  await postJson('/control/ack', { requestId: c2.requestId, ok: true, result: [{ pass: true }] });
  await p2;
  assert.deepEqual(results, [['rep9', [{ pass: true }]]]);

  const p3 = ctx.ingest.control.send('r1', 'a', { type: 'probe.meta' });
  const c3 = await readCommand();
  const r3 = assert.rejects(p3, /boom/);
  await postJson('/control/ack', { requestId: c3.requestId, ok: false, error: 'boom' });
  await r3;

  const p4 = ctx.ingest.control.send('r1', 'a', { type: 'shutdown' }, { timeoutMs: 50 });
  await assert.rejects(p4, /timed out/);
  await assert.rejects(ctx.ingest.control.send('r1', 'b', { type: 'flush' }), /not connected/);

  await reader.cancel();
  await ctx.ingest.revokeRun('r1');
  assert.equal((await call('/plans/a')).status, 401);
});

test('event counting does not touch lastActivityAt (idle activity comes from the lifecycle)', async () => {
  await store.runs.create({ _id: 'r-act', status: 'running', lastActivityAt: new Date(0) });
  await store.runs.incEventCount('r-act', 3);
  const r = await store.runs.get('r-act');
  assert.equal(r.eventCount, 3);
  assert.equal(new Date(r.lastActivityAt).getTime(), 0);
});
