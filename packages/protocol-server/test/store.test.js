import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
let client;
let store;

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  store = createStore(client.db(dbName));
  await store.ensureIndexes();
});

after(async () => {
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

test('run CRUD, status history and cascade delete', async () => {
  await store.runs.create({ _id: 'r1', status: 'created', createdAt: new Date('2025-01-01') });
  await store.runs.update('r1', { name: 'one' });
  const r = await store.runs.setStatus('r1', 'running', 'started');
  assert.equal(r.status, 'running');
  assert.equal(r.name, 'one');
  assert.equal(r.statusHistory.at(-1).reason, 'started');
  assert.ok(r.statusHistory.at(-1).at instanceof Date);

  await store.services.upsert('r1', 'a', { image: 'x' });
  await store.services.setTokenHash('r1', 'a', 'h1');
  assert.equal((await store.services.findByTokenHash('h1'))._id, 'r1:a');
  await store.plans.save({ runId: 'r1', serviceId: 'a', revision: 1 });
  await store.plans.save({ runId: 'r1', serviceId: 'a', revision: 2 });
  assert.equal((await store.plans.latest('r1', 'a')).revision, 2);
  assert.equal((await store.plans.get('r1', 'a', 1)).revision, 1);
  await store.events.insertBatch([{ _id: 'e1', runId: 'r1', ts: new Date() }]);
  await store.metrics.insertDeltas([{ ts: new Date(), meta: { runId: 'r1', decision: 'bypass' }, count: 1 }]);
  await store.reports.save({ _id: 'rep1', runId: 'r1' });
  await store.heartbeats.set('r1', 'a', 1, 'k', { n: 5 });
  assert.deepEqual(await store.heartbeats.get('r1', 'a', 1, 'k'), { n: 5 });

  assert.equal(await store.runs.delete('r1'), true);
  assert.equal(await store.runs.get('r1'), null);
  assert.equal(await store.services.listByRun('r1').then((x) => x.length), 0);
  assert.equal(await store.plans.latest('r1', 'a'), null);
  assert.equal(await store.events.countByRun('r1'), 0);
  assert.equal((await store.metrics.series({ runId: 'r1', step: 0 })).length, 0);
  assert.equal(await store.reports.get('rep1'), null);
});

test('event dedupe and open/closed replacement order', async () => {
  const ts = new Date();
  let r = await store.events.insertBatch([
    { _id: 'd1', runId: 'rx', ts, phase: 'open' },
    { _id: 'd1', runId: 'rx', ts, phase: 'open' },
  ]);
  assert.deepEqual(r, { accepted: 1, duplicates: 1 });
  r = await store.events.insertBatch([{ _id: 'd1', runId: 'rx', ts, phase: 'closed', v: 2 }]);
  assert.deepEqual(r, { accepted: 1, duplicates: 0 });
  assert.equal((await store.events.get('d1')).phase, 'closed');
  r = await store.events.insertBatch([{ _id: 'd1', runId: 'rx', ts, phase: 'open' }]);
  assert.deepEqual(r, { accepted: 0, duplicates: 1 });
  r = await store.events.insertBatch([{ _id: 'd1', runId: 'rx', ts, phase: 'closed', v: 3 }]);
  assert.equal(r.duplicates, 1);
  const e = await store.events.get('d1');
  assert.equal(e.phase, 'closed');
  assert.equal(e.v, 2);
});

test('cursor paging for events and runs', async () => {
  const base = Date.parse('2025-02-01T00:00:00Z');
  const evs = [];
  for (let i = 0; i < 5; i += 1) evs.push({ _id: `p${i}`, runId: 'rp', ts: new Date(base + (i % 3) * 1000) });
  await store.events.insertBatch(evs);
  const seen = [];
  let cursor;
  do {
    const p = await store.events.find({ runId: 'rp' }, { limit: 2, cursor });
    seen.push(...p.items.map((x) => x._id));
    cursor = p.nextCursor;
  } while (cursor);
  assert.equal(seen.length, 5);
  assert.equal(new Set(seen).size, 5);

  for (let i = 0; i < 3; i += 1) await store.runs.create({ _id: `pr${i}`, status: 'running', createdAt: new Date(base + i * 1000) });
  const p1 = await store.runs.list({ status: 'running', limit: 2 });
  assert.deepEqual(p1.items.map((x) => x._id), ['pr2', 'pr1']);
  const p2 = await store.runs.list({ status: 'running', limit: 2, cursor: p1.nextCursor });
  assert.deepEqual(p2.items.map((x) => x._id), ['pr0']);
  assert.equal(p2.nextCursor, null);
});

test('metrics series groups by decision', async () => {
  const t0 = Date.parse('2025-03-01T00:00:00Z');
  const mk = (off, decision, count, errors, lat) => ({
    ts: new Date(t0 + off),
    meta: { runId: 'rm', serviceId: 'a', decision },
    count,
    errors,
    bytesIn: 10,
    bytesOut: 20,
    latency: lat,
  });
  await store.metrics.insertDeltas([
    mk(0, 'bypass', 3, 1, [1, 2]),
    mk(1000, 'bypass', 2, 0, [0, 1, 1]),
    mk(2000, 'simulate', 4, 2, [4]),
    { ...mk(2500, 'bypass', 1, 0, []), violations: { request: 2, response: 3 } },
  ]);
  const rows = await store.metrics.series({ runId: 'rm', step: 0, groupBy: ['decision'] });
  const by = Object.fromEntries(rows.map((r) => [r.group.decision, r]));
  assert.equal(by.bypass.count, 6);
  assert.deepEqual(by.bypass.violations, { request: 2, response: 3 });
  assert.deepEqual(by.simulate.violations, { request: 0, response: 0 });
  assert.equal(by.bypass.errors, 1);
  assert.equal(by.bypass.bytesIn, 30);
  assert.deepEqual(by.bypass.latency, [1, 3, 1]);
  assert.equal(by.simulate.count, 4);
  const bucketed = await store.metrics.series({ runId: 'rm', step: 60, groupBy: 'decision' });
  assert.equal(bucketed.length, 2);
  assert.ok(bucketed[0].t instanceof Date);
  const purged = await store.retention.purgeOlderThan(new Date(t0 + 1500));
  assert.equal(purged.metrics, 2);
});
