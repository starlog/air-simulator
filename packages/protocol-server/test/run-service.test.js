// Unit tests of the shared run create/stop service (server/runs/service.js) used by POST /api/sim/runs,
// POST /api/sim/runs/:runId/stop and the MCP tools sim_start_run / sim_stop_run. In-memory fakes only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunService, runOwnerOf, DEFAULT_SERVICE_MAX_RUNS } from '../server/runs/service.js';
import { DEFAULT_SERVICE_MAX_RUNS as ROUTE_DEFAULT } from '../server/routes/runs.js';
import { createSecrets, ENC_PREFIX } from '../server/secrets/index.js';
import { SERVICE_USER_PREFIX } from '../server/auth/service-tokens.js';

const config = () => ({
  apiVersion: 'airsim/v1',
  name: 'demo',
  protocols: [{ ref: 'shop', version: '1.2.0' }],
  services: [{ id: 'api', image: 'shop-api:1', serves: [{ protocol: 'shop', port: 8080 }], secretEnv: { DB_PASSWORD: 'pw1' } }],
});

const alice = { id: 'u-alice', email: 'alice@example.com', role: 'member' };
const bob = { id: 'u-bob', email: 'bob@example.com', role: 'member' };
const admin = { id: 'u-admin', email: 'admin@example.com', role: 'admin' };
const svcUser = { id: `${SERVICE_USER_PREFIX}tok-1`, kind: 'service', name: 'ci', role: 'member' };

/** Builds a fake ctx; `over` is merged into it. */
function mk(over = {}) {
  const calls = { create: [], stop: [], audit: [], touch: [], capacity: [], reserve: [], update: [], resolve: [], ready: 0, count: [] };
  const runs = new Map();
  let seq = 0;
  const ctx = {
    config: { authMode: 'local', secretKey: 'ab'.repeat(32) },
    store: {
      runs: {
        async get(id) {
          return runs.get(id) ?? null;
        },
        async update(id, patch) {
          calls.update.push({ id, patch });
          runs.set(id, { ...runs.get(id), ...patch });
        },
        async countActiveByOwner(ownerId) {
          calls.count.push(ownerId);
          return [...runs.values()].filter((r) => r.owner?.id === ownerId && r.status === 'running').length;
        },
      },
    },
    controller: {
      async createRun(cfg, opts) {
        seq += 1;
        const runId = `r-${seq}`;
        calls.create.push({ runId, config: cfg, opts });
        runs.set(runId, { _id: runId, status: 'running', config: cfg, owner: opts.owner });
        return { runId };
      },
      async stopRun(runId) {
        calls.stop.push(runId);
        runs.set(runId, { ...runs.get(runId), status: 'stopped' });
        return { runId, status: 'stopped', cleanup: 'done' };
      },
    },
    auth: {
      async audit(req, action, target, detail) {
        calls.audit.push({ req, action, target, detail });
      },
    },
    lifecycle: { touch: (id) => calls.touch.push(id) },
    capacity: {
      async check(cfg, user) {
        calls.capacity.push({ cfg, user });
      },
      async reserve(runId, cfg) {
        calls.reserve.push({ runId, cfg });
      },
    },
    serviceTokens: {
      async ready() {
        calls.ready += 1;
      },
    },
    ...over,
  };
  ctx.secrets = over.secrets === undefined ? createSecrets(ctx) : over.secrets;
  return { ctx, calls, runs, svc: createRunService(ctx) };
}

const rejectsWith = (p, status, code) => assert.rejects(p, (e) => {
  assert.equal(e.status, status);
  assert.equal(e.code, code);
  return true;
});

test('DEFAULT_SERVICE_MAX_RUNS stays exported from routes/runs.js', () => {
  assert.equal(DEFAULT_SERVICE_MAX_RUNS, 4);
  assert.equal(ROUTE_DEFAULT, DEFAULT_SERVICE_MAX_RUNS);
});

test('runOwnerOf: user, service token, none', () => {
  assert.deepEqual(runOwnerOf(alice), { kind: 'user', id: 'u-alice', email: 'alice@example.com' });
  assert.deepEqual(runOwnerOf(svcUser), { kind: 'service', id: 'tok-1', name: 'ci' });
  assert.equal(runOwnerOf(null), null);
});

test('createRun: owner, encrypted secrets, capacity, reservation and REST audit record', async () => {
  const { ctx, calls, svc } = mk();
  const req = { user: alice, ip: '10.0.0.1' };
  const out = await svc.createRun({ config: config(), name: 'my-run' }, { user: alice, req });
  assert.deepEqual(Object.keys(out).sort(), ['runId', 'warnings']);
  assert.equal(out.runId, 'r-1');
  assert.ok(Array.isArray(out.warnings));

  const [create] = calls.create;
  assert.deepEqual(create.opts, { name: 'my-run', owner: { kind: 'user', id: 'u-alice', email: 'alice@example.com' } });
  const stored = create.config.services[0].secretEnv.DB_PASSWORD;
  assert.ok(stored.startsWith(ENC_PREFIX), 'secret stored encrypted');
  assert.equal(ctx.secrets.decrypt(stored), 'pw1');

  // Capacity is checked and reserved with the plain config.
  assert.equal(calls.capacity.length, 1);
  assert.equal(calls.capacity[0].user, alice);
  assert.equal(calls.reserve[0].runId, 'r-1');
  assert.equal(calls.reserve[0].cfg.services[0].secretEnv.DB_PASSWORD, 'pw1');
  assert.equal(calls.update.length, 0, 'no baseline update');

  assert.equal(calls.audit.length, 1);
  assert.equal(calls.audit[0].req, req);
  assert.equal(calls.audit[0].action, 'run.create');
  assert.deepEqual(calls.audit[0].target, { kind: 'run', id: 'r-1' });
  assert.deepEqual(calls.audit[0].detail, { name: 'my-run' }, 'no via for REST');
});

test('createRun: via is recorded in the audit detail; request defaults to { user, ip: null }', async () => {
  const { calls, svc } = mk();
  await svc.createRun({ config: config() }, { user: alice, via: 'mcp' });
  assert.deepEqual(calls.audit[0].req, { user: alice, ip: null });
  assert.deepEqual(calls.audit[0].detail, { name: 'demo', via: 'mcp' }, 'run name falls back to config.name');
  assert.equal(calls.create[0].opts.name, undefined);
});

test('createRun: an audit failure never fails the request', async () => {
  const { calls, svc } = mk({ auth: { audit: async () => { throw new Error('db down'); } } });
  const out = await svc.createRun({ config: config() }, { user: alice });
  assert.equal(out.runId, 'r-1');
  assert.equal(calls.create.length, 1);
});

test('createRun: invalid config and admin-only fields answer 400 config-invalid', async () => {
  const { calls, svc } = mk();
  await rejectsWith(svc.createRun({ config: { apiVersion: 'airsim/v1' } }, { user: alice }), 400, 'config-invalid');
  await rejectsWith(svc.createRun({}, { user: alice }), 400, 'config-invalid');

  const restricted = config();
  restricted.services[0].expose = [{ port: 8080, hostPort: 18080 }];
  restricted.run = { allowUnsafe: true };
  await assert.rejects(svc.createRun({ config: restricted }, { user: alice }), (e) => {
    assert.equal(e.status, 400);
    assert.equal(e.code, 'config-invalid');
    assert.equal(e.details.errors[0].path, 'services[0].expose[0].hostPort');
    return true;
  });
  assert.equal(calls.create.length, 0);
  assert.equal(calls.audit.length, 0);

  // Admins may use admin-only fields.
  const out = await svc.createRun({ config: restricted }, { user: admin });
  assert.equal(out.runId, 'r-1');
});

test('createRun: user quota applies in google mode only', async () => {
  const { ctx, calls, svc } = mk();
  ctx.config.authMode = 'google';
  ctx.config.userMaxRuns = 1;
  await svc.createRun({ config: config() }, { user: alice });
  await assert.rejects(svc.createRun({ config: config() }, { user: alice }), (e) => {
    assert.equal(e.status, 429);
    assert.equal(e.code, 'quota-exceeded');
    assert.deepEqual({ limit: e.details.limit, active: e.details.active }, { limit: 1, active: 1 });
    return true;
  });
  // Another user has their own quota.
  await svc.createRun({ config: config() }, { user: bob });
  assert.equal(calls.create.length, 2);

  // Local mode: no per-user quota.
  ctx.config.authMode = 'local';
  await svc.createRun({ config: config() }, { user: alice });
  assert.equal(calls.create.length, 3);
});

test('createRun: service tokens own their runs and have their own limit (SIM_SERVICE_MAX_RUNS)', async () => {
  const { ctx, calls, svc } = mk();
  ctx.config.authMode = 'google';
  ctx.config.serviceMaxRuns = 2;
  await svc.createRun({ config: config() }, { user: svcUser });
  await svc.createRun({ config: config() }, { user: svcUser });
  assert.deepEqual(calls.create[0].opts.owner, { kind: 'service', id: 'tok-1', name: 'ci' });
  assert.deepEqual(calls.count, ['tok-1', 'tok-1'], 'counted by token id');
  await assert.rejects(svc.createRun({ config: config() }, { user: svcUser }), (e) => {
    assert.equal(e.status, 429);
    assert.equal(e.code, 'quota-exceeded');
    assert.deepEqual(e.details, { limit: 2, active: 2 });
    return true;
  });

  // Default limit without a configured value.
  delete ctx.config.serviceMaxRuns;
  await svc.createRun({ config: config() }, { user: svcUser });
  await svc.createRun({ config: config() }, { user: svcUser });
  await rejectsWith(svc.createRun({ config: config() }, { user: svcUser }), 429, 'quota-exceeded');
  assert.equal(calls.create.length, DEFAULT_SERVICE_MAX_RUNS);
});

test('createRun: capacity-exceeded stops the run before it is created', async () => {
  const err = Object.assign(new Error('no room'), { status: 429, code: 'capacity-exceeded' });
  const { calls, svc } = mk({ capacity: { check: async () => { throw err; }, reserve: async () => {} } });
  await assert.rejects(svc.createRun({ config: config() }, { user: alice }), (e) => e === err);
  assert.equal(calls.create.length, 0);
  assert.equal(calls.audit.length, 0);
});

test('createRun: a failing reservation is only logged; no secrets/capacity services is fine', async () => {
  const warned = [];
  const { calls, svc } = mk({
    capacity: { check: async () => {}, reserve: async () => { throw new Error('write failed'); } },
    log: { warn: (o, msg) => warned.push({ o, msg }) },
  });
  const out = await svc.createRun({ config: config() }, { user: alice });
  assert.equal(out.runId, 'r-1');
  assert.equal(warned.length, 1);
  assert.equal(warned[0].o.runId, 'r-1');
  assert.equal(calls.audit.length, 1);

  const bare = mk({ secrets: null, capacity: null });
  await bare.svc.createRun({ config: config() }, { user: alice });
  assert.equal(bare.calls.create[0].config.services[0].secretEnv.DB_PASSWORD, 'pw1', 'stored as is without secrets');
});

test('createRun: overlay record is kept on the config', async () => {
  const { calls, svc } = mk();
  await svc.createRun({ config: config(), overlay: { images: { api: 'shop-api:2' }, only: ['api'] } }, { user: alice });
  const stored = calls.create[0].config;
  assert.deepEqual(stored.overlay, { images: { api: 'shop-api:2' }, virtual: [], only: ['api'], declare: [], warnings: [] });
});

test('createRun: baseline reference is resolved, recorded on the run and audited', async () => {
  const resolved = [];
  const baselines = {
    async resolveRunConfig(opts) {
      resolved.push(opts);
      return { config: config(), baseline: { name: 'shop', revision: 3, extra: 'x' }, warnings: [{ code: 'image-drift' }] };
    },
  };
  const { calls, svc } = mk({ baselines });
  const out = await svc.createRun({ baseline: ' shop@3 ', set: { TAG: '1' }, pin: true, overlay: 'nope' }, { user: alice });
  assert.deepEqual(out, { runId: 'r-1', warnings: [{ code: 'image-drift' }] });
  assert.deepEqual(resolved[0], { ref: 'shop@3', set: { TAG: '1' }, overlay: undefined, pin: true });
  assert.deepEqual(calls.create[0].opts.baseline, { name: 'shop', revision: 3 });
  assert.deepEqual(calls.update, [{ id: 'r-1', patch: { baseline: { name: 'shop', revision: 3 } } }]);
  assert.deepEqual(calls.audit[0].detail, { name: 'demo', baseline: { name: 'shop', revision: 3 } });

  await rejectsWith(svc.createRun({ baseline: '  ' }, { user: alice }), 400, 'config-invalid');
  await rejectsWith(svc.createRun({ baseline: 7 }, { user: alice }), 400, 'config-invalid');
  const none = mk();
  await rejectsWith(none.svc.createRun({ baseline: 'shop' }, { user: alice }), 501, 'not-implemented');
});

test('stopRun: 404 run-not-found, 403 forbidden, 409 run-archived', async () => {
  const { calls, runs, svc } = mk();
  await rejectsWith(svc.stopRun('ghost', { user: alice }), 404, 'run-not-found');

  runs.set('r-a', { _id: 'r-a', status: 'running', owner: { kind: 'user', id: 'u-alice' } });
  await rejectsWith(svc.stopRun('r-a', { user: bob }), 403, 'forbidden');
  await rejectsWith(svc.stopRun('r-a', { user: null }), 403, 'forbidden');

  runs.set('r-arch', { _id: 'r-arch', status: 'stopped', archived: true, owner: { kind: 'user', id: 'u-alice' } });
  await rejectsWith(svc.stopRun('r-arch', { user: alice }), 409, 'run-archived');

  assert.equal(calls.stop.length, 0);
  assert.equal(calls.touch.length, 0);
  assert.equal(calls.audit.length, 0);
});

test('stopRun: owner and admin stop; touch, controller answer and audit', async () => {
  const { calls, runs, svc } = mk();
  runs.set('r-a', { _id: 'r-a', status: 'running', owner: { kind: 'user', id: 'u-alice' } });
  const req = { user: alice, ip: '10.0.0.2' };
  const out = await svc.stopRun('r-a', { user: alice, req });
  assert.deepEqual(out, { runId: 'r-a', status: 'stopped', cleanup: 'done' });
  assert.deepEqual(calls.touch, ['r-a']);
  assert.deepEqual(calls.stop, ['r-a']);
  assert.equal(calls.audit[0].req, req);
  assert.equal(calls.audit[0].action, 'run.stop');
  assert.deepEqual(calls.audit[0].target, { kind: 'run', id: 'r-a' });
  assert.equal(calls.audit[0].detail, undefined, 'REST stop has no detail');

  runs.set('r-b', { _id: 'r-b', status: 'running', owner: { kind: 'user', id: 'u-bob' } });
  await svc.stopRun('r-b', { user: admin, via: 'mcp' });
  assert.deepEqual(calls.audit[1].detail, { via: 'mcp' });
  assert.deepEqual(calls.audit[1].req, { user: admin, ip: null });
});

test('stopRun: service-owned runs load the token cache; auth.canControlRun decides', async () => {
  const decisions = [];
  const { calls, runs, svc } = mk({
    auth: {
      canControlRun(user, run) {
        decisions.push({ user: user?.id, run: run._id });
        return user?.email === 'maint@example.com';
      },
      async audit(req, action, target, detail) {
        calls.audit.push({ req, action, target, detail });
      },
    },
  });
  runs.set('r-s', { _id: 'r-s', status: 'running', owner: { kind: 'service', id: 'tok-1', name: 'ci' } });
  await rejectsWith(svc.stopRun('r-s', { user: alice }), 403, 'forbidden');
  await svc.stopRun('r-s', { user: { id: 'u-m', email: 'maint@example.com', role: 'member' } });
  assert.equal(calls.ready, 2);
  assert.deepEqual(decisions.map((d) => d.user), ['u-alice', 'u-m']);
  assert.deepEqual(calls.stop, ['r-s']);
});
