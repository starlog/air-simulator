// Authentication and authorization core: identity resolution (local mode, session cookie,
// personal API tokens), HS256 session JWTs (node:crypto only), CSRF, role and ownership checks
// and the audit helper.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from '../errors.js';
import { SERVICE_TOKEN_RE, SERVICE_USER_PREFIX } from './service-tokens.js';

export const SESSION_COOKIE = 'airsim_session';
export const SESSION_TTL_SECONDS = 12 * 3600;
export const LOCAL_USER = Object.freeze({ id: 'local', email: 'local@localhost', name: 'local', role: 'admin' });

const PAT_RE = /^airsim_pat_[A-Za-z0-9_-]{43}$/;
const UNSAFE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function hmac(secret, data) {
  return createHmac('sha256', String(secret)).update(data).digest();
}

/**
 * Signs an HS256 JWT.
 * @param {object} payload Claims.
 * @param {string} secret HMAC secret.
 * @returns {string}
 */
export function signJwt(payload, secret) {
  const head = b64urlJson({ alg: 'HS256', typ: 'JWT' });
  const body = b64urlJson(payload);
  const sig = hmac(secret, `${head}.${body}`).toString('base64url');
  return `${head}.${body}.${sig}`;
}

/**
 * Verifies an HS256 JWT (signature, alg and exp when present).
 * @param {string} token
 * @param {string} secret
 * @param {number} [nowSec] Current time in seconds.
 * @returns {object|null} Claims or null when invalid/expired.
 */
export function verifyJwt(token, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  const [head, body, sig] = parts;
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!header || header.alg !== 'HS256' || !claims || typeof claims !== 'object') return null;
  const expected = hmac(secret, `${head}.${body}`);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  if (claims.exp !== undefined && !(Number(claims.exp) > nowSec)) return null;
  return claims;
}

/**
 * Parses a Cookie header into a name -> value map (first occurrence wins).
 * @param {string|undefined} header
 * @returns {Record<string, string>}
 */
export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const name = part.slice(0, i).trim();
    if (!name || Object.prototype.hasOwnProperty.call(out, name)) continue;
    let value = part.slice(i + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1);
    try {
      out[name] = decodeURIComponent(value);
    } catch {
      out[name] = value;
    }
  }
  return out;
}

function normEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

function toUser(doc) {
  return { id: doc._id ?? doc.id, email: doc.email, name: doc.name ?? doc.email, role: doc.role === 'admin' ? 'admin' : 'member' };
}

/**
 * Creates the auth service.
 * @param {object} ctx Application context (config, team, log).
 * @returns {{
 *   middleware: import('express').RequestHandler, requireAdmin: import('express').RequestHandler,
 *   canControlRun: (user: object, run: object) => boolean, signSession: (user: object) => string,
 *   verifySession: (jwt: string) => object|null, sessionCookie: (user: object) => string,
 *   clearSessionCookie: () => string, audit: (req: object, action: string, target: object, detail?: any) => Promise<void>,
 *   isLocal: () => boolean, secret: () => string,
 *   verifyRequest: (req: object) => Promise<object|null>
 * }}
 *   Bearer tokens: personal ('airsim_pat_…', req.user = token owner) or service ('airsim_svc_…' via
 *   ctx.serviceTokens.authenticate, req.user = { id: 'svc:<tokenId>', kind: 'service', name, role: 'member',
 *   maintainers }). verifyRequest resolves the identity without CSRF checks or side effects (forward-auth).
 */
export function createAuth(ctx = {}) {
  const fallbackSecret = randomBytes(32).toString('hex');
  const secret = () => ctx.config?.sessionSecret || fallbackSecret;
  const isLocal = () => ctx.config?.authMode !== 'google';

  function secureCookie() {
    try {
      return new URL(ctx.config?.publicUrl).protocol === 'https:';
    } catch {
      return false;
    }
  }

  function publicOrigin() {
    try {
      return new URL(ctx.config?.publicUrl).origin;
    } catch {
      return null;
    }
  }

  function signSession(user) {
    const iat = Math.floor(Date.now() / 1000);
    return signJwt({ sub: user.id, email: user.email, role: user.role, iat, exp: iat + SESSION_TTL_SECONDS }, secret());
  }

  function verifySession(jwt) {
    const claims = verifyJwt(jwt, secret());
    if (!claims || typeof claims.sub !== 'string' || !claims.sub || claims.exp === undefined) return null;
    return claims;
  }

  function cookieFlags() {
    return `Path=/; HttpOnly; SameSite=Lax${secureCookie() ? '; Secure' : ''}`;
  }

  function sessionCookie(user) {
    return `${SESSION_COOKIE}=${signSession(user)}; Max-Age=${SESSION_TTL_SECONDS}; ${cookieFlags()}`;
  }

  function clearSessionCookie() {
    return `${SESSION_COOKIE}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; ${cookieFlags()}`;
  }

  async function loadUser(id) {
    const doc = await ctx.team?.users?.get?.(id);
    return doc ? toUser(doc) : null;
  }

  async function serviceUser(raw) {
    const auth = ctx.serviceTokens?.authenticate;
    if (typeof auth !== 'function') return null;
    const user = await auth(raw);
    return user && user.kind === 'service' && typeof user.id === 'string' && user.id.startsWith(SERVICE_USER_PREFIX) ? user : null;
  }

  async function authenticate(req, res) {
    const authz = req.get('authorization');
    if (authz) {
      const m = /^Bearer\s+(\S+)\s*$/i.exec(authz);
      if (m && SERVICE_TOKEN_RE.test(m[1])) {
        const svc = await serviceUser(m[1]);
        if (!svc) throw new HttpError(401, 'unauthenticated', 'invalid or revoked service token');
        req.user = svc;
        req.authMethod = 'service-token';
        return;
      }
      if (!m || !PAT_RE.test(m[1])) throw new HttpError(401, 'unauthenticated', 'invalid authorization header');
      const tok = await ctx.team?.tokens?.findActive?.(m[1]);
      if (!tok) throw new HttpError(401, 'unauthenticated', 'invalid, revoked or expired token');
      const user = await loadUser(tok.userId);
      if (!user) throw new HttpError(401, 'unauthenticated', 'token owner no longer exists');
      req.user = user;
      req.authMethod = 'token';
      return;
    }
    const jwt = parseCookies(req.get('cookie'))[SESSION_COOKIE];
    if (!jwt) throw new HttpError(401, 'unauthenticated', 'authentication required');
    const claims = verifySession(jwt);
    if (!claims) throw new HttpError(401, 'unauthenticated', 'invalid or expired session');
    const user = await loadUser(claims.sub);
    if (!user) throw new HttpError(401, 'unauthenticated', 'session user no longer exists');
    if (UNSAFE_METHODS.has(req.method)) {
      const origin = req.get('origin');
      const expected = publicOrigin();
      if (!origin || !expected || origin !== expected) throw new HttpError(403, 'csrf', 'cross-site request rejected (Origin mismatch)');
    }
    req.user = user;
    req.authMethod = 'session';
    // Sliding renewal: re-issue when less than half of the lifetime remains.
    const remaining = Number(claims.exp) - Math.floor(Date.now() / 1000);
    if (remaining < SESSION_TTL_SECONDS / 2) res.append('Set-Cookie', sessionCookie(user));
  }

  /** Express middleware: sets req.user or answers 401/403. */
  function middleware(req, res, next) {
    if (isLocal()) {
      req.user = { ...LOCAL_USER };
      req.authMethod = 'local';
      return next();
    }
    authenticate(req, res).then(() => next(), next);
  }

  /** Express middleware: 403 forbidden unless req.user is an admin. */
  function requireAdmin(req, res, next) {
    if (req.user?.role === 'admin') return next();
    next(new HttpError(403, 'forbidden', 'admin role required'));
  }

  /**
   * Admins, the run owner, and for service-owned runs (owner.kind 'service') the token itself and the token's
   * maintainers (by e-mail) may control a run.
   */
  function canControlRun(user, run) {
    if (!user) return false;
    if (user.role === 'admin') return true;
    const owner = run?.owner;
    if (!owner || owner.id === undefined || owner.id === null) return false;
    if (owner.kind === 'service') {
      if (user.kind === 'service') return user.id === `${SERVICE_USER_PREFIX}${owner.id}`;
      const email = normEmail(user.email);
      if (!email) return false;
      const maintainers = Array.isArray(owner.maintainers) ? owner.maintainers : (ctx.serviceTokens?.maintainersOf?.(owner.id) ?? []);
      return maintainers.some((m) => normEmail(m) === email);
    }
    return owner.id === user.id;
  }

  /**
   * Resolves the identity of a request (session cookie or bearer token) without CSRF checks, cookie renewal or
   * throwing. Local mode always yields the local admin.
   * @param {object} req Express request.
   * @returns {Promise<object|null>} req.user shape or null.
   */
  async function verifyRequest(req) {
    if (isLocal()) return { ...LOCAL_USER };
    try {
      const authz = req.get('authorization');
      if (authz) {
        const m = /^Bearer\s+(\S+)\s*$/i.exec(authz);
        if (!m) return null;
        if (SERVICE_TOKEN_RE.test(m[1])) return await serviceUser(m[1]);
        if (!PAT_RE.test(m[1])) return null;
        const tok = await ctx.team?.tokens?.findActive?.(m[1]);
        return tok?.userId ? await loadUser(tok.userId) : null;
      }
      const jwt = parseCookies(req.get('cookie'))[SESSION_COOKIE];
      const claims = jwt ? verifySession(jwt) : null;
      return claims ? await loadUser(claims.sub) : null;
    } catch (err) {
      ctx.log?.warn?.({ err: err.message }, 'auth verify failed');
      return null;
    }
  }

  async function audit(req, action, target, detail) {
    const record = ctx.team?.audit?.record;
    if (typeof record !== 'function') return;
    try {
      await record({
        actor: { userId: req?.user?.id ?? null, email: req?.user?.email ?? null },
        action,
        target,
        detail,
        ip: req?.ip ?? null,
      });
    } catch (err) {
      ctx.log?.warn?.({ err: err.message, action }, 'audit record failed');
    }
  }

  return { middleware, requireAdmin, canControlRun, signSession, verifySession, sessionCookie, clearSessionCookie, audit, isLocal, secret, verifyRequest };
}
