// Helpers for team-mode (AUTH_MODE=google) end-to-end tests (run only with AIRSIM_E2E=1).
// Starts the in-process fake OIDC provider plus a Protocol Server stack configured for it,
// and drives the browser login flow with plain fetch (redirect: 'manual').
import net from 'node:net';
import { startStack } from './helpers.js';
import { startFakeOidc } from '../helpers/fake-oidc.js';

const CLIENT_ID = 'airsim-e2e-client';
const CLIENT_SECRET = 'airsim-e2e-secret';
const TERMINAL = new Set(['stopped', 'failed']);

/** Finds a free TCP port on 127.0.0.1 (the admin port must be known before start for publicUrl). */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

/** Returns the value of cookie `name` from a fetch Response's Set-Cookie headers ('' when cleared). */
function setCookieValue(res, name) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  let value = null;
  for (const line of list) {
    const first = line.split(';')[0];
    const i = first.indexOf('=');
    if (i < 0 || first.slice(0, i).trim() !== name) continue;
    value = first.slice(i + 1).trim();
  }
  return value;
}

/**
 * Starts a google-mode stack backed by the fake OIDC provider.
 * @param {{ admins?: string[], domains?: string[], overrides?: object }} [opts]
 * @returns {Promise<{
 *   stack: object, oidc: object, publicUrl: string, origin: string,
 *   login: (email: string, opts?: { name?: string, tokenName?: string }) => Promise<{ cookie: string|null, token: string|null,
 *     tokenId: string|null, user: object|null, location: string|null }>,
 *   loginSession: (email: string, opts?: { name?: string }) => Promise<{ cookie: string|null, location: string|null }>,
 *   as: (token: string) => (path: string, opts?: object) => Promise<{ status: number, body: any, headers: Headers }>,
 *   withCookie: (cookie: string) => (path: string, opts?: object) => Promise<{ status: number, body: any, headers: Headers }>,
 *   waitForStatus: (api: Function, runId: string, statuses: string|string[], timeoutMs?: number) => Promise<object>,
 *   stop: () => Promise<void>
 * }>}
 */
export async function startTeamStack({ admins = ['admin@team.test'], domains = ['team.test'], overrides = {} } = {}) {
  const oidc = await startFakeOidc({ clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  const port = overrides.port ?? await freePort();
  const publicUrl = `http://127.0.0.1:${port}`;
  const origin = new URL(publicUrl).origin;
  let stack;
  try {
    stack = await startStack({
      authMode: 'google',
      publicUrl,
      oidcIssuer: oidc.issuer,
      oidcClientId: CLIENT_ID,
      oidcClientSecret: CLIENT_SECRET,
      authAllowedDomains: domains,
      authAdmins: admins,
      sessionSecret: 'e2e',
      ...overrides,
      port,
    });
  } catch (err) {
    await oidc.close();
    throw err;
  }
  const base = stack.adminUrl;

  /** API caller with extra headers (always JSON bodies). */
  function caller(extraHeaders) {
    return (path, opts = {}) => stack.api(path, { ...opts, headers: { ...extraHeaders, ...(opts.headers || {}) } });
  }

  /** Bearer-token API caller. */
  const as = (token) => caller({ authorization: `Bearer ${token}` });
  /** Cookie-session API caller (sends the Origin header required for unsafe methods). */
  const withCookie = (cookie) => caller({ cookie: `airsim_session=${cookie}`, origin });

  /**
   * Drives /api/sim/auth/login -> fake /authorize -> /api/sim/auth/callback.
   * Returns the airsim_session cookie value (null when the login was refused) and the final redirect.
   */
  async function loginSession(email, { name } = {}) {
    oidc.setUser({ email, name: name ?? email.split('@')[0] });
    const r1 = await fetch(`${base}/api/sim/auth/login`, { redirect: 'manual' });
    if (r1.status !== 302) throw new Error(`login: expected 302, got ${r1.status}: ${await r1.text()}`);
    const flow = setCookieValue(r1, 'airsim_oauth');
    if (!flow) throw new Error('login: no airsim_oauth cookie');
    const r2 = await fetch(r1.headers.get('location'), { redirect: 'manual' });
    if (r2.status !== 302) throw new Error(`authorize: expected 302, got ${r2.status}: ${await r2.text()}`);
    const callback = r2.headers.get('location');
    if (!callback.startsWith(`${publicUrl}/api/sim/auth/callback`)) throw new Error(`authorize: unexpected redirect ${callback}`);
    const r3 = await fetch(callback, { redirect: 'manual', headers: { cookie: `airsim_oauth=${flow}` } });
    if (r3.status !== 302) throw new Error(`callback: expected 302, got ${r3.status}: ${await r3.text()}`);
    const cookie = setCookieValue(r3, 'airsim_session');
    return { cookie: cookie || null, location: r3.headers.get('location') };
  }

  /** Logs in through OIDC and creates a personal API token with the session cookie. */
  async function login(email, { name, tokenName = 'e2e' } = {}) {
    const { cookie, location } = await loginSession(email, { name });
    if (!cookie) return { cookie: null, token: null, tokenId: null, user: null, location };
    const api = withCookie(cookie);
    const t = await api('/api/sim/me/tokens', { method: 'POST', body: { name: tokenName } });
    if (t.status !== 201) throw new Error(`token create: ${t.status} ${JSON.stringify(t.body)}`);
    const me = await api('/api/sim/me');
    if (me.status !== 200) throw new Error(`me: ${me.status} ${JSON.stringify(me.body)}`);
    return { cookie, token: t.body.token, tokenId: t.body.id, user: me.body.user, location };
  }

  /** Polls GET /api/sim/runs/:id through `api` until the status is one of `statuses`. */
  async function waitForStatus(api, runId, statuses, timeoutMs = 120000) {
    const want = Array.isArray(statuses) ? statuses : [statuses];
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      const r = await api(`/api/sim/runs/${runId}`);
      last = r.body;
      if (want.includes(last?.status)) return last;
      if (TERMINAL.has(last?.status) && !want.includes(last.status)) {
        throw new Error(`run ${runId} ended as ${last.status}: ${JSON.stringify(last.error)}`);
      }
      await new Promise((r2) => setTimeout(r2, 500));
    }
    throw new Error(`timeout waiting for ${want.join('|')} on ${runId}; last=${last?.status ?? JSON.stringify(last)}`);
  }

  let stopped = false;
  /** Stops every non-terminal run (as an admin), then the stack and the fake provider. */
  async function stop() {
    if (stopped) return;
    stopped = true;
    try {
      const { token } = await login(admins[0], { tokenName: 'e2e-cleanup' });
      if (token) {
        const admin = as(token);
        const list = await admin('/api/sim/runs?owner=all&limit=200');
        for (const r of list.body?.items || []) {
          if (TERMINAL.has(r.status)) continue;
          try { await admin(`/api/sim/runs/${r.runId}/stop`, { method: 'POST', body: {} }); } catch { /* ignore */ }
        }
      }
    } catch {
      // fall back to the controller directly
      try {
        const { items } = await stack.server.ctx.store.runs.list({ limit: 200 });
        for (const r of items || []) {
          if (!TERMINAL.has(r.status)) await stack.server.ctx.controller.stopRun(r._id).catch(() => {});
        }
      } catch { /* ignore */ }
    }
    try {
      await stack.stop();
    } finally {
      await oidc.close();
    }
  }

  return { stack, oidc, publicUrl, origin, login, loginSession, as, withCookie, waitForStatus, stop };
}
