// Event list filters for JSON-RPC batches and WebSocket connections (FR-8.4/8.5): batchId, connectionId
// (exact match, combined with the other filters, bodies still projected out) and comma-separated kinds.
// The events are the real proxy events recorded by test/client/record-rpc-ws-events.mjs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createEventsRouter } from '../server/routes/events.js';
import { createQuery } from '../server/query/index.js';
import { errorMiddleware } from '../server/errors.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const FIXTURE = JSON.parse(readFileSync(new URL('./client/fixtures/events-rpc-ws.json', import.meta.url), 'utf8'));
const RUN = FIXTURE._recorded.runId;
const BATCH = FIXTURE._recorded.batchId;
const CONNS = FIXTURE._recorded.connections;
const OTHER_RUN = 'r-other';

/** Every recorded event: full single-event responses, plus list items not fetched one by one. */
function recordedEvents() {
  const byId = new Map();
  for (const [path, body] of Object.entries(FIXTURE.responses)) {
    if (/\/events\/[^/?]+$/.test(path)) byId.set(body._id, body);
  }
  for (const [path, body] of Object.entries(FIXTURE.responses)) {
    if (!/\/events\?/.test(path)) continue;
    for (const e of body.items) if (!byId.has(e._id)) byId.set(e._id, e);
  }
  return [...byId.values()];
}

const EVENTS = recordedEvents();
let client;
let server;
let base;

async function list(query, runId = RUN) {
  const res = await fetch(`${base}/api/sim/runs/${encodeURIComponent(runId)}/events?${query}`);
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}
const ids = (items) => items.map((e) => e._id).sort();

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const store = createStore(client.db(dbName));
  await store.ensureIndexes();
  await store.runs.create({ _id: RUN, status: 'running' });
  await store.runs.create({ _id: OTHER_RUN, status: 'running' });
  await store.events.insertBatch(EVENTS);
  // The same batch / connection ids in another run must not leak into RUN's lists (and vice versa).
  await store.events.insertBatch(
    EVENTS.filter((e) => e.batchId === BATCH || e.connectionId === CONNS['/v1/driver']).map((e) => ({ ...e, _id: `other-${e._id}`, runId: OTHER_RUN })),
  );
  const app = express();
  app.use('/api/sim/runs', createEventsRouter({ store }));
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

test('fixture sanity: one batch with 5 elements, 4 connections', () => {
  assert.ok(BATCH);
  assert.equal(EVENTS.filter((e) => e.batchId === BATCH).length, 5);
  assert.equal(EVENTS.filter((e) => e.kind === 'ws-connection').length, 4);
  assert.ok(EVENTS.every((e) => e.runId === RUN));
});

test('buildFilter: batchId / connectionId exact, kind comma list -> $in, single kind unchanged', () => {
  const q = createQuery({ store: null });
  assert.deepEqual(q.buildFilter('r1', { batchId: 'b1', connectionId: 'c1', kind: 'jsonrpc, jsonrpc-batch' }), {
    runId: 'r1',
    batchId: 'b1',
    connectionId: 'c1',
    kind: { $in: ['jsonrpc', 'jsonrpc-batch'] },
    system: { $ne: true },
  });
  assert.equal(q.buildFilter('r1', { kind: 'ws-message' }).kind, 'ws-message');
  assert.equal(q.buildFilter('r1', { kind: 'ws-message,ws-message,' }).kind, 'ws-message');
  assert.equal('kind' in q.buildFilter('r1', { kind: ',' }), false);
  assert.equal('batchId' in q.buildFilter('r1', { batchId: '' }), false);
  // Express turns ?kind=a&kind=b into an array: same as the comma list.
  assert.deepEqual(q.buildFilter('r1', { kind: ['http', 'jsonrpc'] }).kind, { $in: ['http', 'jsonrpc'] });
});

test('batchId: exactly the batch elements of this run, newest first, bodies projected out', async () => {
  const body = await list(`batchId=${encodeURIComponent(BATCH)}&limit=500`);
  const expected = EVENTS.filter((e) => e.batchId === BATCH);
  assert.deepEqual(ids(body.items), ids(expected));
  assert.ok(body.items.every((e) => e.kind === 'jsonrpc' && e.batchId === BATCH && e.runId === RUN));
  for (const e of body.items) {
    assert.equal(e.request.body, undefined, 'request.body projected out');
    assert.equal(e.response.body, undefined, 'response.body projected out');
    assert.equal(e.request.method, 'POST', 'other request fields kept');
  }
  const ts = body.items.map((e) => Date.parse(e.ts));
  assert.deepEqual(ts, [...ts].sort((a, b) => b - a), 'newest first');
  // rpcId / rpcError survive the projection (the GUI batch tree needs them).
  const byOp = Object.fromEntries(body.items.map((e) => [e.operationKey, e]));
  assert.equal(byOp['account.get'].request.rpcId, 1);
  assert.equal(byOp['hold.release'].request.rpcId, undefined);
  assert.deepEqual(byOp['account.freeze'].response.rpcError, { code: -32601, message: 'Method not found' });
  assert.deepEqual(byOp['hold.capture'].response.rpcError, { code: 4001, message: 'hold expired' });
  assert.equal(body.items.some((e) => e.kind === 'jsonrpc-batch'), false, 'the container itself has no batchId');
});

test('batchId combines with decision, op and kind filters', async () => {
  const sim = await list(`batchId=${encodeURIComponent(BATCH)}&decision=simulate&limit=500`);
  assert.deepEqual(ids(sim.items), ids(EVENTS.filter((e) => e.batchId === BATCH && e.decision === 'simulate')));
  assert.deepEqual(sim.items.map((e) => e.operationKey).sort(), ['hold.capture', 'hold.create', 'hold.release']);
  const op = await list(`batchId=${encodeURIComponent(BATCH)}&op=account.freeze`);
  assert.equal(op.items.length, 1);
  assert.equal(op.items[0].decision, 'reject');
  const none = await list(`batchId=${encodeURIComponent(BATCH)}&kind=ws-message`);
  assert.deepEqual(none.items, []);
  const unknown = await list('batchId=no-such-batch');
  assert.deepEqual(unknown.items, []);
});

test('batchId and connectionId never cross runs', async () => {
  const other = await list(`batchId=${encodeURIComponent(BATCH)}&limit=500`, OTHER_RUN);
  assert.equal(other.items.length, 5);
  assert.ok(other.items.every((e) => e.runId === OTHER_RUN && e._id.startsWith('other-')));
  const mine = await list(`connectionId=${encodeURIComponent(CONNS['/v1/driver'])}&limit=500`);
  assert.ok(mine.items.every((e) => e.runId === RUN));
});

test('connectionId: the connection event and its messages; combines with kind / phase / direction', async () => {
  for (const [path, connId] of Object.entries(CONNS)) {
    const body = await list(`connectionId=${encodeURIComponent(connId)}&limit=500`);
    const expected = EVENTS.filter((e) => e.connectionId === connId);
    assert.deepEqual(ids(body.items), ids(expected), path);
    const conn = body.items.filter((e) => e.kind === 'ws-connection');
    assert.equal(conn.length, 1, `${path}: one connection document (open/closed share _id)`);
    assert.equal(conn[0]._id, connId);
    assert.equal(conn[0].request.path, path);
    for (const e of body.items) {
      assert.equal(e.request?.body, undefined);
      assert.equal(e.response?.body, undefined);
    }
    // Transform lists stay in the list projection.
    for (const e of body.items.filter((x) => x.transform)) assert.ok(Array.isArray(e.transform) && e.transform.length > 0);
  }
  const driver = CONNS['/v1/driver'];
  const msgs = await list(`connectionId=${encodeURIComponent(driver)}&kind=ws-message`);
  assert.ok(msgs.items.length >= 3);
  assert.ok(msgs.items.every((e) => e.kind === 'ws-message' && e.connectionId === driver));
  const closed = await list(`connectionId=${encodeURIComponent(driver)}&phase=closed`);
  assert.equal(closed.items.length, 1);
  assert.equal(closed.items[0].ws.closeCode, 4001);
  const open = await list(`connectionId=${encodeURIComponent(CONNS['/v1/connection'])}&phase=open`);
  assert.equal(open.items.length, 1, 'the connection still open at recording time');
  const loc = await list(`connectionId=${encodeURIComponent(driver)}&op=${encodeURIComponent('/driver › locationUpdate')}`);
  assert.equal(loc.items.length, 1);
  assert.ok(loc.items[0].transform.some((t) => t.path === 'headingDeg' && t.action === 'removed'));
  assert.equal(loc.items[0].request.wsDirection, 'client');
});

test('kind accepts a comma list (any order, spaces trimmed) and keeps combining with other filters', async () => {
  const rpc = await list(`kind=${encodeURIComponent('jsonrpc,jsonrpc-batch')}&limit=500`);
  assert.deepEqual(ids(rpc.items), ids(EVENTS.filter((e) => e.kind === 'jsonrpc' || e.kind === 'jsonrpc-batch')));
  const ws = await list(`kind=${encodeURIComponent(' ws-message , ws-connection ')}&limit=500`);
  assert.deepEqual(ids(ws.items), ids(EVENTS.filter((e) => e.kind === 'ws-message' || e.kind === 'ws-connection')));
  const single = await list('kind=jsonrpc-batch');
  assert.deepEqual(ids(single.items), [BATCH]);
  const repeated = await list('kind=jsonrpc-batch&kind=ws-connection&limit=500');
  assert.equal(repeated.items.length, 5);
  const withDecision = await list(`kind=${encodeURIComponent('jsonrpc,ws-message')}&decision=reject&limit=500`);
  assert.ok(withDecision.items.length >= 2);
  assert.ok(withDecision.items.every((e) => e.decision === 'reject' && ['jsonrpc', 'ws-message'].includes(e.kind)));
  const svc = await list(`kind=${encodeURIComponent('jsonrpc,ws-message')}&service=fleet-gw&limit=500`);
  assert.ok(svc.items.length > 0 && svc.items.every((e) => e.kind === 'ws-message' && e.serviceId === 'fleet-gw'));
});

test('paging with a cursor works together with connectionId', async () => {
  const conn = CONNS['/v1/trips/t-77'];
  const total = EVENTS.filter((e) => e.connectionId === conn).length;
  const seen = [];
  let cursor = null;
  for (let i = 0; i < 20; i += 1) {
    const page = await list(`connectionId=${encodeURIComponent(conn)}&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    seen.push(...page.items.map((e) => e._id));
    assert.ok(page.items.every((e) => e.connectionId === conn));
    if (!page.nextCursor) break;
    cursor = page.nextCursor;
  }
  assert.equal(seen.length, total);
  assert.equal(new Set(seen).size, total);
});
