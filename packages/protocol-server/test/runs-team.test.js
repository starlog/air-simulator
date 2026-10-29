// Contract test: runs API in team (google) mode — ownership, permissions, quota, admin-only fields,
// baseline-based creation and file content redaction.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { parseConfig } from '@airsim/shared/config-schema';
import { createStore } from '../server/store/index.js';
import { createAdminApp } from '../server/app.js';
import { createAuth, SESSION_COOKIE } from '../server/auth/index.js';
import { HttpError } from '../server/errors.js';
import { restrictedFieldErrors, checkQuota, activeRunCount } from '../server/runs/quota.js';

const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const ORIGIN = 'https://sim.test';

let client;
let store;
let ctx;
let server;
let base;
let seq = 0;

const calls = [];
const auditLog = [];
const touched = [];

const userDocs = new Map([
  ['u-admin', { _id: 'u-admin', email: 'boss@example.com', name: 'Boss', role: 'admin', quota: { maxRuns: 100 } }],
  ['u-dev', { _id: 'u-dev', email: 'dev@example.com', name: 'Dev', role: 'member', quota: { maxRuns: 10 } }],
  ['u-eve', { _id: 'u-eve', email: 'eve@example.com', name: 'Eve', role: 'member', quota: { maxRuns: 10 } }],
  ['u-quota', { _id: 'u-quota', email: 'quota@example.com', name: 'Quota', role: 'member', quota: {} }],
]);
const asUser = (id) => {
  const d = userDocs.get(id);
  return { id: d._id, email: d.email, name: d.name, role: d.role };
};
const ADMIN = asUser('u-admin');
const DEV = asUser('u-dev');
const EVE = asUser('u-eve');
const QUOTA = asUser('u-quota');

const team = {
  users: {
    async get(id) {
      const d = userDocs.get(id);
      return d ? structuredClone(d) : null;
    },
  },
  audit: {
    async record(entry) {
      auditLog.push(entry);
    },
  },
};

const goodConfig = {
  apiVersion: 'airsim/v1',
  name: 'demo',
  protocols: [{ ref: 'shop', version: '1.2.0' }],
  services: [{ id: 'api', image: 'shop-api:1', serves: [{ protocol: 'shop', port: 8080 }] }],
};

const filesConfig = {
  ...goodConfig,
  name: 'with-files',
  services: [{ ...goodConfig.services[0], files: [{ path: '/etc/app/secret.conf', content: 'token=abc123' }] }],
};

const unsafeConfig = {
  ...goodConfig,
  name: 'unsafe',
  run: { allowUnsafe: true },
  services: [{ ...goodConfig.services[0], volumes: ['/tmp:/data'], expose: [{ port: 8080, hostPort: 20080 }] }],
};

const controller = {
  async createRun(config, opts = {}) {
    seq += 1;
    const runId = `r-team-${seq}`;
    calls.push(['createRun', opts]);
    await store.runs.create({ _id: runId, name: opts.name || config.name, status: 'running', cleanup: null, config, owner: opts.owner ?? null, expose: [] });
    return { runId };
  },
  async getRun(runId) {
    const run = await store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', 'not found');
    return { ...run, runId, services: await store.services.listByRun(runId) };
  },
  listRuns: (q) => store.runs.list(q),
  async stopRun(runId) {
    calls.push(['stopRun', runId]);
    await store.runs.setStatus(runId, 'stopped', 'stopped');
    return { runId, status: 'stopped', cleanup: 'done' };
  },
  async deleteRun(runId) {
    calls.push(['deleteRun', runId]);
    await store.runs.delete(runId);
    return { runId, deleted: true };
  },
  async restartService(runId, serviceId) {
    calls.push(['restartService', runId, serviceId]);
    return { runId, serviceId, status: 'restarting' };
  },
  async orphans() {
    return [];
  },
  async prune(runId) {
    calls.push(['prune', runId]);
    return { runIds: runId ? [runId] : [], removed: { containers: 0, networks: 0 }, failed: [] };
  },
};

const baselineCalls = [];
const baselines = {
  async resolveRunConfig(args) {
    baselineCalls.push(args);
    if (args.ref === 'missing') throw new HttpError(404, 'baseline-not-found', 'no such baseline');
    const parsed = parseConfig(args.ref.startsWith('unsafe') ? unsafeConfig : goodConfig);
    assert.ok(parsed.ok, JSON.stringify(parsed.errors));
    return {
      config: parsed.config,
      baseline: { name: args.ref.split('@')[0], revision: 3 },
      warnings: [{ code: 'baseline-image-drift', message: 'shop-api:1 moved', ref: 'shop-api:1', recordedId: 'sha256:aa', currentId: 'sha256:bb' }],
    };
  },
};

const conformanceCalls = [];
const conformance = {
  async startJob(runId, body, meta) {
    conformanceCalls.push({ runId, body, meta });
    return { reportId: `cf-${conformanceCalls.length}` };
  },
  async listReports() {
    return [];
  },
  async getReport() {
    return null;
  },
};

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  store = createStore(client.db(dbName));
  await store.ensureIndexes();
  ctx = {
    store,
    team,
    controller,
    baselines,
    conformance,
    lifecycle: { touch: (runId) => touched.push(runId), start() {}, stop() {}, tick: async () => {} },
    clientDist: '/nonexistent',
    config: {
      authMode: 'google',
      publicUrl: ORIGIN,
      sessionSecret: 'test-secret',
      authAllowedDomains: ['example.com'],
      oidcClientId: 'cid',
      userMaxRuns: 2,
    },
  };
  ctx.auth = createAuth(ctx);
  const app = createAdminApp(ctx);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/sim`;
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

async function call(user, method, path, body) {
  const headers = { 'content-type': 'application/json' };
  if (user) {
    headers.cookie = `${SESSION_COOKIE}=${ctx.auth.signSession(user)}`;
    headers.origin = ORIGIN;
  }
  const res = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test('unauthenticated requests are rejected in google mode', async () => {
  const r = await call(null, 'GET', '/runs');
  assert.equal(r.status, 401);
  assert.equal(r.body.code, 'unauthenticated');
});

test('POST /runs records the owner, returns warnings and audits run.create', async () => {
  const r = await call(DEV, 'POST', '/runs', { config: goodConfig, name: 'dev run' });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.ok(r.body.runId);
  assert.deepEqual(r.body.warnings, []);
  const doc = await store.runs.get(r.body.runId);
  assert.deepEqual(doc.owner, { kind: 'user', id: 'u-dev', email: 'dev@example.com' });
  assert.deepEqual(calls.findLast((c) => c[0] === 'createRun')[1].owner, { kind: 'user', id: 'u-dev', email: 'dev@example.com' });
  const entry = auditLog.findLast((e) => e.action === 'run.create');
  assert.deepEqual(entry.actor, { userId: 'u-dev', email: 'dev@example.com' });
  assert.deepEqual(entry.target, { kind: 'run', id: r.body.runId });

  const got = await call(DEV, 'GET', `/runs/${r.body.runId}`);
  assert.equal(got.status, 200);
  assert.equal(got.body.owner.id, 'u-dev');
  assert.ok('expiresAt' in got.body);
});

test('GET /runs owner filters: default me, all, <userId>', async () => {
  const e = await call(EVE, 'POST', '/runs', { config: goodConfig, name: 'eve run' });
  assert.equal(e.status, 202);
  const d = await call(DEV, 'POST', '/runs', { config: goodConfig, name: 'dev run 2' });
  assert.equal(d.status, 202);

  const mine = await call(EVE, 'GET', '/runs');
  assert.equal(mine.status, 200);
  assert.ok(mine.body.items.length >= 1);
  assert.ok(mine.body.items.every((r) => r.owner?.id === 'u-eve'));
  assert.ok(mine.body.items.some((r) => r.runId === e.body.runId));
  assert.ok(mine.body.items.every((r) => 'expiresAt' in r));

  const me = await call(EVE, 'GET', '/runs?owner=me');
  assert.deepEqual(me.body.items.map((r) => r.runId), mine.body.items.map((r) => r.runId));

  const all = await call(EVE, 'GET', '/runs?owner=all');
  const owners = new Set(all.body.items.map((r) => r.owner?.id));
  assert.ok(owners.has('u-eve') && owners.has('u-dev'));

  const devs = await call(EVE, 'GET', '/runs?owner=u-dev');
  assert.ok(devs.body.items.length >= 2);
  assert.ok(devs.body.items.every((r) => r.owner?.id === 'u-dev'));
  assert.ok(devs.body.items.some((r) => r.runId === d.body.runId));

  const devRunning = await call(DEV, 'GET', '/runs?owner=me&status=running&limit=50');
  assert.ok(devRunning.body.items.every((r) => r.owner?.id === 'u-dev' && r.status === 'running'));
});

test('members cannot stop/delete/restart/conform another user\'s run; owners and admins can', async () => {
  const created = await call(DEV, 'POST', '/runs', { config: goodConfig, name: 'perm run' });
  const runId = created.body.runId;

  const stop = await call(EVE, 'POST', `/runs/${runId}/stop`);
  assert.equal(stop.status, 403);
  assert.equal(stop.body.code, 'forbidden');
  const restart = await call(EVE, 'POST', `/runs/${runId}/services/api/restart`);
  assert.equal(restart.status, 403);
  assert.equal(restart.body.code, 'forbidden');
  const conf = await call(EVE, 'POST', `/runs/${runId}/conformance`, { service: 'api' });
  assert.equal(conf.status, 403);
  assert.equal(conf.body.code, 'forbidden');
  assert.equal(conformanceCalls.length, 0);
  assert.equal((await store.runs.get(runId)).status, 'running');

  // Owner may restart and run conformance.
  const ownRestart = await call(DEV, 'POST', `/runs/${runId}/services/api/restart`);
  assert.equal(ownRestart.status, 200);
  assert.deepEqual(calls.findLast((c) => c[0] === 'restartService'), ['restartService', runId, 'api']);
  const ownConf = await call(DEV, 'POST', `/runs/${runId}/conformance`, { service: 'api' });
  assert.equal(ownConf.status, 202);
  assert.equal(conformanceCalls.at(-1).meta.actor, 'dev@example.com');
  const confAudit = auditLog.findLast((a) => a.action === 'conformance.run');
  assert.deepEqual(confAudit.target, { kind: 'run', id: runId });
  assert.equal(confAudit.actor.email, 'dev@example.com');

  // Admin may conform and stop another user's run.
  const adminConf = await call(ADMIN, 'POST', `/runs/${runId}/conformance`, { service: 'api' });
  assert.equal(adminConf.status, 202);
  assert.equal(conformanceCalls.at(-1).meta.actor, 'boss@example.com');
  const adminRestart = await call(ADMIN, 'POST', `/runs/${runId}/services/api/restart`);
  assert.equal(adminRestart.status, 200);
  const adminStop = await call(ADMIN, 'POST', `/runs/${runId}/stop`);
  assert.equal(adminStop.status, 200);
  assert.equal(adminStop.body.status, 'stopped');
  const stopAudit = auditLog.findLast((a) => a.action === 'run.stop');
  assert.deepEqual(stopAudit.target, { kind: 'run', id: runId });
  assert.equal(stopAudit.actor.userId, 'u-admin');
  assert.ok(touched.includes(runId));

  const del = await call(EVE, 'DELETE', `/runs/${runId}`);
  assert.equal(del.status, 403);
  assert.equal(del.body.code, 'forbidden');
  assert.ok(await store.runs.get(runId));

  const adminDel = await call(ADMIN, 'DELETE', `/runs/${runId}`);
  assert.equal(adminDel.status, 200);
  assert.equal(await store.runs.get(runId), null);
  assert.ok(auditLog.some((a) => a.action === 'run.delete' && a.target.id === runId));
  assert.ok(auditLog.some((a) => a.action === 'run.restart' && a.target.id === runId));

  // Owner can stop and delete their own run.
  const own = await call(DEV, 'POST', '/runs', { config: goodConfig, name: 'own run' });
  assert.equal((await call(DEV, 'POST', `/runs/${own.body.runId}/stop`)).status, 200);
  assert.equal((await call(DEV, 'DELETE', `/runs/${own.body.runId}`)).status, 200);

  assert.equal((await call(DEV, 'POST', '/runs/r-nope/stop')).status, 404);
});

test('quota: 429 quota-exceeded counts active and failed/stopped runs whose cleanup was skipped', async () => {
  const owner = { kind: 'user', id: 'u-quota', email: 'quota@example.com' };
  await store.runs.create({ _id: 'rq-running', status: 'running', cleanup: null, owner });
  await store.runs.create({ _id: 'rq-failed-skipped', status: 'failed', cleanup: 'skipped', owner });
  await store.runs.create({ _id: 'rq-failed-done', status: 'failed', cleanup: 'done', owner });
  await store.runs.create({ _id: 'rq-stopped-done', status: 'stopped', cleanup: 'done', owner });
  await store.runs.create({ _id: 'rq-other', status: 'running', cleanup: null, owner: { kind: 'user', id: 'u-other', email: 'o@example.com' } });

  assert.equal(await store.runs.countActiveByOwner('u-quota'), 2);
  assert.equal(await activeRunCount(ctx, 'u-quota'), 2);

  const before = calls.filter((c) => c[0] === 'createRun').length;
  const r = await call(QUOTA, 'POST', '/runs', { config: goodConfig });
  assert.equal(r.status, 429);
  assert.equal(r.body.code, 'quota-exceeded');
  assert.equal(r.body.limit, 2);
  assert.equal(r.body.active, 2);
  assert.equal(calls.filter((c) => c[0] === 'createRun').length, before);

  // Stopped run with cleanup 'skipped' also counts.
  await store.runs.update('rq-failed-skipped', { status: 'stopped' });
  assert.equal(await store.runs.countActiveByOwner('u-quota'), 2);

  // A per-user quota overrides the server default.
  userDocs.get('u-quota').quota = { maxRuns: 3 };
  const ok = await call(QUOTA, 'POST', '/runs', { config: goodConfig });
  assert.equal(ok.status, 202, JSON.stringify(ok.body));
  const again = await call(QUOTA, 'POST', '/runs', { config: goodConfig });
  assert.equal(again.status, 429);
  assert.equal(again.body.limit, 3);
  assert.equal(again.body.active, 3);

  await assert.rejects(checkQuota(ctx, QUOTA), (err) => err.status === 429 && err.details.limit === 3);
  // Local mode is not subject to the per-user quota.
  assert.deepEqual(await checkQuota({ store, config: { authMode: 'none' } }, QUOTA), { limit: null, active: 0 });
});

test('admin-only fields: members get config-invalid for hostPort/volumes/allowUnsafe, admins are allowed', async () => {
  const r = await call(DEV, 'POST', '/runs', { config: unsafeConfig });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'config-invalid');
  const byPath = Object.fromEntries(r.body.errors.map((e) => [e.path, e.message]));
  assert.equal(byPath['services[0].expose[0].hostPort'], 'hostPort is admin-only');
  assert.equal(byPath['services[0].volumes'], 'volumes are admin-only');
  assert.equal(byPath['run.allowUnsafe'], 'allowUnsafe is admin-only');

  const viaBaseline = await call(DEV, 'POST', '/runs', { baseline: 'unsafe-base' });
  assert.equal(viaBaseline.status, 400);
  assert.equal(viaBaseline.body.code, 'config-invalid');

  const a = await call(ADMIN, 'POST', '/runs', { config: unsafeConfig });
  assert.equal(a.status, 202, JSON.stringify(a.body));

  assert.deepEqual(restrictedFieldErrors(parseConfig(goodConfig).config, DEV), []);
  assert.deepEqual(restrictedFieldErrors(parseConfig(unsafeConfig).config, ADMIN), []);
  assert.equal(restrictedFieldErrors(parseConfig(unsafeConfig).config, DEV).length, 3);
});

test('baseline form passes { ref, set, overlay, pin } through, stores baseline and returns warnings', async () => {
  const set = { 'services.api.env.MODE': 'demo' };
  const overlay = { images: { 'shop-api:1': 'shop-api:2' }, only: ['api'] };
  const r = await call(DEV, 'POST', '/runs', { baseline: 'shop@3', set, overlay, pin: true, name: 'from baseline' });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  assert.deepEqual(baselineCalls.at(-1), { ref: 'shop@3', set, overlay, pin: true });
  assert.equal(r.body.warnings.length, 1);
  assert.equal(r.body.warnings[0].code, 'baseline-image-drift');
  assert.equal(r.body.warnings[0].recordedId, 'sha256:aa');

  const doc = await store.runs.get(r.body.runId);
  assert.deepEqual(doc.baseline, { name: 'shop', revision: 3 });
  assert.equal(doc.owner.id, 'u-dev');
  assert.equal(doc.name, 'from baseline');
  const entry = auditLog.findLast((e) => e.action === 'run.create');
  assert.equal(entry.target.id, r.body.runId);

  const plain = await call(DEV, 'POST', '/runs', { baseline: 'shop' });
  assert.equal(plain.status, 202);
  assert.deepEqual(baselineCalls.at(-1), { ref: 'shop', set: undefined, overlay: undefined, pin: false });

  const missing = await call(DEV, 'POST', '/runs', { baseline: 'missing' });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'baseline-not-found');
});

test('file contents are hidden from users who cannot control the run', async () => {
  const r = await call(DEV, 'POST', '/runs', { config: filesConfig, name: 'files run' });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const { runId } = r.body;

  const own = await call(DEV, 'GET', `/runs/${runId}`);
  assert.equal(own.body.config.services[0].files[0].content, 'token=abc123');
  const admin = await call(ADMIN, 'GET', `/runs/${runId}`);
  assert.equal(admin.body.config.services[0].files[0].content, 'token=abc123');

  const other = await call(EVE, 'GET', `/runs/${runId}`);
  assert.equal(other.status, 200);
  const f = other.body.config.services[0].files[0];
  assert.equal(f.path, '/etc/app/secret.conf');
  assert.equal(f.size, 'token=abc123'.length);
  assert.equal('content' in f, false);

  const list = await call(EVE, 'GET', '/runs?owner=all&limit=100');
  const row = list.body.items.find((x) => x.runId === runId);
  assert.ok(row);
  assert.equal('content' in row.config.services[0].files[0], false);
  assert.equal(row.config.services[0].files[0].path, '/etc/app/secret.conf');

  const ownList = await call(DEV, 'GET', '/runs?owner=me&limit=100');
  assert.equal(ownList.body.items.find((x) => x.runId === runId).config.services[0].files[0].content, 'token=abc123');

  // Stored document is untouched.
  assert.equal((await store.runs.get(runId)).config.services[0].files[0].content, 'token=abc123');
});

test('prune is admin-only and audited', async () => {
  const m = await call(DEV, 'POST', '/prune', { runId: 'r-x' });
  assert.equal(m.status, 403);
  assert.equal(m.body.code, 'forbidden');
  assert.equal(calls.some((c) => c[0] === 'prune'), false);
  const a = await call(ADMIN, 'POST', '/prune', { runId: 'r-x' });
  assert.equal(a.status, 200);
  assert.deepEqual(a.body.runIds, ['r-x']);
  const entry = auditLog.findLast((e) => e.action === 'prune');
  assert.equal(entry.actor.userId, 'u-admin');
  assert.equal(entry.target.id, 'r-x');
});
