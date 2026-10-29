// In-process fake OpenID Connect provider for tests (unit and E2E). Implements discovery,
// /authorize (auto-consents for the current user), /token (client credentials, single-use code,
// PKCE S256) and /jwks with an RSA key pair generated at start-up.
import http from 'node:http';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';

function b64urlJson(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}

function sendJson(res, status, body, headers = {}) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function newKey(kid) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };
  return { privateKey, jwk, kid };
}

/**
 * Starts the fake provider on 127.0.0.1 (random port by default).
 * @param {{ clientId: string, clientSecret: string, host?: string, port?: number }} opts
 * @returns {Promise<{
 *   issuer: string, url: string,
 *   setUser: (user: { email: string, name?: string, emailVerified?: boolean, picture?: string } | null) => void,
 *   setTamper: (tamper: { claims?: object, rogueKey?: boolean } | null) => void,
 *   stats: { discovery: number, authorize: number, token: number, jwks: number },
 *   close: () => Promise<void>
 * }>}
 */
export async function startFakeOidc({ clientId, clientSecret, host = '127.0.0.1', port = 0 } = {}) {
  const key = newKey(`k-${randomBytes(4).toString('hex')}`);
  let rogue = null; // created lazily: a key that is NOT published in /jwks
  const codes = new Map();
  const stats = { discovery: 0, authorize: 0, token: 0, jwks: 0 };
  let user = null;
  let tamper = null;
  let issuer = '';

  function signIdToken(claims) {
    const k = tamper?.rogueKey ? (rogue ||= newKey(key.kid)) : key;
    const head = b64urlJson({ alg: 'RS256', typ: 'JWT', kid: k.kid });
    const body = b64urlJson(claims);
    const sig = cryptoSign('RSA-SHA256', Buffer.from(`${head}.${body}`), k.privateKey).toString('base64url');
    return `${head}.${body}.${sig}`;
  }

  function redirectTo(res, target, params) {
    const u = new URL(target);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) u.searchParams.set(k, v);
    res.writeHead(302, { location: u.toString(), 'cache-control': 'no-store' });
    res.end();
  }

  function handleAuthorize(url, res) {
    stats.authorize += 1;
    const q = url.searchParams;
    const redirectUri = q.get('redirect_uri');
    if (q.get('client_id') !== clientId) return sendJson(res, 400, { error: 'invalid_client' });
    let parsed;
    try {
      parsed = new URL(redirectUri);
    } catch {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'bad redirect_uri' });
    }
    const state = q.get('state');
    if (q.get('response_type') !== 'code') return redirectTo(res, parsed, { error: 'unsupported_response_type', state });
    if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) {
      return redirectTo(res, parsed, { error: 'invalid_request', error_description: 'PKCE S256 required', state });
    }
    const scopes = String(q.get('scope') || '').split(/\s+/);
    if (!scopes.includes('openid')) return redirectTo(res, parsed, { error: 'invalid_scope', state });
    if (!user) return redirectTo(res, parsed, { error: 'access_denied', state });
    const code = randomBytes(24).toString('base64url');
    codes.set(code, {
      redirectUri,
      challenge: q.get('code_challenge'),
      nonce: q.get('nonce') ?? undefined,
      user: { ...user },
      expiresAt: Date.now() + 60_000,
    });
    return redirectTo(res, parsed, { code, state });
  }

  async function handleToken(req, res) {
    stats.token += 1;
    const form = new URLSearchParams(await readBody(req));
    let id = form.get('client_id');
    let secret = form.get('client_secret');
    const basic = /^Basic\s+(\S+)$/i.exec(req.headers.authorization || '');
    if (basic) {
      const [u, p] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
      id = decodeURIComponent(u ?? '');
      secret = decodeURIComponent(p ?? '');
    }
    if (id !== clientId || secret !== clientSecret) return sendJson(res, 401, { error: 'invalid_client' });
    if (form.get('grant_type') !== 'authorization_code') return sendJson(res, 400, { error: 'unsupported_grant_type' });
    const code = form.get('code');
    const entry = code ? codes.get(code) : null;
    if (code) codes.delete(code); // single use
    if (!entry || entry.expiresAt < Date.now()) return sendJson(res, 400, { error: 'invalid_grant', error_description: 'unknown code' });
    if (form.get('redirect_uri') !== entry.redirectUri) {
      return sendJson(res, 400, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
    }
    const verifier = form.get('code_verifier') || '';
    const computed = createHash('sha256').update(verifier).digest('base64url');
    if (!verifier || computed !== entry.challenge) {
      return sendJson(res, 400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
    }
    const now = Math.floor(Date.now() / 1000);
    const u = entry.user;
    const claims = {
      iss: issuer,
      aud: clientId,
      azp: clientId,
      sub: `fake-${createHash('sha256').update(String(u.email).toLowerCase()).digest('hex').slice(0, 20)}`,
      email: u.email,
      email_verified: u.emailVerified ?? true,
      name: u.name ?? u.email,
      ...(u.picture ? { picture: u.picture } : {}),
      iat: now,
      exp: now + 3600,
      ...(entry.nonce !== undefined ? { nonce: entry.nonce } : {}),
      ...(tamper?.claims || {}),
    };
    return sendJson(res, 200, {
      access_token: randomBytes(24).toString('base64url'),
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'openid email profile',
      id_token: signIdToken(claims),
    });
  }

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, issuer || 'http://localhost');
    Promise.resolve()
      .then(() => {
        if (req.method === 'GET' && url.pathname === '/.well-known/openid-configuration') {
          stats.discovery += 1;
          return sendJson(res, 200, {
            issuer,
            authorization_endpoint: `${issuer}/authorize`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
            response_types_supported: ['code'],
            subject_types_supported: ['public'],
            id_token_signing_alg_values_supported: ['RS256'],
            scopes_supported: ['openid', 'email', 'profile'],
            token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
            code_challenge_methods_supported: ['S256'],
            claims_supported: ['iss', 'aud', 'sub', 'email', 'email_verified', 'name', 'picture', 'iat', 'exp', 'nonce'],
          });
        }
        if (req.method === 'GET' && url.pathname === '/authorize') return handleAuthorize(url, res);
        if (req.method === 'POST' && url.pathname === '/token') return handleToken(req, res);
        if (req.method === 'GET' && url.pathname === '/jwks') {
          stats.jwks += 1;
          return sendJson(res, 200, { keys: [key.jwk] });
        }
        return sendJson(res, 404, { error: 'not_found' });
      })
      .catch((err) => {
        if (!res.headersSent) sendJson(res, 500, { error: 'server_error', error_description: err.message });
        else res.destroy();
      });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address();
  const hostPart = addr.family === 'IPv6' ? `[${addr.address}]` : addr.address;
  issuer = `http://${hostPart}:${addr.port}`;

  return {
    issuer,
    url: issuer,
    stats,
    /** Sets the account that /authorize logs in (null = the user denies consent). */
    setUser(next) {
      user = next ? { email: next.email, name: next.name, emailVerified: next.emailVerified ?? true, picture: next.picture } : null;
    },
    /** Test hook: override id_token claims and/or sign with a key that is not in /jwks. */
    setTamper(next) {
      tamper = next || null;
    },
    close() {
      return new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
