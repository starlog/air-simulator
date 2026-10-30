#!/usr/bin/env node
// Records the real load-test responses rendered by load-report.test.js (docs/m4-contracts.md §G, §S2, §X4).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-load-m4.mjs
//
// Real scenarios service + router + hub run in-process on a throwaway database. The driver control channel is a
// fake that hands scenario.run / scenario.stop to the real proxy control handlers (packages/proxy/src/main.js ->
// driver.js runLoad), which drive an in-process REST Target and post load progress back into the scenarios
// service (like POST /ingest/v1/load/progress). Recorded: a passed load report, a stopped one (POST stop), a failed
// one, their running snapshots with `progress`, and the hub load.progress / scenario.finished frames.
// Output: fixtures/load-m4.json as { "_recorded": {...}, "responses": { "METHOD path": { status, body } },
// "progress": { "<reportId>": [frames] }, "finished": { "<reportId>": frame } }.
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
import { createHub } from '../../server/stream/hub.js';
import { errorMiddleware } from '../../server/errors.js';
import { createControlHandlers } from '../../../proxy/src/main.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/load-m4.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${crypto.randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-load-m4]', ...a);
const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const STORE = readJson('../fixtures/designer/online-store-api@2.0.0.json');
const SCENARIO = YAML.parse(readFileSync(new URL('../../../../examples/golden-store/scenarios/order-payment.yaml', import.meta.url), 'utf8'));
const TOKEN = 'Bearer scenario-token';
const BASE = '/v2';
const RUN = 'r-20261030-load';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startStoreTarget() {
  const models = STORE.spec.models;
  const endpoint = (method, path) => STORE.spec.endpoints.find((e) => e.method === method && e.path === path);
  const schemaOf = (ep, status) => ep.responses.find((r) => String(r.status) === String(status)).schema;
  const orders = new Map();
  const state = { failPayments: false };
  let n = 0;
  let seq = 0;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (status, body) => {
        // The proxy tags every response with x-air-decision; this Target stands in for the proxied service.
        const decision = n++ % 4 === 0 ? 'simulate' : 'bypass';
        setTimeout(() => { res.writeHead(status, { 'content-type': 'application/json', 'x-air-decision': decision }); res.end(JSON.stringify(body)); }, 2 + (n % 5));
      };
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
        if (state.failPayments) return send(500, { code: 'internal', message: 'payment backend down' });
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
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, state, port: server.address().port })));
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

    const hub = createHub();
    const frames = [];
    hub.on((runId, type, data) => { if (runId === RUN) frames.push({ type, data }); });
    const ctx = {
      store,
      hub,
      log: { info() {}, warn() {}, error() {}, debug() {} },
      config: { loadMaxConcurrency: 50, loadMaxDurationMs: 1800000 },
    };
    // The driver posts progress to the ingest API; here the post lands in the scenarios service directly.
    const ingestPost = async (path, body) => {
      if (path === '/load/progress') ctx.scenarios.recordProgress(RUN, body);
    };
    const handlers = createControlHandlers({ cfg: {}, ips: {}, state: {}, planClient: null, ingest: { post: ingestPost }, metrics: null, shutdown() {} });
    ctx.ingest = { control: { send: async (runId, serviceId, cmd) => handlers[cmd.type]({ ...cmd, requestId: 'rq-1' }) } };
    scenarios = createScenarios(ctx);
    ctx.scenarios = scenarios;
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { id: 'u1', email: 'owner@example.com', role: 'member' }; next(); });
    app.use('/api/sim/runs', createScenariosRouter(ctx));
    app.use(errorMiddleware);
    appServer = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const base = `http://127.0.0.1:${appServer.address().port}`;
    const call = async (method, path, body) => {
      const res = await fetch(`${base}${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    };
    const P = `/api/sim/runs/${RUN}/scenarios`;
    const responses = {};
    const progress = {};
    const finished = {};

    const waitFor = async (fn, what) => {
      for (let i = 0; i < 1500; i += 1) {
        const v = await fn();
        if (v) return v;
        await sleep(20);
      }
      throw new Error(`timed out waiting for ${what}`);
    };
    /** Starts a load test, records the first running snapshot with progress, then the final report. */
    const loadRun = async (label, load, { stopAfterProgress = false } = {}) => {
      const posted = await call('POST', P, { scenario: SCENARIO, load });
      if (posted.status !== 202) throw new Error(JSON.stringify(posted));
      const id = posted.body.reportId;
      responses[`POST ${P}#${label}`] = posted;
      const running = await waitFor(async () => {
        const r = await call('GET', `${P}/${id}`);
        return r.body.progress && !r.body.finishedAt ? r : null;
      }, `progress of ${label}`);
      responses[`GET ${P}/${id}#running`] = running;
      if (stopAfterProgress) {
        await sleep(1200);
        const stopped = await call('POST', `${P}/${id}/stop`);
        responses[`POST ${P}/${id}/stop`] = stopped;
        log(stopped.status, 'stop', id);
      }
      const done = await waitFor(async () => {
        const r = await call('GET', `${P}/${id}`);
        return r.body.finishedAt ? r : null;
      }, `end of ${label}`);
      responses[`GET ${P}/${id}`] = done;
      progress[id] = frames.filter((f) => f.type === 'load.progress' && f.data.reportId === id).map((f) => f.data);
      finished[id] = frames.find((f) => f.type === 'scenario.finished' && f.data.reportId === id)?.data;
      log(label, id, done.body.status, JSON.stringify(done.body.load && { it: done.body.load.iterations, req: done.body.load.requests, err: done.body.load.errors }));
      return id;
    };

    const okId = await loadRun('passed', { concurrency: 2, duration: '3500ms' });
    const stoppedId = await loadRun('stopped', { concurrency: 3, duration: '60s' }, { stopAfterProgress: true });
    target.state.failPayments = true;
    const failedId = await loadRun('failed', { concurrency: 2, duration: '2500ms' });
    target.state.failPayments = false;
    // A conflicting second load test while one runs: 409 load-running carries the running reportId.
    const first = await call('POST', P, { scenario: SCENARIO, load: { concurrency: 1, duration: '3s' } });
    const second = await call('POST', P, { scenario: SCENARIO, load: { concurrency: 1, duration: '3s' } });
    responses[`POST ${P}#conflict`] = second;
    await sleep(100);
    const stopNormal = await call('POST', `${P}/${first.body.reportId}/stop`);
    await waitFor(async () => (await call('GET', `${P}/${first.body.reportId}`)).body.finishedAt, 'end of the conflict run');

    const out = {
      _recorded: { at: new Date().toISOString(), runId: RUN, scenario: SCENARIO.name, passed: okId, stopped: stoppedId, failed: failedId, stopOfRunning: stopNormal.status },
      responses,
      progress,
      finished,
    };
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
