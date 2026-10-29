#!/usr/bin/env node
// Records the real conformance / scenario report responses rendered by the ConformancePage tests (FR-8.22, §S16).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-conformance-m3.mjs
//
// Scenarios run through the real scenarios module + real driver (proxy control handler) against an in-process REST
// Target, exactly like test/scenarios.test.js. Conformance reports are stored with the document shape of
// server/conformance startJob/finish. The real routers answer; output: fixtures/conformance-m3.json as
//   { "_recorded": {...}, "responses": { "GET path": { status, body } } }.
import crypto from 'node:crypto';
import http from 'node:http';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import YAML from 'yaml';
import { MongoClient } from 'mongodb';
import { sampleValue } from 'protocol-designer/wire';
import { createStore } from '../../server/store/index.js';
import { compilePlan } from '../../server/compiler/index.js';
import { createScenarios } from '../../server/scenarios/index.js';
import { createScenariosRouter } from '../../server/routes/scenarios.js';
import { createConformanceRouter } from '../../server/routes/conformance.js';
import { errorMiddleware } from '../../server/errors.js';
import { createControlHandlers } from '../../../proxy/src/main.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/conformance-m3.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${crypto.randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-conformance-m3]', ...a);
const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const STORE = readJson('../fixtures/designer/online-store-api@2.0.0.json');
const SCENARIO = YAML.parse(readFileSync(new URL('../../../../examples/golden-store/scenarios/order-payment.yaml', import.meta.url), 'utf8'));
const TOKEN = 'Bearer scenario-token';
const BASE = '/v2';
const RUN = 'r-20261029-conf';

function startStoreTarget() {
  const models = STORE.spec.models;
  const endpoint = (method, path) => STORE.spec.endpoints.find((e) => e.method === method && e.path === path);
  const schemaOf = (ep, status) => ep.responses.find((r) => String(r.status) === String(status)).schema;
  const orders = new Map();
  let seq = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
      const body = raw ? JSON.parse(raw) : null;
      const url = new URL(req.url, 'http://x');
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
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, port: server.address().port })));
}

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  let appServer;
  let target;
  let scenarios;
  try {
    const store = createStore(client.db(dbName));
    await store.ensureIndexes();
    target = await startStoreTarget();
    await store.runs.create({ _id: RUN, status: 'running', owner: { kind: 'user', id: 'u1', email: 'owner@example.com' }, config: { conformance: { timeout: 2000, auth: { headers: { Authorization: TOKEN } } } } });
    await store.services.upsert(RUN, 'store-api', { role: 'target', docker: { simIp: '127.0.0.1' }, image: { ref: 'aircode/store-api:3.6.0', id: 'sha256:s' }, metadata: { serverName: 'store-api', releaseVersion: '3.6.0' } });
    await store.services.upsert(RUN, 'driver', { role: 'driver', virtual: true });
    const plan = await compilePlan({
      runId: RUN, serviceId: 'store-api', revision: 1, simulation: { overrides: [], stubs: [] },
      capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
      topology: { ingress: [{ port: target.port, mode: 'protocol', protocols: [STORE.protocolId] }], egress: [], peers: {}, ctlGateway: null },
      serves: [{ protocolId: STORE.protocolId, name: STORE.name, type: STORE.type, port: target.port, supported: STORE, target: STORE, targetSpecified: false }],
    });
    await store.plans.save(plan);
    await store.plans.save({ mode: 'driver', runId: RUN, serviceId: 'driver', revision: 1, ingress: [], egress: [] });

    const handlers = createControlHandlers({ cfg: {}, ips: {}, state: {}, planClient: null, ingest: null, metrics: null, shutdown() {} });
    const ctx = {
      store,
      log: { info() {}, warn() {}, error() {}, debug() {} },
      ingest: { control: { send: async (runId, serviceId, cmd) => handlers[cmd.type]({ ...cmd, requestId: 'rq-1' }) } },
    };
    scenarios = createScenarios(ctx);
    ctx.scenarios = scenarios;
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { id: 'u1', email: 'owner@example.com', role: 'member' }; next(); });
    app.use('/api/sim/runs', createScenariosRouter(ctx));
    app.use('/api/sim/runs', createConformanceRouter(ctx));
    app.use(errorMiddleware);
    appServer = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${appServer.address().port}`;
    const call = async (method, path, body) => {
      const res = await fetch(`${base}${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    };

    // Conformance reports for store-api: an older one and a newer one (statuses change per operation).
    const target0 = { serverName: 'store-api', releaseVersion: '3.6.0', image: { ref: 'aircode/store-api:3.6.0', id: 'sha256:s' } };
    const mk = (id, startedAt, rows) => {
      const summary = { passed: 0, failed: 0, inconclusive: 0, skipped: 0 };
      for (const r of rows) summary[r.status] += 1;
      return {
        _id: id, runId: RUN, serviceId: 'store-api', kind: 'conformance', actor: 'owner@example.com',
        options: { service: 'store-api', select: [], includeUnsafe: false, all: false }, target: target0, planRevision: 1,
        protocols: [STORE.protocolId], startedAt: new Date(startedAt), finishedAt: new Date(new Date(startedAt).getTime() + 5000), summary,
        results: rows.map((r) => ({ protocolId: STORE.protocolId, eventIds: [], violations: [], ...r })),
      };
    };
    const PAY = 'POST /orders/{orderId}/payments';
    await store.reports.save(mk('cf-old-0001', '2026-10-29T01:00:00Z', [
      { operation: 'GET /categories', status: 'passed' },
      { operation: 'POST /orders', status: 'failed', reason: 'schema-violation', violations: [{ path: '$.id', message: 'required', traceId: 'a1b2c3d4-0000-4000-8000-000000000001' }] },
      { operation: PAY, status: 'skipped', reason: 'unsafe-skipped' },
      { operation: 'GET /orders/{orderId}', status: 'inconclusive', reason: 'no-fixture' },
    ]));
    await store.reports.save(mk('cf-new-0002', '2026-10-29T02:00:00Z', [
      { operation: 'GET /categories', status: 'failed', reason: 'status-mismatch' },
      { operation: 'POST /orders', status: 'passed' },
      { operation: PAY, status: 'skipped', reason: 'unsafe-skipped' },
      { operation: 'GET /orders/{orderId}', status: 'passed' },
      { operation: 'GET /products', status: 'passed' },
    ]));

    // Scenario reports: order-payment (passes) and one whose expectation fails.
    const run = async (scenario) => {
      const posted = await call('POST', `/api/sim/runs/${RUN}/scenarios`, { scenario });
      if (posted.status !== 202) throw new Error(JSON.stringify(posted));
      for (let i = 0; i < 300; i += 1) {
        const r = await call('GET', `/api/sim/runs/${RUN}/scenarios/${posted.body.reportId}`);
        if (r.body.finishedAt) return posted.body.reportId;
        await new Promise((x) => setTimeout(x, 20));
      }
      throw new Error('scenario did not finish');
    };
    const okId = await run(SCENARIO);
    const failId = await run({
      name: 'expect-fail',
      steps: [
        { call: 'POST /orders', service: 'store-api', capture: { orderId: '$.id' }, expect: { status: 201, jsonPath: { '$.status': 'awaiting_payment' } } },
        { call: 'GET /orders/{orderId}', service: 'store-api', expect: { status: 200, jsonPath: { '$.id': '{{orderId}}', '$.status': 'shipped' } } },
        { call: 'GET /orders/{orderId}', service: 'store-api' },
      ],
    });

    const paths = [
      `/api/sim/runs/${RUN}/conformance`,
      `/api/sim/runs/${RUN}/conformance/cf-old-0001`,
      `/api/sim/runs/${RUN}/conformance/cf-new-0002`,
      `/api/sim/runs/${RUN}/conformance/${okId}`,
      `/api/sim/runs/${RUN}/conformance/${failId}`,
      `/api/sim/runs/${RUN}/scenarios/${okId}`,
      `/api/sim/runs/${RUN}/scenarios/${failId}`,
      `/api/sim/runs/${RUN}/scenarios/cf-new-0002`,
    ];
    const responses = {};
    for (const p of paths) {
      const r = await call('GET', p);
      responses[`GET ${p}`] = r;
      log(r.status, p);
    }
    const out = { _recorded: { at: new Date().toISOString(), runId: RUN, oldReport: 'cf-old-0001', newReport: 'cf-new-0002', scenarioOk: okId, scenarioFail: failId }, responses };
    writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
    log('wrote', OUT);
  } finally {
    await scenarios?.stop();
    appServer?.closeAllConnections?.();
    target?.server.closeAllConnections?.();
    await Promise.all([appServer, target?.server].filter(Boolean).map((s) => new Promise((r) => s.close(r))));
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
