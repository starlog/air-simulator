// Contract test for docs/m4-contracts.md §S2 (load mode of scenarios) with the driver ack shaped as §X4.
// Real store (MongoDB), real compiled plan, real scenarios router, real ingest app with real proxy tokens, real hub.
// The driver is a fake control channel that records the commands it receives and acks a load result exactly as
// the driver's runLoad does: { load: { iterations, requests, errors, durationMs, steps: [{ step, operation, count,
// errors, p50, p95, p99 }], decisions: { bypass, simulate, ... } }, results: [] }.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import express from 'express';
import YAML from 'yaml';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { compilePlan } from '../server/compiler/index.js';
import { createIngest } from '../server/ingest/index.js';
import { createIngestApp } from '../server/app.js';
import { createHub } from '../server/stream/hub.js';
import { errorMiddleware } from '../server/errors.js';
import {
  createScenarios,
  buildScenarioJob,
  validateLoad,
  loadReportFields,
  GRACE_MS,
  LOAD_PROGRESS_MS,
  LOAD_MAX_CONCURRENCY,
  LOAD_MAX_DURATION_MS,
} from '../server/scenarios/index.js';
import { createScenariosRouter } from '../server/routes/scenarios.js';
import { parseLoadProgress } from '../server/routes/ingest-load.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${crypto.randomBytes(5).toString('hex')}`;
const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const STORE = readJson('./fixtures/designer/online-store-api@2.0.0.json');
const SCENARIO = YAML.parse(readFileSync(new URL('../../../examples/golden-store/scenarios/order-payment.yaml', import.meta.url), 'utf8'));
const OWNER = { id: 'u-owner', email: 'owner@example.com', name: 'Owner', role: 'member' };
const OTHER = { id: 'u-other', email: 'other@example.com', name: 'Other', role: 'member' };
const TARGET_PORT = 18080;
// Server limits for this test (SIM_LOAD_MAX_CONCURRENCY=8, SIM_LOAD_MAX_DURATION=5m).
const MAX_CONCURRENCY = 8;
const MAX_DURATION_MS = 5 * 60000;

let client;
let db;
let store;
let hub;
let ctx;
let adminServer;
let ingestServer;
let adminBase;
let ingestBase;
let currentUser = OWNER;
const frames = [];
const audits = [];
const tokens = {};

// ── Fake driver control channel ──────────────────────────────────────────────

const sent = [];
/** reportId -> { resolve, reject, job } for load jobs whose ack is still outstanding. */
const loadAcks = new Map();
let controlMode = 'ok'; // 'ok' | 'disconnected' | 'timeout'

/** Driver ack of a load job, shaped exactly as §X4. */
function loadAck(job, { errors = 0, iterations = 10 } = {}) {
  const requests = iterations * job.steps.length;
  return {
    load: {
      iterations,
      requests,
      errors,
      durationMs: job.load.durationMs,
      steps: job.steps.map((s) => ({
        step: s.index,
        operation: s.call,
        count: iterations,
        errors: s.index === 0 ? errors : 0,
        p50: 3.2,
        p95: 7.5,
        p99: 12.1,
      })),
      decisions: { bypass: requests - errors, simulate: 0, reject: errors },
    },
    results: [],
  };
}

const control = {
  connected: () => controlMode !== 'disconnected',
  send(runId, serviceId, cmd, opts = {}) {
    sent.push({ runId, serviceId, cmd: structuredClone(cmd), opts: { ...opts } });
    if (controlMode === 'disconnected') {
      return Promise.reject(new Error(`control channel not connected: ${runId}/${serviceId}`));
    }
    if (cmd.type === 'scenario.run' && cmd.job.load) {
      if (controlMode === 'timeout') return Promise.reject(new Error('control command timed out: scenario.run'));
      return new Promise((resolve, reject) => loadAcks.set(cmd.reportId, { resolve, reject, job: cmd.job }));
    }
    if (cmd.type === 'scenario.run') {
      return Promise.resolve({
        results: cmd.job.steps.map((s) => ({ step: s.index, status: 'passed', httpStatus: 200, eventIds: [], violations: [] })),
      });
    }
    if (cmd.type === 'scenario.stop') {
      const pending = loadAcks.get(cmd.reportId);
      if (!pending) return Promise.reject(new Error(`scenario-not-running: ${cmd.reportId}`));
      loadAcks.delete(cmd.reportId);
      // The driver stops its workers and acks the scenario.run command with the partial totals.
      setImmediate(() => pending.resolve(loadAck(pending.job, { iterations: 3 })));
      return Promise.resolve({ ok: true });
    }
    return Promise.reject(new Error(`unexpected command ${cmd.type}`));
  },
};

/** Acks the outstanding load job of a report. */
function ackLoad(reportId, opts) {
  const pending = loadAcks.get(reportId);
  assert.ok(pending, `load job ${reportId} is outstanding`);
  loadAcks.delete(reportId);
  const ack = loadAck(pending.job, opts);
  pending.resolve(ack);
  return ack;
}

// ── Setup ────────────────────────────────────────────────────────────────────

async function seedRun(runId, { status = 'running' } = {}) {
  await store.runs.create({ _id: runId, status, owner: { kind: 'user', id: OWNER.id, email: OWNER.email }, config: { conformance: { timeout: 2000 } } });
  await store.services.upsert(runId, 'store-api', { role: 'target', docker: { simIp: '10.231.0.5' }, image: { ref: 'aircode/store-api:3.6.0', id: 'sha256:s' } });
  await store.services.upsert(runId, 'driver', { role: 'driver', virtual: true });
  const plan = await compilePlan({
    runId,
    serviceId: 'store-api',
    revision: 1,
    simulation: { overrides: [], stubs: [] },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    topology: { ingress: [{ port: TARGET_PORT, mode: 'protocol', protocols: [STORE.protocolId] }], egress: [], peers: {}, ctlGateway: null },
    serves: [{ protocolId: STORE.protocolId, name: STORE.name, type: STORE.type, port: TARGET_PORT, supported: STORE, target: STORE, targetSpecified: false }],
  });
  await store.plans.save(plan);
  await store.plans.save({ mode: 'driver', runId, serviceId: 'driver', revision: 1, ingress: [], egress: [] });
  tokens[runId] = {
    driver: await ctx.ingest.issueToken(runId, 'driver'),
    'store-api': await ctx.ingest.issueToken(runId, 'store-api'),
  };
  return plan;
}

const listen = (app) =>
  new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  store = createStore(db);
  await store.ensureIndexes();
  hub = createHub();
  hub.on((runId, type, data) => frames.push({ runId, type, data: structuredClone(data) }));
  ctx = {
    store,
    hub,
    config: { ingestHost: '127.0.0.1', subnetPool: '10.231.0.0/16', loadMaxConcurrency: MAX_CONCURRENCY, loadMaxDurationMs: MAX_DURATION_MS },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    auth: { audit: async (req, action, target, details) => audits.push({ action, target, details }) },
  };
  ctx.ingest = createIngest(ctx);
  ctx.ingest.control = control;
  ctx.scenarios = createScenarios(ctx);
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { ...currentUser };
    next();
  });
  app.use('/api/sim/runs', createScenariosRouter(ctx));
  app.use(errorMiddleware);
  adminServer = await listen(app);
  adminBase = `http://127.0.0.1:${adminServer.address().port}`;
  ingestServer = await listen(createIngestApp(ctx));
  ingestBase = `http://127.0.0.1:${ingestServer.address().port}`;
});

after(async () => {
  await ctx?.scenarios?.stop();
  hub?.close();
  for (const s of [adminServer, ingestServer].filter(Boolean)) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
  if (client) {
    await client.db(dbName).dropDatabase();
    await client.close();
  }
});

async function api(method, path, body) {
  const res = await fetch(`${adminBase}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function progress(body, token) {
  const res = await fetch(`${ingestBase}/ingest/v1/load/progress`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

async function waitReport(runId, reportId) {
  for (let i = 0; i < 300; i += 1) {
    const r = await api('GET', `/api/sim/runs/${runId}/scenarios/${reportId}`);
    if (r.status === 200 && r.body.finishedAt) return r.body;
    await new Promise((x) => setTimeout(x, 10));
  }
  throw new Error('scenario report did not finish');
}

const lastSent = (reportId, type) => sent.filter((c) => c.cmd.reportId === reportId && c.cmd.type === type).at(-1);

// ── Tests ────────────────────────────────────────────────────────────────────

test('validateLoad: defaults are SIM_LOAD_MAX_CONCURRENCY 50 and SIM_LOAD_MAX_DURATION 30m', () => {
  assert.equal(LOAD_MAX_CONCURRENCY, 50);
  assert.equal(LOAD_MAX_DURATION_MS, 30 * 60000);
  assert.deepEqual(validateLoad({ concurrency: 50, duration: '30m' }), { concurrency: 50, durationMs: 1800000, progressMs: LOAD_PROGRESS_MS });
  assert.deepEqual(validateLoad({ concurrency: 1, duration: '60s' }), { concurrency: 1, durationMs: 60000, progressMs: 1000 });
  assert.equal(validateLoad({ concurrency: 2, duration: '500ms' }).durationMs, 500);
  assert.equal(validateLoad({ concurrency: 2, duration: 1500 }).durationMs, 1500);
  for (const bad of [
    { concurrency: 51, duration: '1s' },
    { concurrency: 0, duration: '1s' },
    { concurrency: 1.5, duration: '1s' },
    { concurrency: '4', duration: '1s' },
    { duration: '1s' },
    { concurrency: 1 },
    { concurrency: 1, duration: 'soon' },
    { concurrency: 1, duration: '31m' },
    { concurrency: 1, duration: '0s' },
    null,
    [],
  ]) {
    assert.throws(() => validateLoad(bad), (err) => err.status === 400 && err.code === 'load-invalid', JSON.stringify(bad));
  }
  // Server limits come from ctx.config.
  assert.throws(() => validateLoad({ concurrency: 9, duration: '1s' }, { maxConcurrency: 8 }), { code: 'load-invalid' });
  assert.throws(() => validateLoad({ concurrency: 1, duration: '6m' }, { maxDurationMs: 300000 }), { code: 'load-invalid' });
});

test('POST /scenarios with an invalid load answers 400 load-invalid and sends nothing', async () => {
  await seedRun('r-val');
  const count = sent.length;
  for (const load of [
    { concurrency: 0, duration: '10s' },
    { concurrency: MAX_CONCURRENCY + 1, duration: '10s' },
    { concurrency: 2.5, duration: '10s' },
    { concurrency: 2 },
    { concurrency: 2, duration: 'ten seconds' },
    { concurrency: 2, duration: '6m' },
    'fast',
  ]) {
    const r = await api('POST', '/api/sim/runs/r-val/scenarios', { scenario: SCENARIO, load });
    assert.equal(r.status, 400, JSON.stringify(load));
    assert.equal(r.body.code, 'load-invalid', JSON.stringify(r.body));
  }
  // The limits are the server's (ctx.config), not the defaults.
  const atMax = await api('POST', '/api/sim/runs/r-val/scenarios', { scenario: SCENARIO, load: { concurrency: MAX_CONCURRENCY, duration: '5m' } });
  assert.equal(atMax.status, 202, JSON.stringify(atMax.body));
  assert.equal(sent.length, count + 1);
  ackLoad(atMax.body.reportId);
  await waitReport('r-val', atMax.body.reportId);
});

test('load job, report fields and hub frame from the driver ack; one load test per run', async () => {
  const plan = await seedRun('r-load');
  frames.length = 0;
  const posted = await api('POST', '/api/sim/runs/r-load/scenarios', { scenario: SCENARIO, load: { concurrency: 4, duration: '2s' } });
  assert.equal(posted.status, 202, JSON.stringify(posted.body));
  const { reportId } = posted.body;
  assert.match(reportId, /^sc-/);

  // The job sent to the driver: scenario.run with job.load; ack timeout = duration + grace.
  const cmd = lastSent(reportId, 'scenario.run');
  assert.equal(cmd.serviceId, 'driver');
  assert.equal(cmd.runId, 'r-load');
  assert.deepEqual(cmd.cmd.job.load, { concurrency: 4, durationMs: 2000, progressMs: 1000 });
  assert.equal(cmd.opts.timeoutMs, 2000 + GRACE_MS);
  assert.deepEqual(cmd.cmd.job.steps.map((s) => s.call), ['POST /orders', 'POST /orders/{orderId}/payments', 'GET /orders/{orderId}']);
  // The exported job builder produces exactly the job the driver receives (proxy contract tests use it).
  const run = await store.runs.get('r-load');
  const built = buildScenarioJob({
    runId: 'r-load',
    scenario: SCENARIO,
    run,
    services: { 'store-api': { plan, svc: await store.services.get('r-load', 'store-api') } },
    load: { concurrency: 4, duration: '2s' },
  });
  assert.deepEqual(built.job, cmd.cmd.job);
  assert.deepEqual(built.load, { concurrency: 4, durationMs: 2000, progressMs: 1000 });
  // Without load the builder yields the M3 job (no load key).
  assert.equal('load' in buildScenarioJob({ runId: 'r-load', scenario: SCENARIO, run, services: { 'store-api': { plan, svc: await store.services.get('r-load', 'store-api') } } }).job, false);

  // Running report.
  let stored = await db.collection('reports').findOne({ _id: reportId });
  assert.equal(stored.kind, 'scenario');
  assert.equal(stored.mode, 'load');
  assert.equal(stored.status, 'running');
  assert.equal(stored.stopped, false);
  assert.equal(stored.load, null);
  assert.deepEqual(stored.loadSettings, { concurrency: 4, durationMs: 2000 });
  assert.equal(stored.actor, OWNER.email);
  const audit = audits.find((a) => a.action === 'scenario.run' && a.details.reportId === reportId);
  assert.deepEqual(audit.details.load, { concurrency: 4, duration: '2s' });

  // One load test per run at a time; normal scenarios and other runs are unaffected.
  const second = await api('POST', '/api/sim/runs/r-load/scenarios', { scenario: SCENARIO, load: { concurrency: 1, duration: '1s' } });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'load-running');
  assert.equal(second.body.reportId, reportId);
  assert.equal(ctx.scenarios.activeLoad('r-load'), reportId);
  const normal = await api('POST', '/api/sim/runs/r-load/scenarios', { scenario: SCENARIO });
  assert.equal(normal.status, 202);
  const normalReport = await waitReport('r-load', normal.body.reportId);
  assert.equal(normalReport.status, 'passed');
  assert.equal('mode' in normalReport, false, 'normal scenario reports keep the M3 shape');
  assert.equal('load' in lastSent(normal.body.reportId, 'scenario.run').cmd.job, false);

  // Driver ack → report.
  const ack = ackLoad(reportId);
  const report = await waitReport('r-load', reportId);
  assert.equal(report.mode, 'load');
  assert.equal(report.status, 'passed');
  assert.equal(report.stopped, false);
  assert.deepEqual(report.load, ack.load);
  assert.deepEqual(report.results, []);
  stored = await db.collection('reports').findOne({ _id: reportId });
  assert.ok(stored.finishedAt instanceof Date);
  assert.deepEqual(stored.load, ack.load);
  const fin = frames.find((f) => f.type === 'scenario.finished' && f.data.reportId === reportId);
  assert.equal(fin.runId, 'r-load');
  assert.equal(fin.data.status, 'passed');
  assert.equal(fin.data.mode, 'load');
  assert.equal(fin.data.scenario, 'order-payment');
  assert.deepEqual(fin.data.load, ack.load);
  assert.equal(fin.data.stopped, false);

  // The run is free for the next load test; errors > 0 → failed.
  assert.equal(ctx.scenarios.activeLoad('r-load'), null);
  const third = await api('POST', '/api/sim/runs/r-load/scenarios', { scenario: SCENARIO, load: { concurrency: 2, duration: 1000 } });
  assert.equal(third.status, 202, JSON.stringify(third.body));
  const failedAck = ackLoad(third.body.reportId, { errors: 2 });
  const failed = await waitReport('r-load', third.body.reportId);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.load.errors, 2);
  assert.deepEqual(failed.load, failedAck.load);
});

test('a driver timeout or error fails the load report and frees the run', async () => {
  await seedRun('r-timeout');
  controlMode = 'timeout';
  let posted;
  try {
    posted = await api('POST', '/api/sim/runs/r-timeout/scenarios', { scenario: SCENARIO, load: { concurrency: 1, duration: '1s' } });
  } finally {
    controlMode = 'ok';
  }
  assert.equal(posted.status, 202);
  const report = await waitReport('r-timeout', posted.body.reportId);
  assert.equal(report.status, 'failed');
  assert.equal(report.load, null);
  assert.equal(report.reason, 'timeout');
  assert.equal(ctx.scenarios.activeLoad('r-timeout'), null);
  // Rejected load posts (404 run, 409 inactive run) never hold the per-run lock.
  await seedRun('r-stopped', { status: 'stopped' });
  let r = await api('POST', '/api/sim/runs/r-stopped/scenarios', { scenario: SCENARIO, load: { concurrency: 1, duration: '1s' } });
  assert.equal(r.status, 409);
  r = await api('POST', '/api/sim/runs/r-timeout/scenarios', { scenario: { name: 'x', steps: [{ call: 'DELETE /nope', service: 'store-api' }] }, load: { concurrency: 1, duration: '1s' } });
  assert.equal(r.status, 404);
  assert.equal(ctx.scenarios.activeLoad('r-timeout'), null);
});

test('loadReportFields maps the §X4 ack', () => {
  const job = { steps: [{ index: 0, call: 'GET /a' }], load: { durationMs: 1000 } };
  const ok = loadAck(job);
  assert.deepEqual(loadReportFields(ok), { status: 'passed', load: ok.load, stopped: false });
  assert.equal(loadReportFields(loadAck(job, { errors: 1 })).status, 'failed');
  assert.deepEqual(loadReportFields(ok, { stopped: true }), { status: 'passed', load: ok.load, stopped: true });
  assert.deepEqual(loadReportFields(undefined, { failure: 'driver-error' }), { status: 'failed', load: null, stopped: false, reason: 'driver-error' });
});

test('POST /scenarios/:reportId/stop sends scenario.stop and the report is marked stopped', async () => {
  await seedRun('r-stop');
  const posted = await api('POST', '/api/sim/runs/r-stop/scenarios', { scenario: SCENARIO, load: { concurrency: 3, duration: '5m' } });
  assert.equal(posted.status, 202);
  const { reportId } = posted.body;

  // Only owner/admin may stop.
  currentUser = OTHER;
  try {
    const r = await api('POST', `/api/sim/runs/r-stop/scenarios/${reportId}/stop`);
    assert.equal(r.status, 403);
  } finally {
    currentUser = OWNER;
  }
  assert.equal(lastSent(reportId, 'scenario.stop'), undefined);

  // Driver not connected → 404 proxy-not-connected; the report stays running and not stopped.
  controlMode = 'disconnected';
  try {
    const r = await api('POST', `/api/sim/runs/r-stop/scenarios/${reportId}/stop`);
    assert.equal(r.status, 404);
    assert.equal(r.body.code, 'proxy-not-connected');
  } finally {
    controlMode = 'ok';
  }

  const stopped = await api('POST', `/api/sim/runs/r-stop/scenarios/${reportId}/stop`);
  assert.equal(stopped.status, 202, JSON.stringify(stopped.body));
  assert.equal(stopped.body.reportId, reportId);
  const cmd = lastSent(reportId, 'scenario.stop');
  assert.equal(cmd.serviceId, 'driver');
  assert.deepEqual(cmd.cmd, { type: 'scenario.stop', reportId });
  assert.ok(audits.some((a) => a.action === 'scenario.stop' && a.details.reportId === reportId));

  const report = await waitReport('r-stop', reportId);
  assert.equal(report.stopped, true);
  assert.equal(report.status, 'passed');
  assert.equal(report.load.iterations, 3);
  const fin = frames.find((f) => f.type === 'scenario.finished' && f.data.reportId === reportId);
  assert.equal(fin.data.stopped, true);

  // A finished load test, a normal scenario and unknown reports cannot be stopped.
  let r = await api('POST', `/api/sim/runs/r-stop/scenarios/${reportId}/stop`);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'scenario-not-running');
  const normal = await api('POST', '/api/sim/runs/r-stop/scenarios', { scenario: SCENARIO });
  await waitReport('r-stop', normal.body.reportId);
  r = await api('POST', `/api/sim/runs/r-stop/scenarios/${normal.body.reportId}/stop`);
  assert.equal(r.status, 409);
  assert.equal(r.body.code, 'not-load');
  r = await api('POST', '/api/sim/runs/r-stop/scenarios/sc-nope/stop');
  assert.equal(r.status, 404);
  r = await api('POST', `/api/sim/runs/missing/scenarios/${reportId}/stop`);
  assert.equal(r.status, 404);
  assert.equal(r.body.code, 'run-not-found');
  // A report of another run is not found under this run.
  await seedRun('r-stop-2');
  r = await api('POST', `/api/sim/runs/r-stop-2/scenarios/${reportId}/stop`);
  assert.equal(r.status, 404);
});

test('ingest load progress: driver token only, published as hub load.progress', async () => {
  await seedRun('r-progress');
  await seedRun('r-progress-other');
  const posted = await api('POST', '/api/sim/runs/r-progress/scenarios', { scenario: SCENARIO, load: { concurrency: 2, duration: '1m' } });
  assert.equal(posted.status, 202);
  const { reportId } = posted.body;
  const body = { reportId, elapsedMs: 1000, iterations: 5, requests: 15, errors: 1, rps: 15 };
  frames.length = 0;

  // No token → 401; a non-driver proxy token → 403; nothing is published.
  let r = await progress(body);
  assert.equal(r.status, 401);
  r = await progress(body, 'not-a-token');
  assert.equal(r.status, 401);
  r = await progress(body, tokens['r-progress']['store-api']);
  assert.equal(r.status, 403);
  assert.equal(r.body.code, 'forbidden');
  // The driver of another run does not own this report.
  r = await progress(body, tokens['r-progress-other'].driver);
  assert.equal(r.status, 404);
  // Malformed progress → 400.
  r = await progress({ ...body, requests: -1 }, tokens['r-progress'].driver);
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'invalid-progress');
  r = await progress({ elapsedMs: 1 }, tokens['r-progress'].driver);
  assert.equal(r.status, 400);
  assert.equal(frames.filter((f) => f.type === 'load.progress').length, 0);

  // The driver's token → hub frame on the run.
  r = await progress({ ...body, extra: 'ignored' }, tokens['r-progress'].driver);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body, { ok: true });
  const hubFrames = frames.filter((f) => f.type === 'load.progress');
  assert.deepEqual(hubFrames, [{ runId: 'r-progress', type: 'load.progress', data: body }]);
  // The running report exposes the latest progress.
  const live = await api('GET', `/api/sim/runs/r-progress/scenarios/${reportId}`);
  assert.deepEqual(live.body.progress, body);

  // After the load test finished, late progress is not published.
  ackLoad(reportId);
  await waitReport('r-progress', reportId);
  frames.length = 0;
  r = await progress(body, tokens['r-progress'].driver);
  assert.equal(r.status, 404);
  assert.equal(r.body.code, 'report-not-found');
  assert.equal(frames.filter((f) => f.type === 'load.progress').length, 0);
});

test('parseLoadProgress keeps exactly the hub frame fields', () => {
  assert.deepEqual(parseLoadProgress({ reportId: 'sc-1', elapsedMs: 0, iterations: 0, requests: 0, errors: 0, rps: 0.5, x: 1 }), {
    reportId: 'sc-1', elapsedMs: 0, iterations: 0, requests: 0, errors: 0, rps: 0.5,
  });
  assert.throws(() => parseLoadProgress([]), { code: 'invalid-progress' });
  assert.throws(() => parseLoadProgress({ reportId: 'sc-1', elapsedMs: 'x', iterations: 0, requests: 0, errors: 0, rps: 0 }), { code: 'invalid-progress' });
});
