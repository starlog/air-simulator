// Contract test for docs/m3-contracts.md §S16 (AC-P1-9): a scenario posted to POST /api/sim/runs/:runId/scenarios is
// turned into a job by the server module (server/scenarios/index.js) from a real compiled plan, run by the real
// driver (packages/proxy/src/main.js 'scenario.run' → driver.js runScenario) against an in-process REST Target, and
// the report is stored in `reports` with kind 'scenario'. The scenario is examples/golden-store/scenarios/order-payment.yaml
// (create order → pay → get order, chained by the captured orderId).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import express from 'express';
import YAML from 'yaml';
import { MongoClient } from 'mongodb';
import { sampleValue } from 'protocol-designer/wire';
import { createStore } from '../server/store/index.js';
import { compilePlan } from '../server/compiler/index.js';
import { createScenarios, validateScenario } from '../server/scenarios/index.js';
import { createScenariosRouter } from '../server/routes/scenarios.js';
import { errorMiddleware } from '../server/errors.js';
// Relative imports: worktrees resolve workspace packages to the main checkout.
import { createControlHandlers } from '../../proxy/src/main.js';
import { runScenario as driverRunScenario } from '../../proxy/src/driver.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${crypto.randomBytes(5).toString('hex')}`;
const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const STORE = readJson('./fixtures/designer/online-store-api@2.0.0.json');
const SCENARIO = YAML.parse(readFileSync(new URL('../../../examples/golden-store/scenarios/order-payment.yaml', import.meta.url), 'utf8'));
const TOKEN = 'Bearer scenario-token';
const OWNER = { id: 'u-owner', email: 'owner@example.com', name: 'Owner', role: 'member' };
const OTHER = { id: 'u-other', email: 'other@example.com', name: 'Other', role: 'member' };
const BASE = '/v2'; // servers[0].url of online-store-api@2.0.0

// ── In-process stateful REST Target (online-store-api@2.0.0) ─────────────────

function startStoreTarget() {
  const models = STORE.spec.models;
  const endpoint = (method, path) => STORE.spec.endpoints.find((e) => e.method === method && e.path === path);
  const schemaOf = (ep, status) => ep.responses.find((r) => String(r.status) === String(status)).schema;
  const orders = new Map();
  const calls = [];
  let seq = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { return send(400, { code: 'bad_json', message: 'invalid JSON' }); }
      const url = new URL(req.url, 'http://x');
      calls.push({ method: req.method, path: url.pathname, headers: req.headers, body });
      if (req.headers.authorization !== TOKEN) return send(401, { code: 'unauthorized', message: 'missing token' });
      let m;
      if (req.method === 'POST' && url.pathname === `${BASE}/orders`) {
        const order = sampleValue(schemaOf(endpoint('POST', '/orders'), 201), models);
        order.id = `ord_${++seq}_${crypto.randomBytes(3).toString('hex')}`;
        order.status = 'awaiting_payment';
        orders.set(order.id, order);
        return send(201, order);
      }
      if (req.method === 'POST' && (m = /^\/v2\/orders\/([^/]+)\/payments$/.exec(url.pathname))) {
        const order = orders.get(decodeURIComponent(m[1]));
        if (!order) return send(404, { code: 'not_found', message: 'order not found' });
        const payment = sampleValue(schemaOf(endpoint('POST', '/orders/{orderId}/payments'), 201), models);
        Object.assign(payment, { id: `pay_${++seq}`, orderId: order.id, method: body?.method ?? payment.method, status: 'succeeded' });
        order.status = 'paid';
        return send(201, payment);
      }
      if (req.method === 'GET' && (m = /^\/v2\/orders\/([^/]+)$/.exec(url.pathname))) {
        const order = orders.get(decodeURIComponent(m[1]));
        return order ? send(200, order) : send(404, { code: 'not_found', message: 'order not found' });
      }
      return send(404, { code: 'not_found', message: 'no route' });
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, calls, orders, port: server.address().port })));
}

// ── Server side: real store, compiled plan, scenarios router; driver via the proxy control handler ─────────

let client;
let db;
let store;
let target;
let app;
let appServer;
let base;
const sentCommands = [];
let currentUser = OWNER;

async function seedRun(runId, { status = 'running', conformance } = {}) {
  await store.runs.create({ _id: runId, status, owner: { kind: 'user', id: OWNER.id, email: OWNER.email }, config: { conformance } });
  await store.services.upsert(runId, 'store-api', { role: 'target', docker: { simIp: '127.0.0.1' }, image: { ref: 'aircode/store-api:3.6.0', id: 'sha256:s' } });
  await store.services.upsert(runId, 'driver', { role: 'driver', virtual: true });
  const plan = await compilePlan({
    runId,
    serviceId: 'store-api',
    revision: 1,
    simulation: { overrides: [], stubs: [] },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    topology: { ingress: [{ port: target.port, mode: 'protocol', protocols: [STORE.protocolId] }], egress: [], peers: {}, ctlGateway: null },
    serves: [{ protocolId: STORE.protocolId, name: STORE.name, type: STORE.type, port: target.port, supported: STORE, target: STORE, targetSpecified: false }],
  });
  await store.plans.save(plan);
  await store.plans.save({ mode: 'driver', runId, serviceId: 'driver', revision: 1, ingress: [], egress: [] });
  return plan;
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  store = createStore(db);
  await store.ensureIndexes();
  target = await startStoreTarget();
  // The ack result flows back exactly as the driver proxy's control handler produces it.
  const handlers = createControlHandlers({ cfg: {}, ips: {}, state: {}, planClient: null, ingest: null, metrics: null, shutdown() {} });
  const ctx = {
    store,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    ingest: {
      control: {
        send: async (runId, serviceId, cmd) => {
          sentCommands.push({ runId, serviceId, cmd: structuredClone(cmd) });
          return handlers[cmd.type]({ ...cmd, requestId: 'rq-1' });
        },
      },
    },
  };
  ctx.scenarios = createScenarios(ctx);
  app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { ...currentUser };
    next();
  });
  app.use('/api/sim/runs', createScenariosRouter(ctx));
  app.use(errorMiddleware);
  appServer = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${appServer.address().port}`;
  app.ctx = ctx;
});

after(async () => {
  await app?.ctx?.scenarios?.stop();
  appServer?.closeAllConnections?.();
  target?.server.closeAllConnections?.();
  await Promise.all([appServer, target?.server].filter(Boolean).map((s) => new Promise((r) => s.close(r))));
  if (client) {
    await client.db(dbName).dropDatabase();
    await client.close();
  }
});

async function api(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function waitReport(runId, reportId) {
  for (let i = 0; i < 300; i += 1) {
    const r = await api('GET', `/api/sim/runs/${runId}/scenarios/${reportId}`);
    if (r.status === 200 && r.body.finishedAt) return r.body;
    await new Promise((x) => setTimeout(x, 20));
  }
  throw new Error('scenario report did not finish');
}

const conformanceAuth = { timeout: 2000, auth: { headers: { Authorization: TOKEN } } };

test('order-payment.yaml: create order → pay → get order chained by the captured orderId', async () => {
  await seedRun('r-ok', { conformance: conformanceAuth });
  const before = target.calls.length;
  const posted = await api('POST', '/api/sim/runs/r-ok/scenarios', { scenario: SCENARIO });
  assert.equal(posted.status, 202, JSON.stringify(posted.body));
  assert.match(posted.body.reportId, /^sc-/);
  const report = await waitReport('r-ok', posted.body.reportId);

  // The job sent to the driver: control 'scenario.run' with one resolved step per scenario step.
  const sent = sentCommands.find((c) => c.cmd.reportId === posted.body.reportId);
  assert.equal(sent.serviceId, 'driver');
  assert.equal(sent.cmd.type, 'scenario.run');
  assert.equal(sent.cmd.job.name, 'order-payment');
  assert.deepEqual(sent.cmd.job.steps.map((s) => [s.call, s.method, s.path, s.basePath]), [
    ['POST /orders', 'POST', '/orders', BASE],
    ['POST /orders/{orderId}/payments', 'POST', '/orders/{orderId}/payments', BASE],
    ['GET /orders/{orderId}', 'GET', '/orders/{orderId}', BASE],
  ]);
  for (const s of sent.cmd.job.steps) assert.deepEqual(s.destination, { simIp: '127.0.0.1', port: target.port });

  // Stored report (kind 'scenario', same `reports` collection as conformance).
  const stored = await db.collection('reports').findOne({ _id: posted.body.reportId });
  assert.equal(stored.kind, 'scenario');
  assert.equal(stored.scenario, 'order-payment');
  assert.equal(stored.runId, 'r-ok');
  assert.equal(stored.actor, OWNER.email);
  assert.ok(stored.finishedAt instanceof Date);
  assert.deepEqual(stored.summary, { passed: 3, failed: 0, inconclusive: 0, skipped: 0 });
  assert.equal(stored.status, 'passed');
  assert.deepEqual(report.results.map((r) => [r.step, r.operation, r.service, r.status, r.httpStatus]), [
    [0, 'POST /orders', 'store-api', 'passed', 201],
    [1, 'POST /orders/{orderId}/payments', 'store-api', 'passed', 201],
    [2, 'GET /orders/{orderId}', 'store-api', 'passed', 200],
  ]);

  // Capture chaining: the id created by the Target flows into the next two paths.
  const calls = target.calls.slice(before);
  assert.equal(calls.length, 3);
  const orderId = report.results[0].captured.orderId;
  assert.ok(target.orders.has(orderId), 'captured orderId is the id created by the Target');
  assert.equal(calls[0].path, `${BASE}/orders`);
  assert.equal(calls[1].path, `${BASE}/orders/${orderId}/payments`);
  assert.equal(calls[2].path, `${BASE}/orders/${orderId}`);
  assert.equal(target.orders.get(orderId).status, 'paid');
  // Request parts: step headers, run auth, required headers sampled, step body merged over the T sample.
  assert.equal(calls[0].headers['idempotency-key'], '9a5c2f4e-3b1d-4c8e-9f20-6d7a1b2c3e40');
  assert.ok(calls.every((c) => c.headers.authorization === TOKEN));
  assert.ok(calls[1].headers['idempotency-key'], 'required header of the payments call is sampled');
  assert.deepEqual(calls[0].body.items, [{ productId: 'p-1001', quantity: 1 }]);
  assert.equal(calls[1].body.method, 'card');
  assert.equal(calls[1].body.amount, 10);
  assert.equal(typeof calls[1].body.token, 'string');
  // Each step has its own trace id, sent as x-air-trace-id.
  assert.deepEqual(calls.map((c) => c.headers['x-air-trace-id']), report.results.map((r) => r.traceId));
  assert.equal(new Set(report.results.map((r) => r.traceId)).size, 3);
});

test('a failed expectation fails the step and skips the remaining steps', async () => {
  await seedRun('r-fail', { conformance: conformanceAuth });
  const scenario = {
    name: 'expect-fail',
    steps: [
      { call: 'POST /orders', service: 'store-api', capture: { orderId: '$.id' }, expect: { status: 201, jsonPath: { '$.status': 'awaiting_payment' } } },
      { call: 'GET /orders/{orderId}', service: 'store-api', expect: { status: 200, jsonPath: { '$.id': '{{orderId}}', '$.status': 'shipped' } } },
      { call: 'GET /orders/{orderId}', service: 'store-api' },
    ],
  };
  const posted = await api('POST', '/api/sim/runs/r-fail/scenarios', { scenario });
  assert.equal(posted.status, 202);
  const report = await waitReport('r-fail', posted.body.reportId);
  assert.deepEqual(report.results.map((r) => r.status), ['passed', 'failed', 'skipped']);
  const failed = report.results[1];
  assert.equal(failed.reason, 'expectation-failed');
  // `{{orderId}}` in an expectation resolves to the captured value; only $.status mismatches.
  assert.deepEqual(failed.violations.map((v) => v.path), ['$.status']);
  assert.equal(failed.violations[0].actual, 'awaiting_payment');
  assert.equal(report.results[2].reason, 'previous-step-failed');
  assert.deepEqual(report.summary, { passed: 1, failed: 1, inconclusive: 0, skipped: 1 });
  assert.equal(report.status, 'failed');
});

test('status mismatch, missing capture and unresolved variables are step failures', async () => {
  await seedRun('r-reasons', { conformance: conformanceAuth });
  const run = async (steps) => {
    const posted = await api('POST', '/api/sim/runs/r-reasons/scenarios', { scenario: { name: 'reasons', steps } });
    assert.equal(posted.status, 202, JSON.stringify(posted.body));
    return (await waitReport('r-reasons', posted.body.reportId)).results;
  };
  let r = await run([{ call: 'GET /orders/{orderId}', service: 'store-api', request: { path: '/orders/nope' } }]);
  assert.equal(r[0].status, 'failed');
  assert.equal(r[0].reason, 'status-mismatch');
  assert.equal(r[0].httpStatus, 404);
  r = await run([{ call: 'GET /orders/{orderId}', service: 'store-api', request: { path: '/orders/nope' }, expect: { status: 404, schema: true } }]);
  assert.equal(r[0].status, 'passed', JSON.stringify(r[0]));
  r = await run([{ call: 'POST /orders', service: 'store-api', capture: { x: '$.nothing.here' } }]);
  assert.equal(r[0].reason, 'capture-missing');
  r = await run([{ call: 'GET /orders/{orderId}', service: 'store-api', request: { path: '/orders/{{missing}}' } }]);
  assert.equal(r[0].reason, 'unresolved-variable');
  // Without request.path the T path is filled from variables (scenario.vars here).
  const posted = await api('POST', '/api/sim/runs/r-reasons/scenarios', {
    scenario: { name: 'vars', vars: { orderId: 'nope' }, steps: [{ call: 'GET /orders/{orderId}', service: 'store-api', expect: { status: '4xx' } }] },
  });
  const rep = await waitReport('r-reasons', posted.body.reportId);
  assert.equal(rep.results[0].status, 'passed');
  assert.equal(target.calls.at(-1).path, `${BASE}/orders/nope`);
});

test('POST /scenarios validates the scenario, the operations and the caller', async () => {
  await seedRun('r-val', { conformance: conformanceAuth });
  await seedRun('r-stopped', { status: 'stopped', conformance: conformanceAuth });
  const count = sentCommands.length;
  let r = await api('POST', '/api/sim/runs/r-val/scenarios', {});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'invalid-scenario');
  r = await api('POST', '/api/sim/runs/r-val/scenarios', { scenario: { name: 's', steps: [] } });
  assert.equal(r.status, 400);
  r = await api('POST', '/api/sim/runs/r-val/scenarios', { scenario: { name: 's', steps: [{ call: 'POST /orders', service: 'store-api', capture: { id: 'id' } }] } });
  assert.equal(r.status, 400);
  assert.equal(r.body.step, 0);
  r = await api('POST', '/api/sim/runs/r-val/scenarios', { scenario: { name: 's', steps: [{ call: 'DELETE /nothing', service: 'store-api' }] } });
  assert.equal(r.status, 404);
  assert.equal(r.body.code, 'operation-not-found');
  r = await api('POST', '/api/sim/runs/r-val/scenarios', { scenario: { name: 's', steps: [{ call: 'POST /orders', service: 'ghost' }] } });
  assert.equal(r.status, 404);
  assert.equal(r.body.code, 'service-not-found');
  r = await api('POST', '/api/sim/runs/missing/scenarios', { scenario: SCENARIO });
  assert.equal(r.status, 404);
  assert.equal(r.body.code, 'run-not-found');
  r = await api('POST', '/api/sim/runs/r-stopped/scenarios', { scenario: SCENARIO });
  assert.equal(r.status, 409);
  currentUser = OTHER;
  try {
    r = await api('POST', '/api/sim/runs/r-val/scenarios', { scenario: SCENARIO });
    assert.equal(r.status, 403);
  } finally {
    currentUser = OWNER;
  }
  assert.equal(sentCommands.length, count, 'nothing is sent to the driver for rejected scenarios');
  r = await api('GET', '/api/sim/runs/r-val/scenarios/sc-nope');
  assert.equal(r.status, 404);
});

test('validateScenario normalizes the golden scenario', () => {
  const sc = validateScenario(SCENARIO);
  assert.equal(sc.name, 'order-payment');
  assert.equal(sc.steps.length, 3);
  assert.deepEqual(sc.steps[0].capture, { orderId: '$.id' });
  assert.equal(sc.steps[1].request.path, '/orders/{{orderId}}/payments');
});

test('driver runScenario keeps the type of whole-string templates in JSON bodies', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ url: req.url, body: raw ? JSON.parse(raw) : null });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ n: 7, obj: { a: [1, 2] }, echo: raw ? JSON.parse(raw) : null }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const destination = { simIp: '127.0.0.1', port: srv.address().port };
    const out = await driverRunScenario({
      steps: [
        { call: 'POST /a', method: 'POST', path: '/a', basePath: '', target: {}, destination, capture: { n: '$.n', obj: '$.obj' } },
        {
          call: 'POST /b', method: 'POST', path: '/b', basePath: '', target: {}, destination,
          request: { query: { q: '{{n}}' }, body: { count: '{{n}}', label: 'n={{n}}', nested: '{{obj}}', first: '{{obj.a}}' } },
          expect: { jsonPath: { '$.echo.count': 7, '$.echo.nested.a[1]': 2 } },
        },
      ],
    });
    assert.deepEqual(out.results.map((r) => r.status), ['passed', 'passed'], JSON.stringify(out.results));
    assert.deepEqual(seen[1].body, { count: 7, label: 'n=7', nested: { a: [1, 2] }, first: [1, 2] });
    assert.equal(seen[1].url, '/b?q=7');
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
  }
});
