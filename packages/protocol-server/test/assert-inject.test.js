// Contract tests for GET /runs/:id/assert (§S17) and POST .../ws/:connectionId/inject (§S19, §X8).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createAssertRouter } from '../server/routes/assert.js';
import { createWsInjectRouter } from '../server/routes/ws-inject.js';
import { errorMiddleware } from '../server/errors.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
let client;
let server;
let base;
let user = { id: 'u1', email: 'u1@x', role: 'user' };
const sent = [];
let sendImpl = async () => ({ ok: true, eventId: 'ev-1' });

const planOf = (serviceId, revision, decisions) => ({
  runId: 'r1',
  serviceId,
  revision,
  protocols: [{ protocolId: 'p', type: 'rest', operations: decisions.map((d, i) => ({ key: `GET /o${i}`, decision: d })) }],
});

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const store = createStore(client.db(dbName));
  await store.ensureIndexes();
  await store.runs.create({ _id: 'r1', status: 'running', owner: { kind: 'user', id: 'u1', email: 'u1@x' } });
  await store.services.upsert('r1', 'a', { status: 'running' });
  await store.services.upsert('r1', 'b', { status: 'running' });
  await store.plans.save(planOf('a', 1, ['bypass', 'bypass']));
  await store.plans.save(planOf('a', 2, ['simulate', 'simulate', 'reject', 'bypass']));
  await store.plans.save(planOf('b', 1, ['bypass']));
  const m = (serviceId, request, response) => ({
    ts: new Date(),
    meta: { runId: 'r1', serviceId, direction: 'ingress', operationKey: 'GET /o0', decision: 'simulate', statusClass: '2xx' },
    count: 1, errors: 0, bytesIn: 0, bytesOut: 0, latency: [], violations: { request, response },
  });
  await store.metrics.insertDeltas([m('a', 1, 2), m('a', 0, 3)]);
  await store.reports.save({ _id: 'cf-old', runId: 'r1', serviceId: 'a', kind: 'conformance', createdAt: new Date(1000), finishedAt: new Date(2000), summary: { passed: 0, failed: 1, inconclusive: 0, skipped: 0 } });
  await store.reports.save({ _id: 'cf-new', runId: 'r1', serviceId: 'a', kind: 'conformance', createdAt: new Date(5000), finishedAt: new Date(6000), summary: { passed: 3, failed: 0, inconclusive: 0, skipped: 1 } });
  await store.reports.save({ _id: 'sc-1', runId: 'r1', serviceId: 'a', kind: 'scenario', createdAt: new Date(9000), finishedAt: new Date(9500), summary: { passed: 0, failed: 5 } });
  await store.reports.save({ _id: 'cf-b', runId: 'r1', serviceId: 'b', kind: 'conformance', createdAt: new Date(5000), finishedAt: null, summary: { passed: 0, failed: 0 } });

  const ctx = {
    store,
    ingest: { control: { send: async (...args) => { sent.push(args); return sendImpl(...args); } } },
  };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.user = user; next(); });
  app.use('/api/sim/runs', createAssertRouter(ctx));
  app.use('/api/sim/runs', createWsInjectRouter(ctx));
  app.use(errorMiddleware);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api/sim/runs`;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

const inject = (body, cid = 'c1') => fetch(`${base}/r1/services/a/ws/${cid}/inject`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

test('assert summary uses the latest plan, metrics and conformance report', async () => {
  const res = await fetch(`${base}/r1/assert`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.runId, 'r1');
  const a = body.services.find((s) => s.serviceId === 'a');
  assert.deepEqual({ ...a, conformance: undefined }, {
    serviceId: 'a', operations: 4, simulate: 2, reject: 1, bypass: 1, simulateRatio: 0.75,
    violations: { request: 1, response: 5 }, conformance: undefined,
  });
  assert.equal(a.conformance.reportId, 'cf-new');
  assert.equal(a.conformance.status, 'pass');
  assert.equal(a.conformance.summary.passed, 3);
  const b = body.services.find((s) => s.serviceId === 'b');
  assert.equal(b.conformance.status, 'none');
  assert.deepEqual(b.violations, { request: 0, response: 0 });
});

test('assert filters by service and 404s unknown run/service', async () => {
  const body = await (await fetch(`${base}/r1/assert?service=b`)).json();
  assert.deepEqual(body.services.map((s) => s.serviceId), ['b']);
  assert.equal((await fetch(`${base}/r1/assert?service=zzz`)).status, 404);
  assert.equal((await fetch(`${base}/nope/assert`)).status, 404);
});

test('inject sends exactly the ws.inject command and returns the eventId', async () => {
  sent.length = 0;
  const res = await inject({ message: 'chat › pong', payload: { n: 1 } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { eventId: 'ev-1' });
  assert.deepEqual(sent, [['r1', 'a', { type: 'ws.inject', connectionId: 'c1', message: 'chat › pong', payload: { n: 1 } }]]);
  sent.length = 0;
  await inject({ message: 'chat › pong' });
  assert.deepEqual(sent[0][2], { type: 'ws.inject', connectionId: 'c1', message: 'chat › pong' });
});

test('inject maps ack errors to 404/400', async () => {
  sendImpl = async () => { throw new Error('connection-not-found'); };
  assert.equal((await inject({ message: 'chat › pong' })).status, 404);
  sendImpl = async () => { throw new Error('message-not-found'); };
  assert.equal((await inject({ message: 'chat › pong' })).status, 404);
  sendImpl = async () => { throw new Error('message-not-server-direction'); };
  assert.equal((await inject({ message: 'chat › ping' })).status, 400);
  sendImpl = async () => ({ ok: true, eventId: 'ev-1' });
});

test('inject validates the body and requires owner or admin', async () => {
  sent.length = 0;
  assert.equal((await inject({})).status, 400);
  user = { id: 'u2', email: 'u2@x', role: 'user' };
  assert.equal((await inject({ message: 'chat › pong' })).status, 403);
  user = { id: 'u3', email: 'u3@x', role: 'admin' };
  assert.equal((await inject({ message: 'chat › pong' })).status, 200);
  assert.equal(sent.length, 1);
  user = { id: 'u1', email: 'u1@x', role: 'user' };
  assert.equal((await fetch(`${base}/nope/services/a/ws/c1/inject`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"message":"x"}' })).status, 404);
});
