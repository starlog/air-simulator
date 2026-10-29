// Version readiness accumulation and API (docs/m3-contracts.md §S8, AC-P1-1, AC-P1-11) on the test Mongo, with
// plans compiled by the real Plan Compiler from the Designer fixture snapshots (test/fixtures/designer).
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createCatalog } from '../server/catalog/index.js';
import { createHub } from '../server/stream/hub.js';
import { compilePlan } from '../server/compiler/index.js';
import { createReadiness, compareRelease, cellState } from '../server/readiness/index.js';
import { createReadinessRouter } from '../server/routes/readiness.js';
import { errorMiddleware } from '../server/errors.js';
import { loadDesignerFixtures, seedDesignerDb } from './helpers/designer-fixtures.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const designerDbName = `airsim_test_${randomBytes(6).toString('hex')}`;

const STORE = 'Online Store API';
const FIXTURES = loadDesignerFixtures();
const snap = (name, version) => {
  const f = FIXTURES.find((x) => x.name === name && x.version === version);
  assert.ok(f, `fixture ${name}@${version}`);
  return { protocolId: f.protocolId, name: f.name, type: f.type, version: f.version, spec: f.spec, versionDocId: `vd-${f.version}`, specHash: `h-${f.version}` };
};
const S1 = snap(STORE, '1.1.0');
const T2 = snap(STORE, '2.0.0');
const STORE_ID = T2.protocolId;

const PAYMENTS = ['POST /orders/{orderId}/payments', 'GET /orders/{orderId}/payments'];
const REVIEWS = ['GET /products/{productId}/reviews', 'POST /products/{productId}/reviews'];
const CATEGORIES = 'GET /categories';
const ARCHIVE = 'POST /products/{productId}/archive';
const REMOVED = 'DELETE /products/{productId}';

let client;
let db;
let ctx;
let readiness;
let server;
let base;

/** Compiles a plan with the real compiler (S = supported snapshot or null for virtual, T = 2.0.0). */
async function plan(runId, serviceId, { S = S1, declared, scope, simulation = {} } = {}) {
  return compilePlan({
    runId,
    serviceId,
    revision: 1,
    simulation: { overrides: [], stubs: [], ...simulation },
    topology: { ingress: [{ port: 8080, mode: 'protocol', protocols: [STORE_ID] }], egress: [], peers: {}, ctlGateway: null },
    serves: [{
      protocolId: STORE_ID, name: STORE, type: T2.type, port: 8080, supported: S, target: T2,
      ...(declared && { declared }), ...(scope && { scope }),
    }],
  });
}

/** Seeds a run with its service documents and compiled plans (status running). */
async function seedRun(runId, { baseline, services }) {
  await ctx.store.runs.create({ _id: runId, status: 'running', ...(baseline && { baseline: { name: baseline, revision: 1 } }), config: { services: services.map((s) => ({ id: s.id })) } });
  for (const s of services) {
    await ctx.store.services.upsert(runId, s.id, {
      role: 'service',
      virtual: !!s.virtual,
      image: s.virtual ? null : { ref: `aircode/store-api:${s.release}`, id: s.imageId ?? `sha256:${s.release}` },
      metadata: s.virtual ? null : { serverName: 'store-api', releaseVersion: s.release },
    });
    await ctx.store.plans.save(s.plan);
  }
  await ctx.store.services.upsert(runId, 'driver', { role: 'driver', virtual: true });
  await ctx.store.plans.save({ mode: 'driver', runId, serviceId: 'driver', revision: 1, ingress: [], egress: [] });
}

/** Stores a finished conformance report the way server/conformance does and publishes conformance.finished. */
async function finishReport(runId, serviceId, results, { imageId } = {}) {
  const svc = await ctx.store.services.get(runId, serviceId);
  const reportId = `cf-${randomBytes(4).toString('hex')}`;
  const summary = { passed: 0, failed: 0, inconclusive: 0, skipped: 0 };
  for (const r of results) summary[r.status] += 1;
  await ctx.store.reports.save({
    _id: reportId, runId, serviceId, kind: 'conformance',
    target: { serverName: 'store-api', releaseVersion: svc.metadata?.releaseVersion, image: { ref: svc.image?.ref, id: imageId ?? svc.image?.id } },
    planRevision: 1, protocols: [STORE_ID], startedAt: new Date(), finishedAt: new Date(),
    summary, results: results.map((r) => ({ protocolId: STORE_ID, eventIds: [], violations: [], ...r })),
  });
  ctx.hub.publish(runId, 'conformance.finished', { reportId, summary });
  await readiness.idle();
  return reportId;
}

/** Stops a run like the controller (status transition + run.status frame). */
async function stopRun(runId, status = 'stopped') {
  await ctx.store.runs.setStatus(runId, status, null);
  ctx.hub.publish(runId, 'run.status', { runId, status, reason: null, cleanup: null, error: null });
  await readiness.idle();
}

async function get(path) {
  const res = await fetch(`${base}${path}`);
  return { status: res.status, body: await res.json() };
}

const cellOf = (m, op, serviceId) => m.cells.find((c) => c.operation === op && (serviceId === undefined || c.serviceId === serviceId));

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  const designerDb = client.db(designerDbName);
  await seedDesignerDb(designerDb);
  ctx = { db, store: createStore(db), catalog: createCatalog(designerDb), hub: createHub(), log: { warn() {}, info() {} } };
  await ctx.store.ensureIndexes();
  readiness = createReadiness(ctx);
  ctx.readiness = readiness;

  const app = express();
  app.use('/api/sim/readiness', createReadinessRouter(ctx));
  app.use(errorMiddleware);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  readiness?.detach();
  await new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
  if (client) {
    await client.db(dbName).dropDatabase();
    await client.db(designerDbName).dropDatabase();
    await client.close();
  }
});

test('compareRelease: semver precedence with pre-releases; missing versions sort lowest', () => {
  assert.equal(compareRelease('3.6.0-dev.2', '3.4.1'), 1);
  assert.equal(compareRelease('3.6.0-dev.2', '3.6.0'), -1);
  assert.equal(compareRelease('3.6.0-dev.10', '3.6.0-dev.2'), 1);
  assert.equal(compareRelease('v3.4.1', '3.4.1'), 0);
  assert.equal(compareRelease(null, '0.0.1'), -1);
  assert.equal(compareRelease('1.0.0', undefined), 1);
  assert.equal(compareRelease(null, 'garbage'), 0);
});

test('cellState follows FR-8.21', () => {
  const bypass = (decidedBy, extra = {}) => ({ decision: 'bypass', decidedBy, classification: 'unchanged', causes: [], ...extra });
  assert.equal(cellState(bypass('classification')), 'unverified');
  assert.equal(cellState(bypass('declared'), { result: { status: 'passed' } }), 'verified');
  assert.equal(cellState(bypass('classification'), { result: { status: 'passed' }, violations: 1 }), 'failed');
  assert.equal(cellState(bypass('classification'), { result: { status: 'passed', violations: [{ path: '$.x' }] } }), 'failed');
  assert.equal(cellState(bypass('classification'), { result: { status: 'failed' } }), 'failed');
  assert.equal(cellState(bypass('classification'), { result: { status: 'inconclusive' } }), 'unverified');
  assert.equal(cellState(bypass('override'), { result: { status: 'passed' } }), 'overridden');
  assert.equal(cellState(bypass('policy', { classification: 'changed' })), 'overridden');
  // impact mode: unchanged only because no functional cause has server impact.
  assert.equal(cellState(bypass('classification', { causes: [{ cosmetic: false, serverImpact: false }] }), { result: { status: 'passed' } }), 'overridden');
  assert.equal(cellState(bypass('classification', { classification: 'cosmetic', causes: [{ cosmetic: true }] }), { result: { status: 'passed' } }), 'verified');
  assert.equal(cellState({ decision: 'adapt', decidedBy: 'policy' }), 'overridden');
  assert.equal(cellState({ decision: 'simulate', decidedBy: 'declared', declared: { kind: 'pending' } }), 'declared-pending');
  assert.equal(cellState({ decision: 'simulate', decidedBy: 'classification' }), 'simulated');
  assert.equal(cellState({ decision: 'reject', decidedBy: 'classification' }), 'simulated');
});

describe('AC-P1-1: store-api 3.4.1 and 3.6.0-dev.2 runs in baseline "store"', () => {
  let reportId;

  test('3.4.1 run stop records the module: bypassed reviews/categories unverified, payments simulated', async () => {
    await seedRun('r-341', { baseline: 'store', services: [{ id: 'store-api', release: '3.4.1', plan: await plan('r-341', 'store-api') }] });
    await stopRun('r-341');
    const m = await readiness.query({ baseline: 'store', protocol: STORE, version: '2.0.0' });
    assert.deepEqual(m.protocol, { id: STORE_ID, name: STORE, version: '2.0.0' });
    assert.equal(m.baseline, 'store');
    assert.equal(m.operations.length, 17);
    assert.ok(!m.operations.includes(REMOVED), 'operations removed in T are not in the matrix');
    assert.deepEqual(m.modules, ['store-api']);
    for (const op of PAYMENTS) assert.equal(cellOf(m, op).state, 'simulated', op);
    for (const op of [...REVIEWS, CATEGORIES]) assert.equal(cellOf(m, op).state, 'unverified', op);
    const c = cellOf(m, CATEGORIES);
    assert.equal(c.releaseVersion, '3.4.1');
    assert.equal(c.serverName, 'store-api');
    assert.equal(c.imageId, 'sha256:3.4.1');
    assert.equal(c.evidence.runId, 'r-341');
    assert.ok(!('reportId' in c.evidence));
    assert.deepEqual(m.progress, { verified: 0, total: 17 });
  });

  test('3.6.0-dev.2 conformance + stop: payments verified, reviews/categories unverified, archive simulated', async () => {
    const p = await plan('r-dev2', 'store-api', {
      declared: { kind: 'extra', selectors: ['POST /orders/*/payments', 'GET /orders/*/payments'], featuresVersion: '2.0.0', source: 'labels' },
    });
    for (const op of PAYMENTS) {
      const o = p.protocols[0].operations.find((x) => x.key === op);
      assert.equal(o.decision, 'bypass');
      assert.equal(o.decidedBy, 'declared');
    }
    await seedRun('r-dev2', { baseline: 'store', services: [{ id: 'store-api', release: '3.6.0-dev.2', plan: p }] });
    // Conformance selected to the payments only (reviews/categories not run).
    reportId = await finishReport('r-dev2', 'store-api', PAYMENTS.map((operation) => ({ operation, status: 'passed' })));

    let m = await readiness.query({ baseline: 'store', protocol: STORE_ID, version: '2.0.0' });
    for (const op of PAYMENTS) {
      const c = cellOf(m, op);
      assert.equal(c.state, 'verified', op);
      assert.equal(c.releaseVersion, '3.6.0-dev.2');
      assert.equal(c.imageId, 'sha256:3.6.0-dev.2');
      assert.deepEqual({ runId: c.evidence.runId, reportId: c.evidence.reportId }, { runId: 'r-dev2', reportId });
      assert.ok(!Number.isNaN(Date.parse(c.evidence.at)));
    }

    await stopRun('r-dev2');
    m = await readiness.query({ baseline: 'store', protocol: STORE, version: '2.0.0' });
    for (const op of PAYMENTS) assert.equal(cellOf(m, op).state, 'verified', op);
    for (const op of [...REVIEWS, CATEGORIES]) {
      const c = cellOf(m, op);
      assert.equal(c.state, 'unverified', op);
      assert.equal(c.releaseVersion, '3.6.0-dev.2', 'the highest release replaced 3.4.1');
    }
    assert.equal(cellOf(m, ARCHIVE).state, 'simulated');
    assert.equal(cellOf(m, 'GET /products').state, 'simulated');
    assert.deepEqual(m.modules, ['store-api']);
    assert.equal(m.cells.length, 17);
    assert.deepEqual(m.progress, { verified: 2, total: 17 });
    assert.equal(m.remaining.length, 15);
    for (const r of m.remaining) assert.equal(r.serviceId, 'store-api');
    const remainingOps = m.remaining.map((r) => r.operation);
    for (const op of [...REVIEWS, CATEGORIES, ARCHIVE]) assert.ok(remainingOps.includes(op), op);
    for (const op of PAYMENTS) assert.ok(!remainingOps.includes(op), op);
  });

  test('the highest releaseVersion wins even when a lower release is recorded later', async () => {
    await readiness.recordRun('r-341');
    const m = await readiness.query({ baseline: 'store', protocol: STORE, version: '2.0.0' });
    for (const c of m.cells) assert.equal(c.releaseVersion, '3.6.0-dev.2', c.operation);
    for (const op of PAYMENTS) assert.equal(cellOf(m, op).state, 'verified', op);
  });

  test('same release: the newest recording wins (a failed conformance turns the cell failed)', async () => {
    const p = await plan('r-dev2b', 'store-api', {
      declared: { kind: 'extra', selectors: ['POST /orders/*/payments', 'GET /orders/*/payments'], featuresVersion: '2.0.0' },
    });
    await seedRun('r-dev2b', { baseline: 'store', services: [{ id: 'store-api', release: '3.6.0-dev.2', plan: p }] });
    const failedId = await finishReport('r-dev2b', 'store-api', [
      { operation: PAYMENTS[0], status: 'failed', reason: 'status-mismatch' },
      { operation: CATEGORIES, status: 'passed' },
    ]);
    // A response schema violation on a bypassed operation (ingress event of the module) also fails the cell.
    await ctx.store.events.insertBatch([{
      _id: 'ev-violation', runId: 'r-dev2b', serviceId: 'store-api', direction: 'ingress', ts: new Date(),
      operationKey: REVIEWS[0], decision: 'bypass', protocolId: STORE_ID,
      validation: [{ against: 'supported', where: 'response', errors: [{ path: '$.items', message: 'required' }] }],
    }, {
      _id: 'ev-request-only', runId: 'r-dev2b', serviceId: 'store-api', direction: 'ingress', ts: new Date(),
      operationKey: REVIEWS[1], decision: 'bypass', protocolId: STORE_ID,
      validation: [{ against: 'supported', where: 'request', errors: [{ path: '$.body', message: 'bad' }] }],
    }]);
    await stopRun('r-dev2b', 'failed');
    const m = await readiness.query({ baseline: 'store', protocol: STORE, version: '2.0.0' });
    assert.equal(cellOf(m, PAYMENTS[0]).state, 'failed');
    assert.equal(cellOf(m, PAYMENTS[0]).evidence.reportId, failedId);
    // Not tested in this run, same image as the verifying run: the verification is kept.
    assert.equal(cellOf(m, PAYMENTS[1]).state, 'verified');
    assert.equal(cellOf(m, PAYMENTS[1]).evidence.reportId, reportId);
    assert.equal(cellOf(m, CATEGORIES).state, 'verified');
    assert.equal(cellOf(m, CATEGORIES).evidence.runId, 'r-dev2b');
    assert.equal(cellOf(m, REVIEWS[0]).state, 'failed', 'response violation');
    assert.equal(cellOf(m, REVIEWS[1]).state, 'unverified', 'request violations do not fail the module');
    assert.deepEqual(m.progress, { verified: 2, total: 17 });
  });

  test('HTTP route returns the matrix; unknown protocol answers 404', async () => {
    const res = await get(`/api/sim/readiness?baseline=store&protocol=${encodeURIComponent(STORE)}&version=2.0.0`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.protocol, { id: STORE_ID, name: STORE, version: '2.0.0' });
    assert.equal(res.body.operations.length, 17);
    assert.equal(res.body.cells.length, 17);
    for (const c of res.body.cells) {
      assert.deepEqual(Object.keys(c).sort(), ['evidence', 'imageId', 'operation', 'releaseVersion', 'serverName', 'serviceId', 'state']);
    }
    // Protocol and version default to the only recorded protocol and its highest version.
    const dflt = await get('/api/sim/readiness?baseline=store');
    assert.equal(dflt.status, 200);
    assert.deepEqual(dflt.body.protocol, { id: STORE_ID, name: STORE, version: '2.0.0' });

    const missing = await get('/api/sim/readiness?baseline=store&protocol=Nope');
    assert.equal(missing.status, 404);
    const nobase = await get('/api/sim/readiness?baseline=does-not-exist');
    assert.equal(nobase.status, 404);
    assert.equal(nobase.body.code, 'readiness-not-found');
  });
});

describe('AC-P1-11: scope-split modules own their operations', () => {
  test('catalog (Catalog, Reviews) and order (Orders, Payments, Customers) cells follow the plans', async () => {
    const catalogScope = { include: ['tag:Catalog', 'tag:Reviews'] };
    const orderScope = { include: ['tag:Orders', 'tag:Payments', 'tag:Customers'] };
    const catalogPlan = await plan('r-split', 'catalog', { S: T2, scope: catalogScope });
    const orderPlan = await plan('r-split', 'order', { S: T2, scope: orderScope });
    await seedRun('r-split', {
      baseline: 'split',
      services: [
        { id: 'catalog', release: '3.6.0', plan: catalogPlan },
        { id: 'order', release: '3.6.0', plan: orderPlan },
      ],
    });
    await stopRun('r-split');
    const m = await readiness.query({ baseline: 'split' });
    assert.deepEqual(m.protocol, { id: STORE_ID, name: STORE, version: '2.0.0' });
    assert.deepEqual(m.modules, ['catalog', 'order']);
    assert.equal(m.operations.length, 17);
    assert.equal(m.cells.length, 17, 'every operation has exactly one owner');

    // Owner per operation = the module whose plan contains it.
    const owner = new Map();
    for (const o of catalogPlan.protocols[0].operations) owner.set(o.key, 'catalog');
    for (const o of orderPlan.protocols[0].operations) owner.set(o.key, 'order');
    for (const op of m.operations) {
      const cells = m.cells.filter((c) => c.operation === op);
      assert.equal(cells.length, 1, op);
      assert.equal(cells[0].serviceId, owner.get(op), op);
    }
    for (const op of [CATEGORIES, ARCHIVE, ...REVIEWS]) assert.equal(cellOf(m, op).serviceId, 'catalog', op);
    for (const op of [...PAYMENTS, 'GET /orders', 'POST /customers']) assert.equal(cellOf(m, op).serviceId, 'order', op);
    // 3.6.0 implements 2.0.0: everything bypassed by classification, nothing tested yet.
    for (const c of m.cells) assert.equal(c.state, 'unverified', c.operation);
    assert.deepEqual(m.progress, { verified: 0, total: 17 });
    assert.deepEqual(
      m.remaining.filter((r) => r.serviceId === 'catalog').map((r) => r.operation).sort(),
      catalogPlan.protocols[0].operations.map((o) => o.key).sort(),
    );
  });
});

describe('runs without a baseline, virtual modules, overrides and pending declarations', () => {
  test('baseline "(none)": virtual simulated, override overridden, pending declared-pending', async () => {
    const real = await plan('r-none', 'store-api', {
      declared: { kind: 'pending', selectors: ['tag:Reviews'] },
      simulation: { overrides: [{ operation: 'GET /products', decision: 'bypass' }] },
    });
    const virt = await plan('r-none', 'mock-store', { S: null });
    await seedRun('r-none', {
      services: [
        { id: 'store-api', release: '3.4.1', plan: real },
        { id: 'mock-store', virtual: true, plan: virt },
      ],
    });
    await stopRun('r-none');
    const m = await readiness.query({ protocol: STORE });
    assert.equal(m.baseline, '(none)');
    assert.deepEqual(m.modules, ['mock-store', 'store-api']);
    assert.equal(cellOf(m, 'GET /products', 'store-api').state, 'overridden');
    for (const op of REVIEWS) assert.equal(cellOf(m, op, 'store-api').state, 'declared-pending', op);
    assert.equal(cellOf(m, CATEGORIES, 'store-api').state, 'unverified');
    for (const c of m.cells.filter((x) => x.serviceId === 'mock-store')) {
      assert.equal(c.state, 'simulated', c.operation);
      assert.equal(c.releaseVersion, null);
      assert.equal(c.imageId, null);
    }
    // Two owners per operation: an operation is done only when every owner verified it.
    assert.equal(m.cells.length, 34);
    assert.deepEqual(m.progress, { verified: 0, total: 17 });
    assert.equal(m.remaining.length, 34);
  });

  test('the cleanup frame of a stopped run and other runs do not leak into other baselines', async () => {
    const stamps = async () => (await db.collection('readiness').find({}, { projection: { recordedAt: 1 } }).sort({ _id: 1 }).toArray())
      .map((d) => `${d._id}@${d.recordedAt.getTime()}`);
    const before = await stamps();
    ctx.hub.publish('r-none', 'run.status', { runId: 'r-none', status: 'stopped', cleanup: 'done', leftovers: [] });
    ctx.hub.publish('r-none', 'run.status', { runId: 'r-none', status: 'stopping', reason: null });
    await readiness.idle();
    assert.deepEqual(await stamps(), before, 'nothing was re-recorded');
    const m = await readiness.query({ baseline: 'split', protocol: STORE, version: '2.0.0' });
    assert.ok(m.cells.every((c) => c.evidence.runId === 'r-split'));
  });
});
