import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createTeamStore } from '../server/store/team.js';
import { createAdminApp } from '../server/app.js';
import { createAuth, parseCookies, signJwt, verifyJwt, SESSION_COOKIE } from '../server/auth/index.js';
import { startFakeOidc } from './helpers/fake-oidc.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const CLIENT_ID = 'airsim-test-client';
const CLIENT_SECRET = 'airsim-test-secret';
const SECRET = 'oidc-test-session-secret';

let client;
let team;
let ctx;
let server;
let base;
let oidc;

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

/** Set-Cookie headers of a response as name -> { value, raw }. */
function setCookies(res) {
  const out = {};
  for (const raw of res.headers.getSetCookie()) {
    const first = raw.split(';')[0];
    const i = first.indexOf('=');
    out[first.slice(0, i)] = { value: first.slice(i + 1), raw };
  }
  return out;
}

async function get(url, headers = {}) {
  return fetch(url, { redirect: 'manual', headers });
}

/**
 * Runs the browser side of the login by following redirects manually.
 * Hooks may tamper with the callback URL or the oauth cookie.
 */
async function login({ returnTo, editCallback, editFlowCookie } = {}) {
  const q = returnTo === undefined ? '' : `?returnTo=${encodeURIComponent(returnTo)}`;
  const r1 = await get(`${base}/api/sim/auth/login${q}`);
  assert.equal(r1.status, 302);
  const authorizeUrl = new URL(r1.headers.get('location'));
  const flow = setCookies(r1).airsim_oauth;
  assert.ok(flow, 'login sets the airsim_oauth cookie');
  assert.match(flow.raw, /HttpOnly/);
  assert.match(flow.raw, /SameSite=Lax/);
  assert.match(flow.raw, /Max-Age=600/);

  const r2 = await get(authorizeUrl);
  assert.equal(r2.status, 302);
  let callbackUrl = new URL(r2.headers.get('location'));
  if (editCallback) callbackUrl = editCallback(callbackUrl);
  let flowValue = flow.value;
  if (editFlowCookie) flowValue = editFlowCookie(flowValue);
  const r3 = await get(callbackUrl, flowValue === null ? {} : { cookie: `airsim_oauth=${flowValue}` });
  return { r1, authorizeUrl, r2, callbackUrl, r3, cookies: setCookies(r3), location: r3.headers.get('location') };
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  team = createTeamStore(client.db(dbName));
  await team.ensureIndexes();
  oidc = await startFakeOidc({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  ctx = {
    team,
    clientDist: '/nonexistent',
    config: {
      authMode: 'google',
      publicUrl: 'http://placeholder',
      sessionSecret: SECRET,
      authAllowedDomains: ['example.com'],
      authAdmins: ['boss@example.com'],
      oidcIssuer: oidc.issuer,
      oidcClientId: CLIENT_ID,
      oidcClientSecret: CLIENT_SECRET,
      userMaxRuns: 2,
    },
  };
  ctx.auth = createAuth(ctx);
  server = await listen(createAdminApp(ctx));
  base = `http://127.0.0.1:${server.address().port}`;
  ctx.config.publicUrl = base;
});

after(async () => {
  await close(server);
  await oidc?.close();
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

beforeEach(() => {
  oidc.setTamper(null);
  oidc.setUser({ email: 'dev@example.com', name: 'Dev', emailVerified: true });
});

test('login redirects to the authorization endpoint with PKCE S256 and state', async () => {
  const r = await get(`${base}/api/sim/auth/login`);
  assert.equal(r.status, 302);
  const u = new URL(r.headers.get('location'));
  assert.equal(`${u.origin}${u.pathname}`, `${oidc.issuer}/authorize`);
  assert.equal(u.searchParams.get('response_type'), 'code');
  assert.equal(u.searchParams.get('client_id'), CLIENT_ID);
  assert.equal(u.searchParams.get('redirect_uri'), `${base}/api/sim/auth/callback`);
  assert.equal(u.searchParams.get('scope'), 'openid email profile');
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.match(u.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  assert.match(u.searchParams.get('state'), /^[A-Za-z0-9_-]{43}$/);
  // The flow cookie is signed and carries state, verifier and the default returnTo.
  const flow = verifyJwt(setCookies(r).airsim_oauth.value, SECRET);
  assert.equal(flow.state, u.searchParams.get('state'));
  assert.equal(flow.returnTo, '/#/me');
  assert.ok(flow.verifier && flow.verifier !== u.searchParams.get('code_challenge'));
  assert.ok(flow.exp - flow.iat === 600);
});

test('discovery document is cached between logins', async () => {
  await get(`${base}/api/sim/auth/login`);
  const before = oidc.stats.discovery;
  await get(`${base}/api/sim/auth/login`);
  await get(`${base}/api/sim/auth/login`);
  assert.equal(oidc.stats.discovery, before);
});

test('allowed domain logs in as member with a session cookie (full round trip)', async () => {
  const res = await login();
  assert.equal(res.r3.status, 302);
  assert.equal(res.location, '/#/me');
  const session = res.cookies[SESSION_COOKIE];
  assert.ok(session && session.value, 'session cookie set');
  assert.match(session.raw, /HttpOnly/);
  assert.match(session.raw, /SameSite=Lax/);
  assert.match(session.raw, /Path=\//);
  assert.doesNotMatch(session.raw, /Secure/); // publicUrl is http
  // The flow cookie is consumed.
  assert.match(res.cookies.airsim_oauth.raw, /Max-Age=0/);

  const claims = ctx.auth.verifySession(session.value);
  assert.equal(claims.email, 'dev@example.com');
  assert.equal(claims.role, 'member');
  const doc = await team.users.getByEmail('dev@example.com');
  assert.equal(doc._id, claims.sub);
  assert.equal(doc.name, 'Dev');
  assert.equal(doc.role, 'member');

  // The cookie authenticates /api/sim requests (auth middleware resolves the user).
  const anon = await get(`${base}/api/sim/runs/does-not-exist`);
  assert.equal(anon.status, 401);
  const authed = await get(`${base}/api/sim/runs/does-not-exist`, { cookie: `${SESSION_COOKIE}=${session.value}` });
  assert.notEqual(authed.status, 401);

  const audit = await team.audit.list({ action: 'login' });
  const entry = audit.find((a) => a.actor.email === 'dev@example.com');
  assert.ok(entry, 'login audited');
  assert.deepEqual(entry.target, { kind: 'user', id: doc._id });
});

test('AUTH_ADMINS email becomes admin', async () => {
  oidc.setUser({ email: 'Boss@Example.com', name: 'Boss' });
  const res = await login();
  assert.equal(res.location, '/#/me');
  const claims = ctx.auth.verifySession(res.cookies[SESSION_COOKIE].value);
  assert.equal(claims.email, 'boss@example.com');
  assert.equal(claims.role, 'admin');
});

test('other domain is redirected with an error and gets no session', async () => {
  oidc.setUser({ email: 'mallory@evil.org', name: 'Mallory' });
  const res = await login();
  assert.equal(res.r3.status, 302);
  assert.equal(res.location, '/#/login?error=domain-not-allowed');
  assert.equal(res.cookies[SESSION_COOKIE], undefined);
  assert.equal(await team.users.getByEmail('mallory@evil.org'), null);
  // Subdomains / suffixes are not the allowed domain either.
  oidc.setUser({ email: 'x@notexample.com', name: 'X' });
  assert.equal((await login()).location, '/#/login?error=domain-not-allowed');
});

test('unverified email is rejected', async () => {
  oidc.setUser({ email: 'unverified@example.com', name: 'U', emailVerified: false });
  const res = await login();
  assert.match(res.location, /^\/#\/login\?error=/);
  assert.equal(res.cookies[SESSION_COOKIE], undefined);
  assert.equal(await team.users.getByEmail('unverified@example.com'), null);
});

test('bad state is rejected', async () => {
  const res = await login({
    editCallback: (u) => {
      // Tamper with the last character; pick a different one so the state really changes (was 'A' 1 time in 64).
      const st = u.searchParams.get('state');
      u.searchParams.set('state', `${st.slice(0, -1)}${st.endsWith('A') ? 'B' : 'A'}`);
      return u;
    },
  });
  assert.equal(res.location, '/#/login?error=invalid-state');
  assert.equal(res.cookies[SESSION_COOKIE], undefined);

  const missing = await login({ editFlowCookie: () => null });
  assert.equal(missing.location, '/#/login?error=invalid-state');
  assert.equal(missing.cookies[SESSION_COOKIE], undefined);

  // A flow cookie signed with another secret is not trusted.
  const forged = await login({
    editFlowCookie: (v) => signJwt({ ...verifyJwt(v, SECRET) }, 'attacker-secret'),
  });
  assert.equal(forged.location, '/#/login?error=invalid-state');
  assert.equal(forged.cookies[SESSION_COOKIE], undefined);
});

test('bad PKCE verifier is rejected', async () => {
  const res = await login({
    editFlowCookie: (v) => {
      const flow = verifyJwt(v, SECRET);
      return signJwt({ ...flow, verifier: randomBytes(32).toString('base64url') }, SECRET);
    },
  });
  assert.equal(res.location, '/#/login?error=login-failed');
  assert.equal(res.cookies[SESSION_COOKIE], undefined);
});

test('authorization codes are single use', async () => {
  const first = await login();
  assert.ok(first.cookies[SESSION_COOKIE]);
  // Replaying the same callback (same code, same flow cookie) fails at the token endpoint.
  const flowValue = setCookies(first.r1).airsim_oauth.value;
  const replay = await get(first.callbackUrl, { cookie: `airsim_oauth=${flowValue}` });
  assert.equal(replay.headers.get('location'), '/#/login?error=login-failed');
  assert.equal(setCookies(replay)[SESSION_COOKIE], undefined);
});

test('id_token signature, audience and issuer are verified', async () => {
  oidc.setTamper({ rogueKey: true });
  let res = await login();
  assert.equal(res.location, '/#/login?error=login-failed');
  assert.equal(res.cookies[SESSION_COOKIE], undefined);

  oidc.setTamper({ claims: { aud: 'someone-else' } });
  res = await login();
  assert.equal(res.location, '/#/login?error=login-failed');

  oidc.setTamper({ claims: { iss: 'https://evil.example' } });
  res = await login();
  assert.equal(res.location, '/#/login?error=login-failed');

  oidc.setTamper({ claims: { exp: Math.floor(Date.now() / 1000) - 3600 } });
  res = await login();
  assert.equal(res.location, '/#/login?error=login-failed');

  oidc.setTamper({ claims: { nonce: 'replayed' } });
  res = await login();
  assert.equal(res.location, '/#/login?error=login-failed');
});

test('provider error (consent denied) redirects with an error', async () => {
  oidc.setUser(null);
  const res = await login();
  assert.equal(res.location, '/#/login?error=access-denied');
  assert.equal(res.cookies[SESSION_COOKIE], undefined);
});

test('returnTo is honoured and open redirects are refused', async () => {
  let res = await login({ returnTo: '/#/runs/run-123' });
  assert.equal(res.location, '/#/runs/run-123');
  assert.ok(res.cookies[SESSION_COOKIE]);
  for (const bad of ['//evil.example/x', 'https://evil.example/', '/\\evil.example', 'javascript:alert(1)']) {
    res = await login({ returnTo: bad });
    assert.equal(res.location, '/#/me', `returnTo ${bad}`);
  }
});

test('logout clears the session cookie and is audited', async () => {
  const res = await login();
  const jwt = res.cookies[SESSION_COOKIE].value;
  const out = await fetch(`${base}/api/sim/auth/logout`, {
    method: 'POST',
    headers: { cookie: `${SESSION_COOKIE}=${jwt}`, origin: base },
  });
  assert.equal(out.status, 204);
  const cleared = setCookies(out)[SESSION_COOKIE];
  assert.ok(cleared);
  assert.equal(cleared.value, '');
  assert.match(cleared.raw, /Max-Age=0/);
  assert.match(cleared.raw, /Path=\//);
  const audit = await team.audit.list({ action: 'logout' });
  assert.ok(audit.some((a) => a.actor.email === 'dev@example.com'));

  // Cross-site logout is refused.
  const csrf = await fetch(`${base}/api/sim/auth/logout`, {
    method: 'POST',
    headers: { cookie: `${SESSION_COOKIE}=${jwt}`, origin: 'https://evil.example' },
  });
  assert.equal(csrf.status, 403);
  assert.equal((await csrf.json()).code, 'csrf');

  // Without a session it still answers 204 and clears the cookie.
  const anon = await fetch(`${base}/api/sim/auth/logout`, { method: 'POST' });
  assert.equal(anon.status, 204);
  assert.ok(setCookies(anon)[SESSION_COOKIE]);
});

test('session cookie is Secure when publicUrl is https', async () => {
  const saved = ctx.config.publicUrl;
  try {
    // Only the cookie flags are checked here; the redirect_uri would not match a real deployment.
    ctx.config.publicUrl = 'https://sim.example.com';
    const cookie = ctx.auth.sessionCookie({ id: 'u1', email: 'a@example.com', role: 'member' });
    assert.match(cookie, /; Secure/);
    const r = await get(`${base}/api/sim/auth/login`);
    assert.match(setCookies(r).airsim_oauth.raw, /; Secure/);
    assert.equal(new URL(r.headers.get('location')).searchParams.get('redirect_uri'), 'https://sim.example.com/api/sim/auth/callback');
  } finally {
    ctx.config.publicUrl = saved;
  }
});

test('fake provider token endpoint enforces client credentials and PKCE', async () => {
  const form = (o) => ({ method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });
  const r1 = await fetch(`${oidc.url}/token`, form({ grant_type: 'authorization_code', code: 'x', client_id: CLIENT_ID, client_secret: 'wrong' }));
  assert.equal(r1.status, 401);
  const r2 = await fetch(`${oidc.url}/token`, form({ grant_type: 'authorization_code', code: 'x', client_id: CLIENT_ID, client_secret: CLIENT_SECRET }));
  assert.equal(r2.status, 400);
  assert.equal((await r2.json()).error, 'invalid_grant');
  const jwks = await (await fetch(`${oidc.url}/jwks`)).json();
  assert.equal(jwks.keys.length, 1);
  assert.equal(jwks.keys[0].kty, 'RSA');
  assert.equal(jwks.keys[0].d, undefined, 'no private material published');
});

test('local mode: /login redirects to the runs page without credentials', async () => {
  const local = await listen(createAdminApp({ clientDist: '/nonexistent' }));
  try {
    const lb = `http://127.0.0.1:${local.address().port}`;
    const r = await get(`${lb}/api/sim/auth/login?returnTo=%2F%23%2Fme`);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), '/#/runs');
    assert.equal(r.headers.getSetCookie().length, 0);
    const out = await fetch(`${lb}/api/sim/auth/logout`, { method: 'POST' });
    assert.equal(out.status, 204);
  } finally {
    await close(local);
  }
});

test('parseCookies helper round-trips the flow cookie', () => {
  const v = signJwt({ a: 1 }, SECRET);
  assert.equal(parseCookies(`airsim_oauth=${v}; other=1`).airsim_oauth, v);
});
