import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createAdminApp } from '../server/app.js';
import { createHub } from '../server/stream/hub.js';
import { createAuth } from '../server/auth/index.js';
import { buildLayout, createLayoutService } from '../server/layout/index.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;

const svc = (id, extra = {}) => ({ id, image: `${id}:1`, serves: [{ protocol: 'http', port: 80 }], dependsOn: [], consumes: [], ...extra });
const config = (name = 'ovr') => ({
  name,
  services: [svc('a', { ui: { group: 'g', size: 's', order: 1 } }), svc('b', { ui: { group: 'g', order: 2 } }), svc('c', { ui: { group: 'g', widgets: ['topPaths', 'statusCodes'] } })],
});
const cards = (layout) => layout.groups.flatMap((g) => g.cards);
const cardOf = (layout, id) => cards(layout).find((c) => c.serviceId === id);

test('buildLayout: overrides apply after ui values', () => {
  const run = { _id: 'r1', config: config(), layoutOverrides: { cards: { a: { size: 'l', order: 9 }, b: { hidden: true } } } };
  const layout = buildLayout({ run, services: [], plans: [] });
  assert.equal(cardOf(layout, 'a').size, 'l');
  assert.ok(!cardOf(layout, 'b'));
  assert.deepEqual(layout.groups[0].cards.map((c) => c.serviceId), ['a', 'c']);
  // Reused overrides are the base; the run's own win.
  const l2 = buildLayout({ run: { _id: 'r2', config: config(), layoutOverrides: { cards: { a: { size: 'm' } } } }, overrides: { cards: { a: { size: 'l', order: 5 }, b: { hidden: true } } } });
  assert.equal(cardOf(l2, 'a').size, 'm');
  assert.ok(!cardOf(l2, 'b'));
});

test('buildLayout: ui.widgets replaces the first protocol tab widgets', () => {
  const layout = buildLayout({ run: { _id: 'r3', config: config() } });
  assert.deepEqual(cardOf(layout, 'c').tabs[0].widgets, [{ type: 'topPaths' }, { type: 'statusCodes' }]);
  assert.deepEqual(cardOf(layout, 'a').tabs[0].widgets.map((w) => w.type), ['statusCodes', 'topPaths']);
});

let client;
let store;
let hub;
let ctx;
let server;
let base;
let currentUser = { id: 'admin1', role: 'admin', email: 'a@x' };

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db(dbName);
  store = createStore(db);
  await store.ensureIndexes();
  hub = createHub();
  ctx = { store, hub, db, clientDist: '/nonexistent' };
  ctx.auth = createAuth(ctx);
  ctx.auth.middleware = (req, res, next) => {
    req.user = currentUser;
    next();
  };
  ctx.layout = createLayoutService(ctx);
  assert.equal(ctx.layout.attach(), true);
  const app = createAdminApp(ctx);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/sim`;
  await store.runs.create({ _id: 'run-1', name: 'one', config: config('shared'), status: 'running', owner: { id: 'u1' } });
  await store.runs.create({ _id: 'run-2', name: 'two', config: config('shared'), status: 'running', owner: { id: 'u2' } });
  await store.runs.create({ _id: 'run-3', name: 'three', config: config('other'), status: 'running', owner: { id: 'u2' } });
});

after(async () => {
  ctx?.layout?.detach();
  hub?.close();
  if (server) await new Promise((r) => server.close(r));
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

const put = async (runId, body) => {
  const res = await fetch(`${base}/runs/${runId}/layout/overrides`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const get = async (runId) => (await fetch(`${base}/runs/${runId}/layout`)).json();

test('PUT overrides: permissions, validation, publish, and reuse by config name', async () => {
  const frames = { chunks: [], write(s) { this.chunks.push(s); return true; }, end() {}, on() {}, setHeader() {}, writeHead() {}, flushHeaders() {} };
  const before1 = await get('run-1');
  hub.subscribe('run-1', frames);

  currentUser = { id: 'other', role: 'member' };
  assert.equal((await put('run-1', { cards: { a: { size: 'l' } } })).status, 403);
  currentUser = { id: 'admin1', role: 'admin' };
  assert.equal((await put('nope', { cards: {} })).status, 404);
  assert.equal((await put('run-1', { cards: { a: { size: 'xl' } } })).status, 400);
  assert.equal((await put('run-1', { cards: { a: { hidden: 'yes' } } })).status, 400);

  currentUser = { id: 'u1', role: 'member' };
  const r = await put('run-1', { cards: { a: { size: 'l' }, b: { hidden: true } }, reuseForName: true });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.layoutOverrides.cards.a, { size: 'l' });
  const after1 = await get('run-1');
  assert.equal(cardOf(after1, 'a').size, 'l');
  assert.ok(!cardOf(after1, 'b'));
  assert.ok(after1.revision > before1.revision);
  assert.ok(frames.chunks.some((c) => c.includes('layout.updated')), 'layout.updated published');

  const run = await store.runs.get('run-1');
  assert.equal(run.layoutOverrides.cards.a.size, 'l');
  assert.equal((await client.db(dbName).collection('layout_overrides').findOne({ _id: 'shared' })).cards.a.size, 'l');

  // Later run of the same config name picks the reused overrides up; other names do not.
  const l2 = await get('run-2');
  assert.equal(cardOf(l2, 'a').size, 'l');
  assert.ok(!cardOf(l2, 'b'));
  const l3 = await get('run-3');
  assert.equal(cardOf(l3, 'a').size, 's');
  assert.ok(cardOf(l3, 'b'));
});
