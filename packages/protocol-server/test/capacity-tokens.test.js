// Contract test (docs/m3-contracts.md §S9, AC-P1-15): host memory capacity admission, the admin capacity API,
// service tokens (create/use/revoke, ownership, maintainers, per-token run limit) and forward-auth verify.
// Real test MongoDB (runs, services, sim_users, sim_tokens, sim_audit); fake docker info/stats; fake controller.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createTeamStore } from '../server/store/team.js';
import { createAdminApp } from '../server/app.js';
import { createAuth, SESSION_COOKIE } from '../server/auth/index.js';
import { createServiceTokens, SERVICE_TOKEN_RE } from '../server/auth/service-tokens.js';
import {
  createCapacity, reservationOfConfig, DEFAULT_TARGET_RESERVATION, PROXY_RESERVATION, DRIVER_RESERVATION,
} from '../server/runs/capacity.js';
import { HttpError } from '../server/errors.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const ORIGIN = 'https://sim.test';
const MiB = 1024 * 1024;

let client;
let db;
let store;
let team;
let ctx;
let server;
let base;
let seq = 0;
let admin;
let dev;
let eve;

const docker = {
  memTotal: 64 * 1024 * MiB,
  statsCalls: [],
  async info() {
    return { memTotal: this.memTotal, os: 'linux', arch: 'x86_64', serverVersion: 'fake' };
  },
  async stats(id) {
    this.statsCalls.push(id);
    if (id === 'c-broken') throw new HttpError(500, 'docker-error', 'gone');
    return { cpuPercent: 12.5, memBytes: 100 * MiB, netRx: 0, netTx: 0 };
  },
};

const goodConfig = {
  apiVersion: 'airsim/v1',
  name: 'demo',
  protocols: [{ ref: 'shop', version: '1.2.0' }],
  services: [{ id: 'api', image: 'shop-api:1', serves: [{ protocol: 'shop', port: 8080 }] }],
};
// Normalized goodConfig: 256 MiB target (default) + 128 MiB proxy + 128 MiB driver.
const GOOD_RESERVATION = 512 * MiB;

const createCalls = [];
const controller = {
  async createRun(config, opts = {}) {
    seq += 1;
    const runId = `r-cap-${seq}`;
    createCalls.push({ runId, opts });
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
    await store.runs.setStatus(runId, 'stopped', 'stopped');
    return { runId, status: 'stopped', cleanup: 'done' };
  },
  async deleteRun(runId) {
    await store.runs.delete(runId);
    return { runId, deleted: true };
  },
  async restartService(runId, serviceId) {
    return { runId, serviceId, status: 'restarting' };
  },
};

const baselines = {
  async resolveRunConfig() {
    return { config: structuredClone(goodConfig), baseline: { name: 'shop', revision: 1 }, warnings: [] };
  },
};

function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
}

function close(s) {
  return new Promise((resolve) => {
    if (!s) return resolve();
    s.close(() => resolve());
    s.closeAllConnections?.();
  });
}

const cookieFor = (user) => `${SESSION_COOKIE}=${ctx.auth.signSession(user)}`;

/** Calls the API as a session user, a raw bearer token, or anonymously. */
async function call(who, method, p, body, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (typeof who === 'string') headers.authorization = `Bearer ${who}`;
  else if (who) {
    headers.cookie = cookieFor(who);
    headers.origin = ORIGIN;
  }
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${p}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, body: json, headers: res.headers };
}

async function createServiceToken(name, maintainers) {
  const res = await call(admin, 'POST', '/api/sim/admin/service-tokens', { name, maintainers });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return res.body;
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  store = createStore(db);
  await store.ensureIndexes?.();
  team = createTeamStore(db);
  await team.ensureIndexes();
  ctx = {
    db,
    store,
    team,
    docker,
    controller,
    baselines,
    clientDist: '/nonexistent',
    config: {
      authMode: 'google',
      publicUrl: ORIGIN,
      sessionSecret: 'capacity-secret',
      authAllowedDomains: ['example.com'],
      userMaxRuns: 50,
      memoryHeadroom: 0.8,
      serviceMaxRuns: 2,
    },
  };
  ctx.serviceTokens = createServiceTokens(ctx);
  ctx.auth = createAuth(ctx);
  ctx.capacity = createCapacity(ctx);
  const adminEmails = ['boss@example.com'];
  const toUser = (d) => ({ id: d._id, email: d.email, name: d.name, role: d.role });
  admin = toUser(await team.users.upsertLogin({ email: 'boss@example.com', name: 'Boss', adminEmails }));
  dev = toUser(await team.users.upsertLogin({ email: 'dev@example.com', name: 'Dev', adminEmails }));
  eve = toUser(await team.users.upsertLogin({ email: 'eve@example.com', name: 'Eve', adminEmails }));
  server = await listen(createAdminApp(ctx));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await close(server);
  if (db) await db.dropDatabase().catch(() => {});
  if (client) await client.close();
});

beforeEach(async () => {
  await db.collection('runs').deleteMany({});
  await db.collection('services').deleteMany({});
  docker.memTotal = 64 * 1024 * MiB;
  docker.statsCalls.length = 0;
  createCalls.length = 0;
});

test('reservationOf: targets (default 256 MiB), 128 MiB per proxy (virtual too) and 128 MiB driver', () => {
  const config = {
    services: [
      { id: 'a', resources: { memoryReservation: 512 * MiB } },
      { id: 'b' },
      { id: 'c', virtual: true },
      { id: 'd', resources: { memoryReservation: '1g' } },
    ],
  };
  assert.equal(reservationOfConfig(config), 512 * MiB + DEFAULT_TARGET_RESERVATION + 1024 * MiB + 4 * PROXY_RESERVATION + DRIVER_RESERVATION);
  assert.equal(reservationOfConfig({ defaults: { resources: { memoryReservation: 64 * MiB } }, services: [{ id: 'x' }] }), 64 * MiB + PROXY_RESERVATION + DRIVER_RESERVATION);
  assert.equal(reservationOfConfig({}), DRIVER_RESERVATION);
  assert.equal(ctx.capacity.reservationOf(config), reservationOfConfig(config));
});

test('POST /runs stores reservationBytes and answers 429 capacity-exceeded with numbers when the host is full', async () => {
  // limit = 1280 MiB × 0.8 = 1024 MiB → exactly two 512 MiB runs fit.
  docker.memTotal = 1280 * MiB;
  const limit = 1024 * MiB;
  const r1 = await call(dev, 'POST', '/api/sim/runs', { config: goodConfig });
  assert.equal(r1.status, 202, JSON.stringify(r1.body));
  assert.equal((await store.runs.get(r1.body.runId)).reservationBytes, GOOD_RESERVATION);
  const r2 = await call(dev, 'POST', '/api/sim/runs', { config: goodConfig });
  assert.equal(r2.status, 202);

  const full = await call(dev, 'POST', '/api/sim/runs', { config: goodConfig });
  assert.equal(full.status, 429);
  assert.equal(full.body.code, 'capacity-exceeded');
  assert.equal(full.body.requested, GOOD_RESERVATION);
  assert.equal(full.body.reserved, 2 * GOOD_RESERVATION);
  assert.equal(full.body.limit, limit);
  assert.equal(createCalls.length, 2, 'no run is created when capacity is exceeded');

  // Baseline runs go through the same admission.
  const bl = await call(dev, 'POST', '/api/sim/runs', { baseline: 'shop' });
  assert.equal(bl.status, 429);
  assert.equal(bl.body.code, 'capacity-exceeded');

  // A stopped run releases its reservation.
  await store.runs.setStatus(r1.body.runId, 'stopped', 'stopped');
  const again = await call(dev, 'POST', '/api/sim/runs', { config: goodConfig });
  assert.equal(again.status, 202);

  // Runs without a stored reservation (older runs) are counted from their config.
  await store.runs.create({ _id: 'r-legacy', status: 'running', config: { services: [{ id: 'x', resources: { memoryReservation: 2048 * MiB } }] } });
  const legacy = await call(dev, 'POST', '/api/sim/runs', { config: goodConfig });
  assert.equal(legacy.status, 429);
  assert.equal(legacy.body.reserved, 2 * GOOD_RESERVATION + 2048 * MiB + PROXY_RESERVATION + DRIVER_RESERVATION);
});

test('capacity check is skipped when Docker cannot report host memory', async () => {
  const cap = createCapacity({ ...ctx, docker: { async info() { throw new Error('down'); } } });
  assert.equal(await cap.check(goodConfig, dev), null);
  const none = createCapacity({ ...ctx, docker: undefined });
  assert.equal(await none.check(goodConfig, dev), null);
});

test('GET /api/sim/admin/capacity: memTotal, limit, reserved, runs and best-effort usage (admin only)', async () => {
  docker.memTotal = 10 * 1024 * MiB;
  const created = await call(dev, 'POST', '/api/sim/runs', { config: goodConfig });
  assert.equal(created.status, 202);
  const runId = created.body.runId;
  await store.services.upsert(runId, 'api', { docker: { targetId: 'c-target', proxyId: 'c-proxy' } });
  await store.services.upsert(runId, 'driver', { docker: { proxyId: 'c-broken' } });
  await store.runs.create({ _id: 'r-old', status: 'stopped', reservationBytes: 999 });

  const res = await call(admin, 'GET', '/api/sim/admin/capacity');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.memTotal, 10 * 1024 * MiB);
  assert.equal(res.body.limit, Math.floor(10 * 1024 * MiB * 0.8));
  assert.equal(res.body.reserved, GOOD_RESERVATION);
  assert.deepEqual(res.body.runs, [{
    runId, owner: { kind: 'user', id: dev.id, email: dev.email }, reservationBytes: GOOD_RESERVATION, status: 'running',
  }]);
  // Two containers measured (the broken one is skipped).
  assert.deepEqual(res.body.usage, { memBytes: 200 * MiB, cpuPercent: 25 });
  assert.deepEqual([...docker.statsCalls].sort(), ['c-broken', 'c-proxy', 'c-target']);

  const member = await call(dev, 'GET', '/api/sim/admin/capacity');
  assert.equal(member.status, 403);
  const anon = await call(null, 'GET', '/api/sim/admin/capacity');
  assert.equal(anon.status, 401);
});

test('service tokens: admin creates (raw token once), lists, uses and revokes; members cannot manage them', async () => {
  const created = await createServiceToken('ci-main', ['Dev@Example.com']);
  assert.match(created.token, SERVICE_TOKEN_RE);
  assert.equal(created.name, 'ci-main');
  assert.deepEqual(created.maintainers, ['dev@example.com']);
  assert.ok(created.id);

  const stored = await db.collection('sim_tokens').findOne({ _id: created.id });
  assert.equal(stored.userId, null);
  assert.equal(stored.kind, 'service');
  assert.deepEqual(stored.maintainers, ['dev@example.com']);
  assert.notEqual(stored.tokenHash, created.token);
  assert.ok(!JSON.stringify(stored).includes(created.token), 'the raw token is never stored');

  const list = await call(admin, 'GET', '/api/sim/admin/service-tokens');
  assert.equal(list.status, 200);
  const item = list.body.items.find((t) => t.id === created.id);
  assert.equal(item.name, 'ci-main');
  assert.deepEqual(item.maintainers, ['dev@example.com']);
  assert.equal(item.revokedAt, null);
  assert.equal(item.token, undefined);
  assert.equal(item.tokenHash, undefined);

  // Using the token: a run created with it is owned by the service token.
  const run = await call(created.token, 'POST', '/api/sim/runs', { config: goodConfig });
  assert.equal(run.status, 202, JSON.stringify(run.body));
  const doc = await store.runs.get(run.body.runId);
  assert.deepEqual(doc.owner, { kind: 'service', id: created.id, name: 'ci-main' });
  const used = await db.collection('sim_tokens').findOne({ _id: created.id });
  assert.ok(used.lastUsedAt instanceof Date);
  // owner=me for a service token lists its own runs.
  const mine = await call(created.token, 'GET', '/api/sim/runs?owner=me');
  assert.equal(mine.status, 200);
  assert.deepEqual(mine.body.items.map((r) => r.runId), [run.body.runId]);
  // Service tokens are members: admin routes stay closed.
  assert.equal((await call(created.token, 'GET', '/api/sim/admin/service-tokens')).status, 403);

  // Validation and permissions.
  assert.equal((await call(admin, 'POST', '/api/sim/admin/service-tokens', { name: '' })).status, 400);
  assert.equal((await call(admin, 'POST', '/api/sim/admin/service-tokens', { name: 'x', maintainers: ['not-an-email'] })).status, 400);
  assert.equal((await call(dev, 'POST', '/api/sim/admin/service-tokens', { name: 'mine' })).status, 403);
  assert.equal((await call(dev, 'GET', '/api/sim/admin/service-tokens')).status, 403);
  assert.equal((await call(dev, 'DELETE', `/api/sim/admin/service-tokens/${created.id}`)).status, 403);

  // Revoke: the token stops working; revoking twice is harmless; unknown ids are 404.
  assert.equal((await call(admin, 'DELETE', `/api/sim/admin/service-tokens/${created.id}`)).status, 204);
  const denied = await call(created.token, 'GET', '/api/sim/runs');
  assert.equal(denied.status, 401);
  assert.equal(denied.body.code, 'unauthenticated');
  assert.equal((await call(admin, 'DELETE', `/api/sim/admin/service-tokens/${created.id}`)).status, 204);
  assert.equal((await call(admin, 'DELETE', '/api/sim/admin/service-tokens/nope')).status, 404);
  const after2 = await call(admin, 'GET', '/api/sim/admin/service-tokens');
  assert.ok(after2.body.items.find((t) => t.id === created.id).revokedAt);

  // A well-formed but unknown service token is rejected.
  assert.equal((await call(`airsim_svc_${randomBytes(32).toString('base64url')}`, 'GET', '/api/sim/runs')).status, 401);

  // Audit trail.
  const actions = (await team.audit.list({ limit: 100 })).map((a) => a.action);
  assert.ok(actions.includes('service-token.create'));
  assert.ok(actions.includes('service-token.revoke'));
});

test('service-owned runs: the token, its maintainers and admins control them; other members do not', async () => {
  const tok = await createServiceToken('ci-owner', ['dev@example.com']);
  const mk = async () => {
    const r = await call(tok.token, 'POST', '/api/sim/runs', { config: goodConfig });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    return r.body.runId;
  };

  const r1 = await mk();
  assert.equal((await call(eve, 'POST', `/api/sim/runs/${r1}/stop`)).status, 403, 'non-maintainer member');
  assert.equal((await call(tok.token, 'POST', `/api/sim/runs/${r1}/stop`)).status, 200, 'the token itself');

  const r2 = await mk();
  assert.equal((await call(dev, 'POST', `/api/sim/runs/${r2}/services/api/restart`)).status, 200, 'maintainer');
  assert.equal((await call(dev, 'POST', `/api/sim/runs/${r2}/stop`)).status, 200, 'maintainer');

  const r3 = await mk();
  assert.equal((await call(admin, 'POST', `/api/sim/runs/${r3}/stop`)).status, 200, 'admin');

  // Another service token cannot control it, nor can the token control a user's run.
  const other = await createServiceToken('ci-other', []);
  const r4 = await mk();
  assert.equal((await call(other.token, 'POST', `/api/sim/runs/${r4}/stop`)).status, 403);
  const userRun = await call(eve, 'POST', '/api/sim/runs', { config: goodConfig });
  assert.equal(userRun.status, 202);
  assert.equal((await call(tok.token, 'POST', `/api/sim/runs/${userRun.body.runId}/stop`)).status, 403);

  // canControlRun directly (maintainers from the service token cache).
  const run = { owner: { kind: 'service', id: tok.id, name: 'ci-owner' } };
  assert.equal(ctx.auth.canControlRun(dev, run), true);
  assert.equal(ctx.auth.canControlRun({ ...dev, email: 'DEV@example.com' }, run), true);
  assert.equal(ctx.auth.canControlRun(eve, run), false);
  assert.equal(ctx.auth.canControlRun(admin, run), true);
  assert.equal(ctx.auth.canControlRun({ id: `svc:${tok.id}`, kind: 'service', role: 'member', name: 'ci-owner', maintainers: [] }, run), true);
  assert.equal(ctx.auth.canControlRun({ id: `svc:${other.id}`, kind: 'service', role: 'member', name: 'x', maintainers: [] }, run), false);
  // A user whose id equals the token id string is not the token.
  assert.equal(ctx.auth.canControlRun({ id: tok.id, email: 'x@example.com', role: 'member' }, run), false);
  // User-owned runs keep the old rule.
  assert.equal(ctx.auth.canControlRun(dev, { owner: { kind: 'user', id: dev.id, email: dev.email } }), true);
  assert.equal(ctx.auth.canControlRun(eve, { owner: { kind: 'user', id: dev.id, email: dev.email } }), false);

  // A fresh service (e.g. after a restart) loads the maintainers from the store before deciding.
  const fresh = createServiceTokens(ctx);
  await fresh.ready();
  assert.deepEqual(fresh.maintainersOf(tok.id), ['dev@example.com']);
  assert.equal(fresh.maintainersOf('missing'), null);
});

test(`per-token run limit (SIM_SERVICE_MAX_RUNS): 429 quota-exceeded once the token has its maximum active runs`, async () => {
  const tok = await createServiceToken('ci-limit', []);
  for (let i = 0; i < 2; i += 1) {
    const r = await call(tok.token, 'POST', '/api/sim/runs', { config: goodConfig });
    assert.equal(r.status, 202, JSON.stringify(r.body));
  }
  const third = await call(tok.token, 'POST', '/api/sim/runs', { config: goodConfig });
  assert.equal(third.status, 429);
  assert.equal(third.body.code, 'quota-exceeded');
  assert.equal(third.body.limit, 2);
  assert.equal(third.body.active, 2);

  // Another token has its own budget; users are unaffected.
  const other = await createServiceToken('ci-limit-2', []);
  assert.equal((await call(other.token, 'POST', '/api/sim/runs', { config: goodConfig })).status, 202);
  assert.equal((await call(dev, 'POST', '/api/sim/runs', { config: goodConfig })).status, 202);

  // Stopping one of the token's runs frees a slot.
  const { items } = await store.runs.list({ owner: tok.id });
  await store.runs.setStatus(items[0]._id, 'stopped', 'stopped');
  assert.equal((await call(tok.token, 'POST', '/api/sim/runs', { config: goodConfig })).status, 202);
});

test('GET /api/sim/auth/verify: 204 + x-airsim-user for a valid session or bearer, else 401', async () => {
  const anon = await call(null, 'GET', '/api/sim/auth/verify');
  assert.equal(anon.status, 401);

  const session = await fetch(`${base}/api/sim/auth/verify`, { headers: { cookie: cookieFor(dev) } });
  assert.equal(session.status, 204);
  assert.equal(session.headers.get('x-airsim-user'), 'dev@example.com');
  // No CSRF check: a cross-site Origin does not matter for this GET.
  const cross = await fetch(`${base}/api/sim/auth/verify`, { headers: { cookie: cookieFor(dev), origin: 'https://evil.test' } });
  assert.equal(cross.status, 204);

  const badCookie = await fetch(`${base}/api/sim/auth/verify`, { headers: { cookie: `${SESSION_COOKIE}=garbage` } });
  assert.equal(badCookie.status, 401);
  const gone = await fetch(`${base}/api/sim/auth/verify`, { headers: { cookie: cookieFor({ id: 'deleted-user', email: 'x@example.com', role: 'member' }) } });
  assert.equal(gone.status, 401);

  const { token: pat } = await team.tokens.create({ userId: eve.id, name: 'cli', expiresAt: new Date(Date.now() + 60000) });
  const viaPat = await call(pat, 'GET', '/api/sim/auth/verify');
  assert.equal(viaPat.status, 204);
  assert.equal(viaPat.headers.get('x-airsim-user'), 'eve@example.com');

  const svc = await createServiceToken('ci-verify', []);
  const viaSvc = await call(svc.token, 'GET', '/api/sim/auth/verify');
  assert.equal(viaSvc.status, 204);
  assert.equal(viaSvc.headers.get('x-airsim-user'), `svc:${svc.id}`);
  await call(admin, 'DELETE', `/api/sim/admin/service-tokens/${svc.id}`);
  assert.equal((await call(svc.token, 'GET', '/api/sim/auth/verify')).status, 401);

  assert.equal((await call('not-a-token', 'GET', '/api/sim/auth/verify')).status, 401);
  assert.equal((await call(null, 'GET', '/api/sim/auth/verify', undefined, { authorization: 'Basic abc' })).status, 401);
});

test('GET /api/sim/auth/verify in local mode answers 204 for the local user', async () => {
  const local = { clientDist: '/nonexistent', config: { authMode: 'local' } };
  const s = await listen(createAdminApp(local));
  try {
    const res = await fetch(`http://127.0.0.1:${s.address().port}/api/sim/auth/verify`);
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('x-airsim-user'), 'local@localhost');
  } finally {
    await close(s);
  }
});

test('POST /runs/:id/rerun: a new run from the stored config of a finished run; only its owner or an admin; not for an active or archived run', async () => {
  docker.memTotal = 64 * 1024 * MiB;
  const created = await call(dev, 'POST', '/api/sim/runs', {
    config: { ...goodConfig, services: [{ ...goodConfig.services[0], secretEnv: { API_TOKEN: 'enc:v1:already-encrypted' } }] },
    overlay: { images: { api: 'shop-api:2' }, virtual: [], only: null, declare: [] },
  });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const first = created.body.runId;
  const stored = await store.runs.get(first);
  assert.ok(stored.config.overlay, 'the record of the overlay is stored in the config');

  // Active: not yet.
  let res = await call(dev, 'POST', `/api/sim/runs/${first}/rerun`, {});
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'run-active');

  await store.runs.setStatus(first, 'stopped', 'stopped');
  res = await call(eve, 'POST', `/api/sim/runs/${first}/rerun`, {});
  assert.equal(res.status, 403);
  res = await call(dev, 'POST', '/api/sim/runs/r-none/rerun', {});
  assert.equal(res.status, 404);

  // The owner: a new run, the same config (the same stored secret, the overlay as its record), the old run untouched.
  res = await call(dev, 'POST', `/api/sim/runs/${first}/rerun`, {});
  assert.equal(res.status, 202, JSON.stringify(res.body));
  const second = res.body.runId;
  assert.notEqual(second, first);
  const again = await store.runs.get(second);
  assert.equal(again.status, 'running');
  assert.equal(again.owner.id, dev.id);
  assert.deepEqual(again.config.services, stored.config.services);
  assert.deepEqual(again.config.overlay.images, { api: 'shop-api:2' });
  assert.equal(again.reservationBytes, stored.reservationBytes);
  assert.equal((await store.runs.get(first)).status, 'stopped');
  const audit = await db.collection('sim_audit').find({ action: 'run.create', 'target.id': second }).toArray();
  assert.equal(audit.length, 1);
  assert.equal(audit[0].detail.rerunOf, first);

  // Failed runs too, and an admin may do it for someone else's run.
  await store.runs.setStatus(second, 'failed', 'failed');
  res = await call(admin, 'POST', `/api/sim/runs/${second}/rerun`, {});
  assert.equal(res.status, 202, JSON.stringify(res.body));

  // A read-only archive stays one.
  await store.runs.create({ _id: 'r-arch', status: 'stopped', archived: true, config: stored.config, owner: stored.owner });
  res = await call(dev, 'POST', '/api/sim/runs/r-arch/rerun', {});
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'run-archived');
});

test('GET /runs/:id/config-yaml: the config as YAML that validates; files are hidden from someone who cannot control the run; 404', async () => {
  docker.memTotal = 64 * 1024 * MiB;
  const created = await call(dev, 'POST', '/api/sim/runs', {
    config: { ...goodConfig, services: [{ ...goodConfig.services[0], files: [{ path: '/etc/app.conf', content: 'private' }], startupTimeout: '3m' }] },
    overlay: { images: {}, virtual: [], only: null, declare: [] },
  });
  assert.equal(created.status, 202, JSON.stringify(created.body));
  const id = created.body.runId;

  const mine = await call(dev, 'GET', `/api/sim/runs/${id}/config-yaml`);
  assert.equal(mine.status, 200, JSON.stringify(mine.body));
  assert.equal(mine.body.compact, true);
  assert.equal(mine.body.masked, false);
  assert.match(mine.body.yaml, /startupTimeout: 3m/);
  assert.match(mine.body.yaml, /content: private/);
  assert.doesNotMatch(mine.body.yaml, /overlay|pidsLimit/);
  const check = await call(dev, 'POST', '/api/sim/configs/validate', { config: mine.body.yaml });
  assert.equal(check.body.ok, true, JSON.stringify(check.body.errors));

  const other = await call(eve, 'GET', `/api/sim/runs/${id}/config-yaml`);
  assert.equal(other.status, 200);
  assert.equal(other.body.masked, true);
  assert.doesNotMatch(other.body.yaml, /private/);

  assert.equal((await call(dev, 'GET', '/api/sim/runs/r-none/config-yaml')).status, 404);
  await store.runs.create({ _id: 'r-noconf', status: 'stopped', owner: { id: dev.id } });
  const none = await call(dev, 'GET', '/api/sim/runs/r-noconf/config-yaml');
  assert.equal(none.status, 404);
  assert.equal(none.body.code, 'run-config-missing');
});
