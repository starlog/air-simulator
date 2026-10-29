import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createTeamStore } from '../server/store/team.js';
import { createAdminApp } from '../server/app.js';
import { createAuth } from '../server/auth/index.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;

let client;
let team;
let ctx;
let server;
let base;
let admin;
let member;
let adminTok;
let memberTok;

const runs = [];

function hdr(tok, extra = {}) {
  return { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json', ...extra };
}

async function call(method, path, tok, body) {
  const res = await fetch(base + path, { method, headers: hdr(tok), body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db(dbName);
  team = createTeamStore(db);
  await team.ensureIndexes();
  ctx = {
    db,
    team,
    clientDist: '/nonexistent',
    store: { runs: { async list({ status }) { return { items: runs.filter((r) => status.includes(r.status)) }; } } },
    config: { authMode: 'google', publicUrl: 'https://sim.test', sessionSecret: 's', userMaxRuns: 2, serverPlatform: 'linux/arm64' },
  };
  ctx.auth = createAuth(ctx);
  const a = await team.users.upsertLogin({ email: 'boss@example.com', name: 'Boss', adminEmails: ['boss@example.com'] });
  const m = await team.users.upsertLogin({ email: 'dev@example.com', name: 'Dev', adminEmails: ['boss@example.com'] });
  admin = a;
  member = m;
  const exp = new Date(Date.now() + 86400000);
  adminTok = (await team.tokens.create({ userId: a._id, name: 'a', expiresAt: exp })).token;
  memberTok = (await team.tokens.create({ userId: m._id, name: 'm', expiresAt: exp })).token;
  runs.push(
    { _id: 'r1', status: 'running', owner: { id: m._id } },
    { _id: 'r2', status: 'failed', cleanup: 'skipped', owner: { id: m._id } },
    { _id: 'r3', status: 'stopped', cleanup: 'done', owner: { id: m._id } },
    { _id: 'r4', status: 'pending', owner: { id: a._id } },
  );
  server = await new Promise((resolve) => {
    const s = createAdminApp(ctx).listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); });
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

test('GET /me returns user, quota and server', async () => {
  const r = await call('GET', '/api/sim/me', memberTok);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.user, { id: member._id, email: 'dev@example.com', name: 'Dev', role: 'member' });
  assert.deepEqual(r.body.quota, { maxRuns: 2, activeRuns: 2 });
  assert.deepEqual(r.body.server, { authMode: 'google', platform: 'linux/arm64' });
  const a = await call('GET', '/api/sim/me', adminTok);
  assert.equal(a.body.quota.activeRuns, 1);
  assert.equal(a.body.user.role, 'admin');
});

test('tokens: create 201 once, list never exposes the secret, revoke', async () => {
  const c = await call('POST', '/api/sim/me/tokens', memberTok, { name: 'laptop', expiresInDays: 7 });
  assert.equal(c.status, 201);
  assert.match(c.body.token, /^airsim_pat_[A-Za-z0-9_-]{43}$/);
  assert.equal(c.body.name, 'laptop');
  assert.ok(c.body.id);
  const days = (new Date(c.body.expiresAt) - Date.now()) / 86400000;
  assert.ok(days > 6.9 && days <= 7);

  const l = await call('GET', '/api/sim/me/tokens', memberTok);
  assert.equal(l.status, 200);
  const item = l.body.items.find((t) => t.id === c.body.id);
  assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'expiresAt', 'id', 'lastUsedAt', 'name', 'revokedAt']);
  assert.equal(item.revokedAt, null);
  assert.ok(!JSON.stringify(l.body).includes(c.body.token));
  // the new token authenticates
  assert.equal((await call('GET', '/api/sim/me', c.body.token)).status, 200);

  // default expiry 90 days
  const d = await call('POST', '/api/sim/me/tokens', memberTok, { name: 'def' });
  const dd = (new Date(d.body.expiresAt) - Date.now()) / 86400000;
  assert.ok(dd > 89.9 && dd <= 90);

  assert.equal((await call('POST', '/api/sim/me/tokens', memberTok, {})).status, 400);
  assert.equal((await call('POST', '/api/sim/me/tokens', memberTok, { name: 'x', expiresInDays: 366 })).status, 400);
  assert.equal((await call('POST', '/api/sim/me/tokens', memberTok, { name: 'x', expiresInDays: 0 })).status, 400);

  // someone else's token -> 404
  assert.equal((await call('DELETE', `/api/sim/me/tokens/${c.body.id}`, adminTok)).status, 404);
  assert.equal((await call('DELETE', `/api/sim/me/tokens/${c.body.id}`, memberTok)).status, 204);
  assert.equal((await call('DELETE', `/api/sim/me/tokens/${c.body.id}`, memberTok)).status, 404);
  assert.equal((await call('GET', '/api/sim/me', c.body.token)).status, 401);
  const l2 = await call('GET', '/api/sim/me/tokens', memberTok);
  assert.ok(l2.body.items.find((t) => t.id === c.body.id).revokedAt);
});

test('member gets 403 on /admin/*', async () => {
  for (const [m, p, b] of [['GET', '/api/sim/admin/users'], ['PUT', `/api/sim/admin/users/${member._id}`, { role: 'admin' }], ['GET', '/api/sim/admin/audit']]) {
    const r = await call(m, p, memberTok, b);
    assert.equal(r.status, 403, p);
    assert.equal(r.body.code, 'forbidden');
  }
  assert.equal((await call('GET', '/api/sim/admin/users')).status, 401);
});

test('admin users list and PUT persists role and quota', async () => {
  const l = await call('GET', '/api/sim/admin/users', adminTok);
  assert.equal(l.status, 200);
  const dev = l.body.items.find((u) => u.id === member._id);
  assert.deepEqual(Object.keys(dev).sort(), ['activeRuns', 'createdAt', 'email', 'id', 'lastLoginAt', 'name', 'quota', 'role']);
  assert.equal(dev.activeRuns, 2);
  assert.equal(dev.role, 'member');

  const u = await call('PUT', `/api/sim/admin/users/${member._id}`, adminTok, { quota: { maxRuns: 5 } });
  assert.equal(u.status, 200);
  assert.deepEqual(u.body.quota, { maxRuns: 5 });
  assert.equal(u.body.role, 'member');
  const u2 = await call('PUT', `/api/sim/admin/users/${member._id}`, adminTok, { role: 'admin' });
  assert.equal(u2.body.role, 'admin');
  const stored = await team.users.get(member._id);
  assert.equal(stored.role, 'admin');
  assert.equal(stored.quota.maxRuns, 5);
  assert.equal((await call('GET', '/api/sim/me', memberTok)).body.quota.maxRuns, 5);
  await call('PUT', `/api/sim/admin/users/${member._id}`, adminTok, { role: 'member' });

  assert.equal((await call('PUT', `/api/sim/admin/users/${member._id}`, adminTok, { role: 'root' })).status, 400);
  assert.equal((await call('PUT', `/api/sim/admin/users/${member._id}`, adminTok, { quota: { maxRuns: -1 } })).status, 400);
  assert.equal((await call('PUT', `/api/sim/admin/users/${member._id}`, adminTok, { quota: { maxRuns: 1.5 } })).status, 400);
  assert.equal((await call('PUT', '/api/sim/admin/users/nope', adminTok, { role: 'member' })).status, 404);
});

test('audit records token.create, token.revoke, user.update and filters work', async () => {
  const c = await call('POST', '/api/sim/me/tokens', memberTok, { name: 'audited' });
  await call('DELETE', `/api/sim/me/tokens/${c.body.id}`, memberTok);

  const all = await call('GET', '/api/sim/admin/audit', adminTok);
  assert.equal(all.status, 200);
  const actions = all.body.items.map((e) => e.action);
  for (const a of ['token.create', 'token.revoke', 'user.update']) assert.ok(actions.includes(a), a);
  const e = all.body.items.find((x) => x.action === 'token.create' && x.target.id === c.body.id);
  assert.deepEqual(e.actor, { userId: member._id, email: 'dev@example.com' });
  assert.deepEqual(e.target, { kind: 'token', id: c.body.id });

  const byAction = await call('GET', '/api/sim/admin/audit?action=user.update', adminTok);
  assert.ok(byAction.body.items.length >= 1 && byAction.body.items.every((x) => x.action === 'user.update'));
  assert.ok(byAction.body.items.every((x) => x.actor.userId === admin._id));

  const byActor = await call('GET', `/api/sim/admin/audit?actor=${encodeURIComponent('dev@example.com')}`, adminTok);
  assert.ok(byActor.body.items.length >= 2 && byActor.body.items.every((x) => x.actor.email === 'dev@example.com'));

  const lim = await call('GET', '/api/sim/admin/audit?limit=1', adminTok);
  assert.equal(lim.body.items.length, 1);
  // newest first
  assert.equal(lim.body.items[0]._id, all.body.items[0]._id);

  const future = new Date(Date.now() + 3600000).toISOString();
  const none = await call('GET', `/api/sim/admin/audit?from=${encodeURIComponent(future)}`, adminTok);
  assert.equal(none.body.items.length, 0);
  const past = await call('GET', `/api/sim/admin/audit?to=${encodeURIComponent(future)}`, adminTok);
  assert.ok(past.body.items.length > 0);
  assert.equal((await call('GET', '/api/sim/admin/audit?from=bogus', adminTok)).status, 400);
});
