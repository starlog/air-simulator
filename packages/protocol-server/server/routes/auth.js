// OIDC login (authorization code + PKCE S256), callback (RS256 id_token verification with
// node:crypto against the provider's JWKS), logout and the local-mode shortcut.
import { createHash, createPublicKey, randomBytes, timingSafeEqual, verify as cryptoVerify } from 'node:crypto';
import { Router } from 'express';
import { createAuth, parseCookies, signJwt, verifyJwt, SESSION_COOKIE } from '../auth/index.js';
import { HttpError } from '../errors.js';

export const OAUTH_COOKIE = 'airsim_oauth';
const OAUTH_TTL_SECONDS = 600;
const OAUTH_COOKIE_PATH = '/api/sim/auth';
const DEFAULT_RETURN_TO = '/#/me';
const LOCAL_LANDING = '/#/runs';
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const JWKS_TTL_MS = 60 * 60 * 1000;
const JWKS_REFRESH_MIN_MS = 10 * 1000;
const FETCH_TIMEOUT_MS = 10 * 1000;
const CLOCK_SKEW_SECONDS = 60;

function b64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

function sha256(data) {
  return createHash('sha256').update(data).digest();
}

/** Constant-time string comparison (hashing first so lengths never leak or throw). */
function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return timingSafeEqual(sha256(a), sha256(b)) && a.length === b.length;
}

/**
 * Accepts only same-origin relative paths ('/...'), rejecting protocol-relative and
 * backslash tricks that browsers would treat as another origin.
 * @param {unknown} value
 * @returns {string|null}
 */
export function sanitizeReturnTo(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.startsWith('/\\')) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(value)) return null;
  return value;
}

function loginErrorUrl(code) {
  return `/#/login?error=${encodeURIComponent(code)}`;
}

/** Thrown inside the callback flow; turns into a redirect to the login page. */
class LoginError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

/**
 * Creates the OIDC login/callback/logout router. Mounted at /api/sim/auth.
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createAuthRouter(ctx) {
  const router = Router({ mergeParams: true });
  const auth = () => {
    if (!ctx.auth) ctx.auth = createAuth(ctx);
    return ctx.auth;
  };
  const cfg = () => ctx.config || {};
  const isGoogle = () => cfg().authMode === 'google';
  const doFetch = (...args) => (ctx.fetch || globalThis.fetch)(...args);
  const secret = () => {
    const a = auth();
    return typeof a.secret === 'function' ? a.secret() : cfg().sessionSecret;
  };

  function publicBase() {
    return String(cfg().publicUrl || 'http://localhost:4300').replace(/\/+$/, '');
  }

  function publicOrigin() {
    try {
      return new URL(cfg().publicUrl).origin;
    } catch {
      return null;
    }
  }

  function redirectUri() {
    return `${publicBase()}/api/sim/auth/callback`;
  }

  function secureFlag() {
    try {
      return new URL(cfg().publicUrl).protocol === 'https:' ? '; Secure' : '';
    } catch {
      return '';
    }
  }

  function oauthCookie(value) {
    return `${OAUTH_COOKIE}=${value}; Max-Age=${OAUTH_TTL_SECONDS}; Path=${OAUTH_COOKIE_PATH}; HttpOnly; SameSite=Lax${secureFlag()}`;
  }

  function clearOauthCookie() {
    return `${OAUTH_COOKIE}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=${OAUTH_COOKIE_PATH}; HttpOnly; SameSite=Lax${secureFlag()}`;
  }

  // ---- discovery + JWKS (cached per issuer / jwks_uri) ----

  let discoveryCache = null; // { issuer, at, promise }
  let jwksCache = null; // { uri, at, keys }

  async function fetchJson(url, init = {}) {
    const res = await doFetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { ok: res.ok, status: res.status, body };
  }

  async function loadDiscovery() {
    const issuer = String(cfg().oidcIssuer || 'https://accounts.google.com').replace(/\/+$/, '');
    const now = Date.now();
    if (discoveryCache && discoveryCache.issuer === issuer && now - discoveryCache.at < DISCOVERY_TTL_MS) {
      return discoveryCache.promise;
    }
    const promise = (async () => {
      const { ok, status, body } = await fetchJson(`${issuer}/.well-known/openid-configuration`);
      if (!ok || !body || typeof body !== 'object') throw new Error(`OIDC discovery failed (HTTP ${status})`);
      for (const k of ['issuer', 'authorization_endpoint', 'token_endpoint', 'jwks_uri']) {
        if (typeof body[k] !== 'string' || !body[k]) throw new Error(`OIDC discovery document lacks ${k}`);
      }
      return body;
    })();
    discoveryCache = { issuer, at: now, promise };
    promise.catch(() => {
      if (discoveryCache?.promise === promise) discoveryCache = null;
    });
    return promise;
  }

  async function fetchJwks(uri) {
    const { ok, status, body } = await fetchJson(uri);
    if (!ok || !body || !Array.isArray(body.keys)) throw new Error(`JWKS fetch failed (HTTP ${status})`);
    jwksCache = { uri, at: Date.now(), keys: body.keys };
    return body.keys;
  }

  function pickKey(keys, kid) {
    const rsa = keys.filter((k) => k && k.kty === 'RSA' && (!k.use || k.use === 'sig') && (!k.alg || k.alg === 'RS256'));
    if (kid !== undefined) return rsa.find((k) => k.kid === kid) || null;
    return rsa.length === 1 ? rsa[0] : null;
  }

  async function signingKey(uri, kid) {
    const fresh = jwksCache && jwksCache.uri === uri && Date.now() - jwksCache.at < JWKS_TTL_MS;
    let keys = fresh ? jwksCache.keys : await fetchJwks(uri);
    let jwk = pickKey(keys, kid);
    // Unknown kid: the provider may have rotated keys; refetch (rate limited).
    if (!jwk && fresh && Date.now() - jwksCache.at >= JWKS_REFRESH_MIN_MS) {
      keys = await fetchJwks(uri);
      jwk = pickKey(keys, kid);
    }
    if (!jwk) throw new LoginError('login-failed', 'no matching signing key in JWKS');
    return createPublicKey({ key: { kty: jwk.kty, n: jwk.n, e: jwk.e }, format: 'jwk' });
  }

  /**
   * Verifies an RS256 id_token and returns its claims. Claims are only read after the
   * signature has been verified.
   */
  async function verifyIdToken(idToken, discovery, nonce) {
    if (typeof idToken !== 'string') throw new LoginError('login-failed', 'token response lacks id_token');
    const parts = idToken.split('.');
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) {
      throw new LoginError('login-failed', 'malformed id_token');
    }
    let header;
    try {
      header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    } catch {
      throw new LoginError('login-failed', 'malformed id_token header');
    }
    if (!header || header.alg !== 'RS256') throw new LoginError('login-failed', 'unsupported id_token alg');
    const key = await signingKey(discovery.jwks_uri, header.kid);
    const valid = cryptoVerify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    if (!valid) throw new LoginError('login-failed', 'invalid id_token signature');

    let claims;
    try {
      claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    } catch {
      throw new LoginError('login-failed', 'malformed id_token payload');
    }
    if (!claims || typeof claims !== 'object') throw new LoginError('login-failed', 'malformed id_token payload');

    const issuers = [discovery.issuer];
    // Google documents both forms for the iss claim.
    if (discovery.issuer === 'https://accounts.google.com') issuers.push('accounts.google.com');
    if (!issuers.includes(claims.iss)) throw new LoginError('login-failed', 'id_token issuer mismatch');

    const clientId = cfg().oidcClientId;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!clientId || !aud.includes(clientId)) throw new LoginError('login-failed', 'id_token audience mismatch');
    if (aud.length > 1 && claims.azp !== clientId) throw new LoginError('login-failed', 'id_token azp mismatch');

    const now = Math.floor(Date.now() / 1000);
    if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SECONDS <= now) {
      throw new LoginError('login-failed', 'id_token expired');
    }
    if (claims.iat !== undefined && (typeof claims.iat !== 'number' || claims.iat - CLOCK_SKEW_SECONDS > now)) {
      throw new LoginError('login-failed', 'id_token issued in the future');
    }
    if (claims.nonce !== undefined || nonce) {
      if (!safeEqual(claims.nonce, nonce)) throw new LoginError('login-failed', 'id_token nonce mismatch');
    }
    if (typeof claims.email !== 'string' || !claims.email.includes('@')) {
      throw new LoginError('login-failed', 'id_token lacks email');
    }
    if (claims.email_verified !== true) throw new LoginError('email-not-verified', 'email address is not verified');
    return claims;
  }

  // ---- routes ----

  router.get('/login', async (req, res, next) => {
    try {
      if (!isGoogle()) return res.redirect(302, LOCAL_LANDING);
      const discovery = await loadDiscovery();
      const state = b64url(randomBytes(32));
      const verifier = b64url(randomBytes(32));
      const nonce = b64url(randomBytes(16));
      const challenge = b64url(sha256(verifier));
      const returnTo = sanitizeReturnTo(req.query.returnTo) || DEFAULT_RETURN_TO;
      const now = Math.floor(Date.now() / 1000);
      const flow = signJwt({ state, verifier, nonce, returnTo, iat: now, exp: now + OAUTH_TTL_SECONDS }, secret());

      const url = new URL(discovery.authorization_endpoint);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', cfg().oidcClientId);
      url.searchParams.set('redirect_uri', redirectUri());
      url.searchParams.set('scope', 'openid email profile');
      url.searchParams.set('state', state);
      url.searchParams.set('nonce', nonce);
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('code_challenge_method', 'S256');

      res.set('Cache-Control', 'no-store');
      res.append('Set-Cookie', oauthCookie(flow));
      res.redirect(302, url.toString());
    } catch (err) {
      ctx.log?.error?.({ err: err.message }, 'OIDC login failed');
      next(err instanceof HttpError ? err : new HttpError(502, 'oidc-unavailable', 'identity provider unavailable'));
    }
  });

  router.get('/callback', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!isGoogle()) return res.redirect(302, LOCAL_LANDING);
    // The flow cookie is single use: always clear it.
    res.append('Set-Cookie', clearOauthCookie());
    try {
      const flow = verifyJwt(parseCookies(req.get('cookie'))[OAUTH_COOKIE], secret());
      if (!flow || typeof flow.state !== 'string' || typeof flow.verifier !== 'string') {
        throw new LoginError('invalid-state', 'missing or expired login flow');
      }
      if (!safeEqual(String(req.query.state ?? ''), flow.state)) throw new LoginError('invalid-state', 'state mismatch');
      if (req.query.error) throw new LoginError('access-denied', `provider returned ${String(req.query.error)}`);
      const code = req.query.code;
      if (typeof code !== 'string' || !code) throw new LoginError('login-failed', 'missing authorization code');

      const discovery = await loadDiscovery();
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri(),
        client_id: cfg().oidcClientId ?? '',
        client_secret: cfg().oidcClientSecret ?? '',
        code_verifier: flow.verifier,
      });
      const tok = await fetchJson(discovery.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: form.toString(),
      });
      if (!tok.ok || !tok.body) {
        throw new LoginError('login-failed', `token endpoint answered HTTP ${tok.status}${tok.body?.error ? ` (${tok.body.error})` : ''}`);
      }
      const claims = await verifyIdToken(tok.body.id_token, discovery, flow.nonce);

      const email = claims.email.trim().toLowerCase();
      const domain = email.slice(email.lastIndexOf('@') + 1);
      const allowed = (cfg().authAllowedDomains || []).map((d) => String(d).trim().toLowerCase());
      if (!allowed.includes(domain)) throw new LoginError('domain-not-allowed', `domain ${domain} is not allowed`);

      if (!ctx.team?.users?.upsertLogin) throw new Error('team store unavailable');
      const doc = await ctx.team.users.upsertLogin({
        email,
        name: typeof claims.name === 'string' && claims.name ? claims.name : email,
        picture: typeof claims.picture === 'string' ? claims.picture : undefined,
        adminEmails: (cfg().authAdmins || []).map((e) => String(e).trim().toLowerCase()),
      });
      const user = { id: doc._id, email: doc.email, name: doc.name ?? doc.email, role: doc.role === 'admin' ? 'admin' : 'member' };
      req.user = user;
      await auth().audit(req, 'login', { kind: 'user', id: user.id }, { method: 'oidc' });
      res.append('Set-Cookie', auth().sessionCookie(user));
      res.redirect(302, sanitizeReturnTo(flow.returnTo) || DEFAULT_RETURN_TO);
    } catch (err) {
      const code = err instanceof LoginError ? err.code : 'login-failed';
      ctx.log?.warn?.({ err: err.message, code }, 'OIDC login rejected');
      res.redirect(302, loginErrorUrl(code));
    }
  });

  // Forward-auth for reverse proxies (M3 §S9): 204 + x-airsim-user when the session cookie or bearer token is
  // valid, else 401. Public and read-only (no CSRF check, no cookie renewal).
  router.get('/verify', async (req, res, next) => {
    try {
      const a = auth();
      const user = typeof a.verifyRequest === 'function' ? await a.verifyRequest(req) : null;
      res.set('Cache-Control', 'no-store');
      if (!user) throw new HttpError(401, 'unauthenticated', 'authentication required');
      // Service tokens have no e-mail: their user id ('svc:<tokenId>') identifies them.
      res.set('x-airsim-user', String(user.email || user.id));
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', async (req, res, next) => {
    try {
      const a = auth();
      if (isGoogle()) {
        // Reject cross-site logout attempts when the browser tells us the origin.
        const origin = req.get('origin');
        if (origin && origin !== publicOrigin()) throw new HttpError(403, 'csrf', 'cross-site request rejected (Origin mismatch)');
        const claims = a.verifySession(parseCookies(req.get('cookie'))[SESSION_COOKIE]);
        if (claims) {
          req.user = { id: claims.sub, email: claims.email ?? null, role: claims.role };
          await a.audit(req, 'logout', { kind: 'user', id: claims.sub });
        }
      }
      res.set('Cache-Control', 'no-store');
      res.append('Set-Cookie', a.clearSessionCookie());
      res.status(204).end();
    } catch (err) {
      next(err);
    }
  });

  return router;
}
