import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createTeamStore } from '../server/store/team.js';
import { createAdminApp } from '../server/app.js';
import { errorMiddleware } from '../server/errors.js';
import { createAuth, signJwt, verifyJwt, parseCookies, SESSION_COOKIE } from '../server/auth/index.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const ORIGIN = 'https://sim.test';
const SECRET = 'x';

let client;
let db;
let team;
let ctx;
let server;
let base;
let echoServer;
let echoBase;
let admin;
let member;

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

/** Tiny app exposing req.user behind the auth middleware (+ an admin-only route). */
function echoApp(auth) {
  const app = express();
  app.use(express.json());
  app.use('/api/sim', auth.middleware);
  app.all('/api/sim/whoami', (req, res) => res.json({ user: req.user }));
  app.get('/api/sim/admin-only', auth.requireAdmin, (req, res) => res.json({ ok: true }));
  app.use(errorMiddleware);
  return app;
}

function cookieFor(user) {
  return `${SESSION_COOKIE}=${ctx.auth.signSession(user)}`;
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  team = createTeamStore(db);
  await team.ensureIndexes();
  ctx = {
    db,
    team,
    clientDist: '/nonexistent',
    config: {
      authMode: 'google',
      publicUrl: ORIGIN,
      sessionSecret: SECRET,
      authAllowedDomains: ['example.com'],
      oidcClientId: 'cid',
      userMaxRuns: 2,
    },
  };
  ctx.auth = createAuth(ctx);
  const a = await team.users.upsertLogin({ email: 'boss@example.com', name: 'Boss', adminEmails: ['boss@example.com'] });
  const m = await team.users.upsertLogin({ email: 'dev@example.com', name: 'Dev', adminEmails: ['boss@example.com'] });
  admin = { id: a._id, email: a.email, name: a.name, role: a.role };
  member = { id: m._id, email: m.email, name: m.name, role: m.role };
  server = await listen(createAdminApp(ctx));
  base = `http://127.0.0.1:${server.address().port}`;
  echoServer = await listen(echoApp(ctx.auth));
  echoBase = `http://127.0.0.1:${echoServer.address().port}`;
});

after(async () => {
  await close(server);
  await close(echoServer);
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

test('401 unauthenticated without credentials', async () => {
  for (const path of ['/api/sim/me', '/api/sim/runs', '/api/sim/catalog/protocols', '/api/sim/orphans']) {
    const res = await fetch(base + path);
    assert.equal(res.status, 401, path);
    const body = await res.json();
    assert.equal(body.code, 'unauthenticated');
    assert.ok(body.error);
  }
});

test('/api/sim/health and /api/sim/auth/* are public', async () => {
  const h = await fetch(`${base}/api/sim/health`);
  assert.equal(h.status, 200);
  assert.equal((await h.json()).authMode, 'google');
  const l = await fetch(`${base}/api/sim/auth/login`, { redirect: 'manual' });
  assert.notEqual(l.status, 401);
  const lo = await fetch(`${base}/api/sim/auth/logout`, { method: 'POST' });
  assert.notEqual(lo.status, 401);
  assert.notEqual(lo.status, 403);
});

test('Bearer personal token is accepted and sets req.user from the token owner', async () => {
  const { token } = await team.tokens.create({ userId: member.id, name: 'ci', expiresAt: new Date(Date.now() + 86400000) });
  const res = await fetch(`${echoBase}/api/sim/whoami`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).user, member);
  // Through the real app: authenticated, reaches the (stub) router.
  const me = await fetch(`${base}/api/sim/me`, { headers: { Authorization: `Bearer ${token}` } });
  assert.notEqual(me.status, 401);
  // Bearer requests are CSRF-exempt.
  const post = await fetch(`${echoBase}/api/sim/whoami`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Origin: 'https://evil.test' },
    body: '{}',
  });
  assert.equal(post.status, 200);
});

test('revoked, expired, unknown and malformed tokens are rejected with 401', async () => {
  const revoked = await team.tokens.create({ userId: member.id, name: 'r', expiresAt: new Date(Date.now() + 86400000) });
  assert.equal(await team.tokens.revoke(revoked.doc._id, member.id), true);
  const expired = await team.tokens.create({ userId: member.id, name: 'e', expiresAt: new Date(Date.now() - 1000) });
  const unknown = `airsim_pat_${randomBytes(32).toString('base64url')}`;
  for (const t of [revoked.token, expired.token, unknown, 'airsim_pat_short', 'garbage']) {
    const res = await fetch(`${echoBase}/api/sim/whoami`, { headers: { Authorization: `Bearer ${t}` } });
    assert.equal(res.status, 401, t);
    assert.equal((await res.json()).code, 'unauthenticated');
  }
  const basic = await fetch(`${echoBase}/api/sim/whoami`, { headers: { Authorization: 'Basic Zm9vOmJhcg==' } });
  assert.equal(basic.status, 401);
});

test('session cookie is accepted; fresh sessions are not re-issued', async () => {
  const res = await fetch(`${echoBase}/api/sim/whoami`, { headers: { Cookie: `other=1; ${cookieFor(admin)}` } });
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).user, admin);
  assert.equal(res.headers.get('set-cookie'), null);
});

test('session cookie is re-issued when less than half of the lifetime remains', async () => {
  const now = Math.floor(Date.now() / 1000);
  const old = signJwt({ sub: member.id, email: member.email, role: member.role, iat: now - 11 * 3600, exp: now + 3600 }, SECRET);
  const res = await fetch(`${echoBase}/api/sim/whoami`, { headers: { Cookie: `${SESSION_COOKIE}=${old}` } });
  assert.equal(res.status, 200);
  const set = res.headers.get('set-cookie');
  assert.ok(set, 'expected Set-Cookie');
  assert.match(set, /^airsim_session=[^;]+;/);
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Lax/);
  assert.match(set, /Path=\//);
  assert.match(set, /Secure/);
  const jwt = parseCookies(set.split(';')[0])[SESSION_COOKIE];
  const claims = ctx.auth.verifySession(jwt);
  assert.equal(claims.sub, member.id);
  assert.equal(claims.exp - claims.iat, 12 * 3600);
  assert.ok(claims.exp > now + 11 * 3600);
});

test('tampered, wrongly signed and expired session JWTs are rejected with 401', async () => {
  const good = ctx.auth.signSession(member);
  const [h, , s] = good.split('.');
  const forged = Buffer.from(JSON.stringify({ sub: member.id, email: member.email, role: 'admin', iat: 1, exp: 9999999999 })).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const cases = [
    `${h}.${forged}.${s}`,
    signJwt({ sub: member.id, email: member.email, role: 'member', iat: now, exp: now + 3600 }, 'other-secret'),
    signJwt({ sub: member.id, email: member.email, role: 'member', iat: now - 7200, exp: now - 1 }, SECRET),
    signJwt({ sub: 'no-such-user', email: 'x@example.com', role: 'admin', iat: now, exp: now + 3600 }, SECRET),
    `${Buffer.from('{"alg":"none","typ":"JWT"}').toString('base64url')}.${forged}.`,
    'not-a-jwt',
  ];
  for (const jwt of cases) {
    const res = await fetch(`${echoBase}/api/sim/whoami`, { headers: { Cookie: `${SESSION_COOKIE}=${jwt}` } });
    assert.equal(res.status, 401, jwt);
    assert.equal((await res.json()).code, 'unauthenticated');
  }
  assert.equal(verifyJwt(`${h}.${forged}.${s}`, SECRET), null);
  assert.equal(ctx.auth.verifySession(good).sub, member.id);
});

test('CSRF: cookie-authenticated unsafe requests need the public Origin', async () => {
  const cookie = cookieFor(member);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const missing = await fetch(`${echoBase}/api/sim/whoami`, { method, headers: { Cookie: cookie } });
    assert.equal(missing.status, 403, method);
    assert.equal((await missing.json()).code, 'csrf');
    const wrong = await fetch(`${echoBase}/api/sim/whoami`, { method, headers: { Cookie: cookie, Origin: 'https://evil.test' } });
    assert.equal(wrong.status, 403);
    assert.equal((await wrong.json()).code, 'csrf');
    const ok = await fetch(`${echoBase}/api/sim/whoami`, { method, headers: { Cookie: cookie, Origin: ORIGIN } });
    assert.equal(ok.status, 200, method);
  }
  // Safe methods need no Origin.
  assert.equal((await fetch(`${echoBase}/api/sim/whoami`, { headers: { Cookie: cookie } })).status, 200);
  // Through the real app as well.
  const viaApp = await fetch(`${base}/api/sim/me/tokens`, {
    method: 'POST',
    headers: { Cookie: cookie, 'Content-Type': 'application/json', Origin: 'https://evil.test' },
    body: '{}',
  });
  assert.equal(viaApp.status, 403);
  assert.equal((await viaApp.json()).code, 'csrf');
});

test('requireAdmin: members get 403 forbidden, admins pass', async () => {
  const m = await fetch(`${echoBase}/api/sim/admin-only`, { headers: { Cookie: cookieFor(member) } });
  assert.equal(m.status, 403);
  assert.equal((await m.json()).code, 'forbidden');
  const a = await fetch(`${echoBase}/api/sim/admin-only`, { headers: { Cookie: cookieFor(admin) } });
  assert.equal(a.status, 200);
});

test('role changes take effect immediately (user loaded from the store)', async () => {
  const u = await team.users.upsertLogin({ email: 'promo@example.com', name: 'Promo', adminEmails: [] });
  const user = { id: u._id, email: u.email, name: u.name, role: 'member' };
  const cookie = cookieFor(user);
  assert.equal((await fetch(`${echoBase}/api/sim/admin-only`, { headers: { Cookie: cookie } })).status, 403);
  await team.users.update(u._id, { role: 'admin' });
  assert.equal((await fetch(`${echoBase}/api/sim/admin-only`, { headers: { Cookie: cookie } })).status, 200);
});

test('canControlRun: admin or owner only', () => {
  const run = { owner: { kind: 'user', id: member.id, email: member.email } };
  assert.equal(ctx.auth.canControlRun(member, run), true);
  assert.equal(ctx.auth.canControlRun(admin, run), true);
  assert.equal(ctx.auth.canControlRun({ id: 'other', role: 'member' }, run), false);
  assert.equal(ctx.auth.canControlRun({ id: 'other', role: 'member' }, {}), false);
  assert.equal(ctx.auth.canControlRun({ id: undefined, role: 'member' }, {}), false);
  assert.equal(ctx.auth.canControlRun(admin, {}), true);
});

test('session cookie helpers', () => {
  const set = ctx.auth.sessionCookie(member);
  assert.match(set, /^airsim_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+; /);
  assert.match(set, /Max-Age=43200/);
  assert.match(set, /; Secure/);
  const clear = ctx.auth.clearSessionCookie();
  assert.match(clear, /^airsim_session=;/);
  assert.match(clear, /Max-Age=0/);
  assert.match(clear, /HttpOnly/);
  // Plain http public URL: no Secure flag.
  const httpAuth = createAuth({ config: { authMode: 'google', publicUrl: 'http://localhost:4300', sessionSecret: SECRET } });
  assert.doesNotMatch(httpAuth.sessionCookie(member), /Secure/);
  assert.deepEqual(parseCookies('a=1; b="two"; a=3; c=x%20y'), { a: '1', b: 'two', c: 'x y' });
});

test('audit() records actor, action, target, detail and ip', async () => {
  await ctx.auth.audit({ user: member, ip: '10.1.2.3' }, 'token.create', { kind: 'token', id: 't1' }, { name: 'ci' });
  const [entry] = await team.audit.list({ action: 'token.create' });
  assert.deepEqual(entry.actor, { userId: member.id, email: member.email });
  assert.deepEqual(entry.target, { kind: 'token', id: 't1' });
  assert.deepEqual(entry.detail, { name: 'ci' });
  assert.equal(entry.ip, '10.1.2.3');
});

test('local mode: authMode none and ctx without config give the local admin', async () => {
  const local = { id: 'local', email: 'local@localhost', name: 'local', role: 'admin' };
  for (const c of [{ config: { authMode: 'none', publicUrl: ORIGIN } }, {}]) {
    const auth = createAuth(c);
    const s = await listen(echoApp(auth));
    const b = `http://127.0.0.1:${s.address().port}`;
    try {
      const res = await fetch(`${b}/api/sim/whoami`, { method: 'POST' });
      assert.equal(res.status, 200);
      assert.deepEqual((await res.json()).user, local);
      assert.equal((await fetch(`${b}/api/sim/admin-only`)).status, 200);
    } finally {
      await close(s);
    }
  }
  // createAdminApp without any auth wiring behaves as the local admin.
  const appCtx = { clientDist: '/nonexistent' };
  const s = await listen(createAdminApp(appCtx));
  try {
    assert.ok(appCtx.auth, 'createAdminApp creates ctx.auth when absent');
    const res = await fetch(`http://127.0.0.1:${s.address().port}/api/sim/me`);
    assert.notEqual(res.status, 401);
  } finally {
    await close(s);
  }
});
