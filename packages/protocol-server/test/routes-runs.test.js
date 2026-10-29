import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createAdminApp } from '../server/app.js';
import { HttpError } from '../server/errors.js';

const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
let client;
let store;
let server;
let base;
const calls = [];

const goodConfig = {
  apiVersion: 'airsim/v1',
  name: 'demo',
  protocols: [{ ref: 'shop', version: '1.2.0' }],
  services: [{ id: 'api', image: 'shop-api:1', serves: [{ protocol: 'shop', port: 8080 }] }],
};

const preparedService = {
  serviceId: 'api',
  virtual: false,
  image: 'shop-api:1',
  metadata: { server: { name: 'shop-api', version: '1.0.0' }, sources: { server: 'label' } },
  serves: [{ protocol: 'shop', name: 'shop', type: 'rest', port: 8080, supportedVersion: '1.0.0', supportedResolvedBy: 'declared', targetVersion: '1.2.0' }],
  plan: {
    warnings: [{ code: 'w1', message: 'careful' }],
    protocols: [
      {
        name: 'shop',
        operations: [
          { key: 'GET /products/{productId}', classification: 'changed', decision: 'simulate', decidedBy: 'classification', causes: [{ summary: 'response changed' }] },
          { key: 'GET /health', classification: 'unchanged', decision: 'bypass', decidedBy: 'classification', causes: [] },
        ],
      },
    ],
  },
};

const controller = {
  async prepare(config, opts) {
    calls.push(['prepare', opts]);
    if (config.name === 'missing-images') throw new HttpError(422, 'images-missing', 'Images not found', { images: ['x'] });
    return { services: [preparedService], protocols: [], warnings: [{ code: 'g', message: 'global' }] };
  },
  async createRun(config, { name }) {
    const runId = `r-test-${calls.length}`;
    calls.push(['createRun', name]);
    await store.runs.create({ _id: runId, name: name || config.name, status: 'running', config, expose: [{ serviceId: 'api', port: 8080, hostPort: 20001, url: 'http://127.0.0.1:20001' }] });
    await store.services.upsert(runId, 'api', { status: 'healthy' });
    await store.plans.save({ runId, serviceId: 'api', revision: 1, protocols: [] });
    await store.plans.save({ runId, serviceId: 'api', revision: 2, protocols: [] });
    return { runId };
  },
  async getRun(runId) {
    const run = await store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', 'not found');
    return { ...run, runId, services: await store.services.listByRun(runId) };
  },
  listRuns: (q) => store.runs.list(q),
  async stopRun(runId) {
    await store.runs.setStatus(runId, 'stopped', 'stopped');
    return { runId, status: 'stopped', cleanup: 'done' };
  },
  async deleteRun(runId) {
    await store.runs.delete(runId);
    return { runId, deleted: true };
  },
  async orphans() {
    return [{ runId: 'r-orphan', containers: [], networks: [] }];
  },
  async prune(runId) {
    calls.push(['prune', runId]);
    return { runIds: runId ? [runId] : [], removed: { containers: 0, networks: 0 }, failed: [] };
  },
};

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  store = createStore(client.db(dbName));
  await store.ensureIndexes();
  const app = createAdminApp({ store, controller, clientDist: '/nonexistent' });
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/sim`;
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test('validate lists errors and accepts a good config', async () => {
  const bad = await call('POST', '/configs/validate', { config: { apiVersion: 'airsim/v1', services: [{ id: 'a' }], bogus: 1 } });
  assert.equal(bad.status, 200);
  assert.equal(bad.body.ok, false);
  assert.ok(bad.body.errors.length > 0);
  assert.ok(bad.body.errors.every((e) => 'path' in e && 'message' in e));
  assert.equal(bad.body.config, null);

  const good = await call('POST', '/configs/validate', { config: goodConfig });
  assert.equal(good.body.ok, true, JSON.stringify(good.body.errors));
  assert.equal(good.body.config.name, 'demo');
});

test('validate accepts YAML text with ${VAR:-x} substitution', async () => {
  const text = [
    'apiVersion: airsim/v1',
    'name: ${AIRSIM_TEST_UNSET_NAME:-from-default}',
    'protocols:',
    '  - ref: shop',
    '    version: 1.2.0',
    'services:',
    '  - id: api',
    '    image: shop-api:1',
    '    serves:',
    '      - protocol: shop',
    '        port: 8080',
  ].join('\n');
  const r = await call('POST', '/configs/validate', { config: text });
  assert.equal(r.body.ok, true, JSON.stringify(r.body.errors));
  assert.equal(r.body.config.name, 'from-default');

  const missing = await call('POST', '/configs/validate', { config: 'name: ${AIRSIM_TEST_UNSET_REQUIRED}' });
  assert.equal(missing.body.ok, false);
  assert.match(missing.body.errors[0].message, /AIRSIM_TEST_UNSET_REQUIRED/);
});

test('plan preview maps the dry-run result', async () => {
  const r = await call('POST', '/plans/preview', { config: goodConfig });
  assert.equal(r.status, 200);
  assert.deepEqual(calls.find((c) => c[0] === 'prepare')[1], { dryRun: true });
  const svc = r.body.services[0];
  assert.equal(svc.serviceId, 'api');
  assert.equal(svc.metadata.sources.server, 'label');
  assert.deepEqual(svc.serves[0], { protocol: 'shop', name: 'shop', type: 'rest', port: 8080, S: '1.0.0', T: '1.2.0', resolvedBy: 'declared' });
  assert.equal(svc.operations.length, 2);
  assert.equal(svc.operations[0].decision, 'simulate');
  assert.equal(svc.operations[0].causes, 'response changed');
  assert.equal(r.body.warnings[0].code, 'g');

  const invalid = await call('POST', '/plans/preview', { config: { nope: true } });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'config-invalid');
  assert.ok(invalid.body.errors.length > 0);

  const err = await call('POST', '/plans/preview', { config: { ...goodConfig, name: 'missing-images' } });
  assert.equal(err.status, 422);
  assert.equal(err.body.code, 'images-missing');
});

test('run create, list, get, stop, delete', async () => {
  const bad = await call('POST', '/runs', { config: { nope: 1 } });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'config-invalid');

  const created = await call('POST', '/runs', { config: goodConfig, name: 'my run' });
  assert.equal(created.status, 202);
  const { runId } = created.body;
  assert.ok(runId);

  const list = await call('GET', '/runs?status=running&limit=10');
  assert.equal(list.status, 200);
  assert.ok(list.body.items.some((r) => r.runId === runId));
  const row = list.body.items.find((r) => r.runId === runId);
  assert.equal(typeof row.serviceCount, 'number');
  assert.ok(Array.isArray(row.targetVersions));

  const got = await call('GET', `/runs/${runId}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.name, 'my run');
  assert.equal(got.body.services[0].planRevision, 2);
  assert.equal(got.body.expose[0].url, 'http://127.0.0.1:20001');

  const plan = await call('GET', `/runs/${runId}/services/api/plan`);
  assert.equal(plan.body.revision, 2);
  const plan1 = await call('GET', `/runs/${runId}/services/api/plan?revision=1`);
  assert.equal(plan1.body.revision, 1);
  assert.equal((await call('GET', `/runs/${runId}/services/api/plan?revision=9`)).status, 404);

  const conflict = await call('DELETE', `/runs/${runId}`);
  assert.equal(conflict.status, 409);

  const stopped = await call('POST', `/runs/${runId}/stop`);
  assert.equal(stopped.body.status, 'stopped');

  const del = await call('DELETE', `/runs/${runId}`);
  assert.equal(del.status, 200);
  assert.equal((await call('GET', `/runs/${runId}`)).status, 404);
  assert.equal((await call('DELETE', `/runs/${runId}`)).status, 404);
});

test('orphans and prune', async () => {
  const o = await call('GET', '/orphans');
  assert.equal(o.body.items[0].runId, 'r-orphan');
  const p = await call('POST', '/prune', { runId: 'r-orphan' });
  assert.deepEqual(p.body.runIds, ['r-orphan']);
  assert.deepEqual(calls.at(-1), ['prune', 'r-orphan']);
});
