import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunController } from '../server/runs/controller.js';
import { createLifecycle, TOUCH_WRITE_INTERVAL_MS } from '../server/runs/lifecycle.js';
import { createIngest } from '../server/ingest/index.js';
import { createAdminApp } from '../server/app.js';
import { SESSION_COOKIE } from '../server/auth/index.js';

const MIN = 60000;
const HOUR = 60 * MIN;
const T0 = Date.parse('2026-01-01T00:00:00Z');
const ORIGIN = 'https://sim.test';

const clone = (v) => (v === undefined ? v : structuredClone(v));

// ── Fakes ─────────────────────────────────────────────────────────────────────

function fakeStore() {
  const runs = new Map();
  const services = new Map();
  const events = new Map();
  const writes = [];
  return {
    _runs: runs,
    writes,
    runs: {
      async create(doc) {
        const now = new Date();
        const d = { createdAt: now, ...clone(doc), updatedAt: now, statusHistory: [{ status: doc.status, at: now, reason: null }] };
        runs.set(d._id, d);
        return clone(d);
      },
      async get(id) {
        return clone(runs.get(id)) ?? null;
      },
      async list({ status } = {}) {
        let items = [...runs.values()];
        if (status) items = items.filter((r) => (Array.isArray(status) ? status.includes(r.status) : r.status === status));
        return { items: clone(items), nextCursor: null };
      },
      async update(id, patch) {
        writes.push({ id, patch: clone(patch) });
        const d = runs.get(id);
        if (!d) return null;
        Object.assign(d, clone(patch), { updatedAt: new Date() });
        return clone(d);
      },
      async setStatus(id, status, reason) {
        const d = runs.get(id);
        if (!d) return null;
        d.status = status;
        d.statusHistory.push({ status, at: new Date(), reason: reason ?? null });
        return clone(d);
      },
      // Same behaviour as the MongoDB store: counting events also bumps lastActivityAt.
      async incEventCount(id, n) {
        const d = runs.get(id);
        if (!d || !n) return null;
        d.eventCount = (d.eventCount ?? 0) + n;
        d.lastActivityAt = new Date();
        return { modifiedCount: 1 };
      },
      async delete(id) {
        return runs.delete(id);
      },
    },
    services: {
      async upsert(runId, serviceId, patch = {}) {
        const key = `${runId}:${serviceId}`;
        const d = services.get(key) || { _id: key, runId, serviceId };
        Object.assign(d, clone(patch));
        services.set(key, d);
        return clone(d);
      },
      async get(runId, serviceId) {
        return clone(services.get(`${runId}:${serviceId}`)) ?? null;
      },
      async listByRun(runId) {
        return clone([...services.values()].filter((s) => s.runId === runId));
      },
      async setTokenHash(runId, serviceId, tokenHash) {
        return this.upsert(runId, serviceId, { tokenHash });
      },
    },
    events: {
      async insertBatch(list) {
        let accepted = 0;
        let duplicates = 0;
        for (const e of list) {
          if (events.has(e.id)) duplicates += 1;
          else {
            events.set(e.id, clone(e));
            accepted += 1;
          }
        }
        return { accepted, duplicates };
      },
    },
  };
}

function setup({ config = {}, users = {} } = {}) {
  const store = fakeStore();
  const published = [];
  const audits = [];
  const ctx = {
    config: { ttlWarningMs: 15 * MIN, retainTtlMs: 24 * HOUR, lifecycleTickMs: 30000, ...config },
    store,
    docker: {}, // no listByLabel: the controller sees no docker resources
    ingest: { revokeRun: async () => {} },
    hub: { publish: (runId, type, data) => published.push({ runId, type, data }) },
    team: {
      users: { get: async (id) => clone(users[id]) ?? null },
      audit: { record: async (e) => audits.push(clone(e)) },
    },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    clientDist: '/nonexistent',
  };
  ctx.controller = createRunController(ctx);
  const pruned = [];
  const prune = ctx.controller.prune;
  ctx.controller.prune = async (runId) => {
    pruned.push(runId);
    return prune(runId);
  };
  ctx.lifecycle = createLifecycle(ctx);
  return { ctx, store, published, audits, pruned, lifecycle: ctx.lifecycle, controller: ctx.controller };
}

function runDoc(id, { status = 'running', ttl = 8 * HOUR, idleTimeout = 2 * HOUR, startedAt = T0, lastActivityAt = startedAt, ...rest } = {}) {
  return {
    _id: id,
    name: id,
    status,
    config: { name: id, services: [], run: { ttl, idleTimeout } },
    cleanup: null,
    owner: { kind: 'user', id: 'u-owner', email: 'owner@example.com' },
    createdAt: new Date(startedAt),
    startedAt: new Date(startedAt),
    lastActivityAt: lastActivityAt === null ? undefined : new Date(lastActivityAt),
    ...rest,
  };
}

const alerts = (published, kind) => published.filter((p) => p.type === 'alert' && (!kind || p.data.kind === kind));

// ── Tests ─────────────────────────────────────────────────────────────────────

test('ttl: expiresAt persisted on first sight, warning once, then stop with reason ttl-expired', async () => {
  const env = setup();
  await env.store.runs.create(runDoc('r-ttl', { ttl: HOUR }));

  await env.lifecycle.tick(T0 + 30 * MIN);
  const first = await env.store.runs.get('r-ttl');
  assert.equal(new Date(first.expiresAt).getTime(), T0 + HOUR, 'expiresAt = startedAt + ttl');
  assert.equal(alerts(env.published).length, 0);

  await env.lifecycle.tick(T0 + 50 * MIN);
  await env.lifecycle.tick(T0 + 52 * MIN);
  const warns = alerts(env.published, 'ttl-warning');
  assert.equal(warns.length, 1, 'ttl-warning published once');
  assert.deepEqual(warns[0].data, { kind: 'ttl-warning', runId: 'r-ttl', expiresAt: new Date(T0 + HOUR).toISOString() });
  assert.equal(warns[0].runId, 'r-ttl');

  const r = await env.lifecycle.tick(T0 + 61 * MIN);
  assert.deepEqual(r.stopped, [{ runId: 'r-ttl', reason: 'ttl-expired' }]);
  const run = await env.controller.settled('r-ttl');
  assert.equal(run.status, 'stopped');
  assert.deepEqual(run.statusHistory.slice(-2).map((h) => [h.status, h.reason]), [['stopping', 'ttl-expired'], ['stopped', 'ttl-expired']]);
  const audit = env.audits.find((a) => a.action === 'run.auto-stop');
  assert.ok(audit, 'run.auto-stop audited');
  assert.equal(audit.actor.userId, 'system');
  assert.deepEqual(audit.target, { kind: 'run', id: 'r-ttl' });
  assert.equal(audit.detail.reason, 'ttl-expired');

  // Stopped runs are no longer considered.
  const again = await env.lifecycle.tick(T0 + 70 * MIN);
  assert.deepEqual(again.stopped, []);
  assert.equal(env.audits.filter((a) => a.action === 'run.auto-stop').length, 1);
});

test('ttl: runs without startedAt use createdAt; a stored expiresAt wins', async () => {
  const env = setup();
  await env.store.runs.create({ ...runDoc('r-pending', { status: 'pending', ttl: HOUR }), startedAt: undefined });
  await env.store.runs.create(runDoc('r-stored', { ttl: HOUR, idleTimeout: 4 * HOUR, expiresAt: new Date(T0 + 3 * HOUR) }));
  await env.lifecycle.tick(T0 + MIN);
  assert.equal(new Date((await env.store.runs.get('r-pending')).expiresAt).getTime(), T0 + HOUR);
  const r = await env.lifecycle.tick(T0 + 2 * HOUR);
  assert.deepEqual(r.stopped.map((s) => s.runId), ['r-pending']);
  assert.equal((await env.store.runs.get('r-stored')).status, 'running');
});

test('idle: warning once per idle period, activity moves the deadline, then stop with reason idle', async () => {
  const env = setup();
  await env.store.runs.create(runDoc('r-idle', { idleTimeout: HOUR }));

  await env.lifecycle.tick(T0 + 40 * MIN);
  assert.equal(alerts(env.published).length, 0);
  await env.lifecycle.tick(T0 + 50 * MIN);
  await env.lifecycle.tick(T0 + 55 * MIN);
  let warns = alerts(env.published, 'idle-warning');
  assert.equal(warns.length, 1);
  assert.deepEqual(warns[0].data, { kind: 'idle-warning', runId: 'r-idle', expiresAt: new Date(T0 + HOUR).toISOString() });

  await env.lifecycle.touch('r-idle', T0 + 56 * MIN);
  assert.equal(new Date((await env.store.runs.get('r-idle')).lastActivityAt).getTime(), T0 + 56 * MIN);
  let r = await env.lifecycle.tick(T0 + 70 * MIN);
  assert.deepEqual(r.stopped, [], 'activity postponed the idle stop');

  await env.lifecycle.tick(T0 + 105 * MIN);
  warns = alerts(env.published, 'idle-warning');
  assert.equal(warns.length, 2, 'a new idle period warns again');
  assert.equal(warns[1].data.expiresAt, new Date(T0 + 116 * MIN).toISOString());

  r = await env.lifecycle.tick(T0 + 117 * MIN);
  assert.deepEqual(r.stopped, [{ runId: 'r-idle', reason: 'idle' }]);
  const run = await env.controller.settled('r-idle');
  assert.equal(run.status, 'stopped');
  assert.deepEqual(run.statusHistory.slice(-2).map((h) => h.reason), ['idle', 'idle']);
  assert.ok(env.audits.some((a) => a.action === 'run.auto-stop' && a.detail.reason === 'idle' && a.actor.userId === 'system'));
});

test('touch: DB writes are throttled to once per 10 s per run', async () => {
  const env = setup();
  await env.store.runs.create(runDoc('r-t1'));
  await env.store.runs.create(runDoc('r-t2'));
  const writes = () => env.store.writes.filter((w) => 'lastActivityAt' in w.patch);
  await env.lifecycle.touch('r-t1', T0 + 1000);
  await env.lifecycle.touch('r-t1', T0 + 5000);
  await env.lifecycle.touch('r-t2', T0 + 5000);
  assert.equal(writes().length, 2);
  await env.lifecycle.touch('r-t1', T0 + 1000 + TOUCH_WRITE_INTERVAL_MS);
  assert.equal(writes().length, 3);
  assert.equal(new Date((await env.store.runs.get('r-t1')).lastActivityAt).getTime(), T0 + 11000);
});

test('ingest: system-only traffic does not count as activity', async () => {
  const env = setup();
  const now = Date.now();
  await env.store.runs.create(runDoc('r-sys', { idleTimeout: HOUR, startedAt: now - 30 * MIN }));
  await env.store.runs.create(runDoc('r-user', { idleTimeout: HOUR, startedAt: now - 30 * MIN }));
  const ingest = createIngest(env.ctx);
  const nd = (list) => list.map((e) => JSON.stringify(e)).join('\n');
  const ev = (id, runId, system) => ({ id, runId, serviceId: 'a', ts: new Date().toISOString(), phase: 'closed', operationKey: 'GET /health', system });

  const a = await ingest.ingestEvents({ runId: 'r-sys', serviceId: 'a' }, nd([ev('s1', 'r-sys', true), ev('s2', 'r-sys', true)]));
  assert.equal(a.accepted, 2);
  const sys = await env.store.runs.get('r-sys');
  assert.equal(sys.eventCount, 2);
  assert.equal(new Date(sys.lastActivityAt).getTime(), now - 30 * MIN, 'system-only batch keeps lastActivityAt');

  const b = await ingest.ingestEvents({ runId: 'r-user', serviceId: 'a' }, nd([ev('u1', 'r-user', true), ev('u2', 'r-user')]));
  assert.equal(b.accepted, 2);
  assert.ok(new Date((await env.store.runs.get('r-user')).lastActivityAt).getTime() >= now);

  const r = await env.lifecycle.tick(now + 31 * MIN);
  assert.deepEqual(r.stopped, [{ runId: 'r-sys', reason: 'idle' }]);
  await env.controller.settled('r-sys');
  assert.equal((await env.store.runs.get('r-user')).status, 'running');
});

test('retention: runs with skipped cleanup are pruned once older than retainTtlMs', async () => {
  const env = setup({ config: { retainTtlMs: HOUR } });
  await env.store.runs.create(runDoc('r-kept', { status: 'stopped', cleanup: 'skipped', stoppedAt: new Date(T0) }));
  await env.store.runs.create(runDoc('r-failed', { status: 'failed', cleanup: 'skipped', stoppedAt: new Date(T0 + 10 * MIN) }));
  await env.store.runs.create(runDoc('r-done', { status: 'stopped', cleanup: 'done', stoppedAt: new Date(T0) }));

  let r = await env.lifecycle.tick(T0 + 30 * MIN);
  assert.deepEqual(r.pruned, []);
  r = await env.lifecycle.tick(T0 + 61 * MIN);
  assert.deepEqual(r.pruned, ['r-kept']);
  assert.equal((await env.store.runs.get('r-kept')).cleanup, 'done');
  r = await env.lifecycle.tick(T0 + 71 * MIN);
  assert.deepEqual(r.pruned, ['r-failed']);
  r = await env.lifecycle.tick(T0 + 5 * HOUR);
  assert.deepEqual(r.pruned, []);
  assert.deepEqual(env.pruned, ['r-kept', 'r-failed']);
  assert.ok(env.audits.some((a) => a.action === 'prune' && a.target.id === 'r-kept' && a.actor.userId === 'system'));
});

test('start/stop: timer is unref\'d and stop() is idempotent', async () => {
  const env = setup({ config: { lifecycleTickMs: 3600000 } });
  env.lifecycle.start();
  env.lifecycle.start();
  await env.lifecycle.stop();
  await env.lifecycle.stop();
});

// ── HTTP: POST /api/sim/runs/:id/extend ──────────────────────────────────────

function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
}

test('extend: moves expiresAt, capped at 24h, member cannot extend another user\'s run', async () => {
  const users = {
    'u-owner': { _id: 'u-owner', email: 'owner@example.com', name: 'Owner', role: 'member' },
    'u-other': { _id: 'u-other', email: 'other@example.com', name: 'Other', role: 'member' },
    'u-admin': { _id: 'u-admin', email: 'boss@example.com', name: 'Boss', role: 'admin' },
  };
  const env = setup({
    users,
    config: { authMode: 'google', publicUrl: ORIGIN, sessionSecret: 'secret', authAllowedDomains: ['example.com'], oidcClientId: 'cid' },
  });
  const now = Date.now();
  await env.store.runs.create(runDoc('r-ext', { startedAt: now - HOUR, expiresAt: new Date(now + 10 * MIN) }));
  await env.store.runs.create(runDoc('r-done', { status: 'stopped', startedAt: now - HOUR }));
  const server = await listen(createAdminApp(env.ctx));
  const base = `http://127.0.0.1:${server.address().port}`;
  const asUser = (id) => {
    const u = users[id];
    return `${SESSION_COOKIE}=${env.ctx.auth.signSession({ id: u._id, email: u.email, role: u.role })}`;
  };
  const extend = (runId, userId, body = {}) =>
    fetch(`${base}/api/sim/runs/${runId}/extend`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: ORIGIN, cookie: asUser(userId) },
      body: JSON.stringify(body),
    });
  try {
    // Another member: forbidden, nothing changes.
    let res = await extend('r-ext', 'u-other', { ttl: '2h' });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'forbidden');
    assert.equal(new Date((await env.store.runs.get('r-ext')).expiresAt).getTime(), now + 10 * MIN);

    // Owner extends by 2h.
    res = await extend('r-ext', 'u-owner', { ttl: '2h' });
    assert.equal(res.status, 200);
    let j = await res.json();
    assert.equal(j.runId, 'r-ext');
    let exp = Date.parse(j.expiresAt);
    assert.ok(Math.abs(exp - (now + 2 * HOUR)) < 5000, `expiresAt ~ now + 2h: ${j.expiresAt}`);
    assert.equal(new Date((await env.store.runs.get('r-ext')).expiresAt).getTime(), exp);
    const audit = env.audits.find((a) => a.action === 'run.extend');
    assert.ok(audit);
    assert.equal(audit.actor.userId, 'u-owner');
    assert.deepEqual(audit.target, { kind: 'run', id: 'r-ext' });
    const status = env.published.filter((p) => p.type === 'run.status' && p.runId === 'r-ext').pop();
    assert.equal(status.data.expiresAt, j.expiresAt);
    assert.equal(status.data.status, 'running');
    // Extending is an owner action: activity is recorded.
    assert.ok(new Date((await env.store.runs.get('r-ext')).lastActivityAt).getTime() >= now);

    // Default ttl = the run's ttl (8h).
    res = await extend('r-ext', 'u-owner');
    j = await res.json();
    exp = Date.parse(j.expiresAt);
    assert.ok(Math.abs(exp - (now + 8 * HOUR)) < 5000, `default ttl: ${j.expiresAt}`);

    // Capped at now + 24h (admin may extend any run).
    res = await extend('r-ext', 'u-admin', { ttl: '48h' });
    assert.equal(res.status, 200);
    j = await res.json();
    exp = Date.parse(j.expiresAt);
    assert.ok(exp <= Date.now() + 24 * HOUR && exp > now + 24 * HOUR - 5000, `capped: ${j.expiresAt}`);

    // Invalid ttl, finished run, unknown run.
    assert.equal((await extend('r-ext', 'u-owner', { ttl: 'soon' })).status, 400);
    assert.equal((await extend('r-done', 'u-owner')).status, 409);
    assert.equal((await extend('r-nope', 'u-admin')).status, 404);

    // The lifecycle honours the extended expiresAt.
    const r = await env.lifecycle.tick(now + 12 * MIN);
    assert.deepEqual(r.stopped, []);
    assert.equal(alerts(env.published, 'ttl-warning').length, 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('extend: local mode (no auth config) acts as the local admin', async () => {
  const env = setup();
  delete env.ctx.config.authMode;
  const now = Date.now();
  await env.store.runs.create({ ...runDoc('r-local', { startedAt: now }), owner: null });
  const server = await listen(createAdminApp(env.ctx));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/sim/runs/r-local/extend`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: 30 * MIN }),
    });
    assert.equal(res.status, 200);
    const j = await res.json();
    assert.ok(Math.abs(Date.parse(j.expiresAt) - (now + 30 * MIN)) < 5000, j.expiresAt);
    // A shorter ttl never shortens the current lifetime.
    await env.store.runs.update('r-local', { expiresAt: new Date(now + 5 * HOUR) });
    const res2 = await fetch(`http://127.0.0.1:${server.address().port}/api/sim/runs/r-local/extend`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ttl: '1h' }),
    });
    assert.equal(Date.parse((await res2.json()).expiresAt), now + 5 * HOUR);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
