// Service tokens (sim_tokens with userId null, kind 'service') for CI / shared automation (M3 §S9).
import { HttpError } from '../errors.js';

/** Raw service token format. */
export const SERVICE_TOKEN_RE = /^airsim_svc_[A-Za-z0-9_-]{43}$/;
/** Prefix of req.user.id for service-token requests ('svc:<tokenId>'). */
export const SERVICE_USER_PREFIX = 'svc:';

const MAX_NAME = 100;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

const notAvailable = () => new HttpError(501, 'not-implemented', 'service tokens are not available (no team store)');

function normEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

/**
 * Returns the token id of a service-token request user ('svc:<tokenId>'), else null.
 * @param {object|null|undefined} user
 * @returns {string|null}
 */
export function serviceTokenIdOf(user) {
  if (!user || user.kind !== 'service' || typeof user.id !== 'string' || !user.id.startsWith(SERVICE_USER_PREFIX)) return null;
  return user.id.slice(SERVICE_USER_PREFIX.length) || null;
}

function toItem(doc) {
  return {
    id: doc._id,
    name: doc.name,
    maintainers: doc.maintainers ?? [],
    createdAt: doc.createdAt ?? null,
    createdBy: doc.createdBy ?? null,
    lastUsedAt: doc.lastUsedAt ?? null,
    revokedAt: doc.revokedAt ?? null,
  };
}

/**
 * Creates the service token service.
 * @param {object} ctx Application context (team, db, config.serviceMaxRuns).
 * @returns {{
 *   list: () => Promise<{ items: Array<{ id: string, name: string, maintainers: string[], createdAt: Date,
 *     lastUsedAt: Date|null, revokedAt: Date|null }> }>,
 *   create: (input: { name: string, maintainers: string[] }, actor: object) => Promise<{ id: string, name: string,
 *     maintainers: string[], token: string }>,
 *   revoke: (id: string, actor: object) => Promise<void>,
 *   authenticate: (rawToken: string) => Promise<{ id: string, kind: 'service', name: string, role: 'member',
 *     maintainers: string[] } | null>,
 *   maintainersOf: (tokenId: string) => string[]|null,
 *   ready: () => Promise<void>
 * }}
 *   authenticate returns req.user for a valid token (id 'svc:<tokenId>') or null. maintainersOf is a synchronous
 *   lookup (in-memory cache of every service token, revoked included) used by canControlRun; ready() resolves once
 *   the cache has been loaded from the store.
 */
export function createServiceTokens(ctx) {
  const tokens = () => {
    const t = ctx.team?.tokens;
    return typeof t?.createService === 'function' ? t : null;
  };
  /** tokenId -> { name, maintainers } for every known service token. */
  const cache = new Map();
  const remember = (doc) => {
    if (doc?._id) cache.set(doc._id, { name: doc.name, maintainers: doc.maintainers ?? [] });
  };

  async function load() {
    const t = tokens();
    if (!t) return;
    for (const doc of await t.listService()) remember(doc);
  }
  // Warm the cache in the background (the team store may not be connected yet; failures are retried by ready()).
  let loading = Promise.resolve().then(load).catch((err) => {
    loading = null;
    ctx.log?.warn?.({ err: err?.message }, 'service token cache warm-up failed');
  });

  async function ready() {
    if (!loading) loading = load().catch(() => { loading = null; });
    await loading;
  }

  async function list() {
    const t = tokens();
    if (!t) throw notAvailable();
    const docs = await t.listService();
    for (const doc of docs) remember(doc);
    return { items: docs.map(toItem) };
  }

  async function create(input, actor) {
    const t = tokens();
    if (!t) throw notAvailable();
    const body = input && typeof input === 'object' ? input : {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) throw new HttpError(400, 'bad_request', 'name is required');
    if (name.length > MAX_NAME) throw new HttpError(400, 'bad_request', `name must be at most ${MAX_NAME} characters`);
    const raw = body.maintainers ?? [];
    if (!Array.isArray(raw) || raw.some((m) => typeof m !== 'string' || !EMAIL_RE.test(m.trim()))) {
      throw new HttpError(400, 'bad_request', 'maintainers must be an array of e-mail addresses');
    }
    const maintainers = [...new Set(raw.map(normEmail))];
    const createdBy = actor ? { userId: actor.id ?? null, email: actor.email ?? null } : null;
    const { doc, token } = await t.createService({ name, maintainers, createdBy });
    remember(doc);
    return { id: doc._id, name: doc.name, maintainers: doc.maintainers, token };
  }

  async function revoke(id, actor) {
    const t = tokens();
    if (!t) throw notAvailable();
    const doc = typeof id === 'string' && id ? await t.getService(id) : null;
    if (!doc) throw new HttpError(404, 'token-not-found', `service token ${id} not found`);
    // Revoking twice is a no-op; the cache keeps the maintainers so they can still control the token's runs.
    if (!doc.revokedAt) await t.revokeService(id);
  }

  async function authenticate(rawToken) {
    if (typeof rawToken !== 'string' || !SERVICE_TOKEN_RE.test(rawToken)) return null;
    const t = tokens();
    if (!t || typeof t.findActive !== 'function') return null;
    const doc = await t.findActive(rawToken);
    if (!doc || doc.kind !== 'service') return null;
    remember(doc);
    return {
      id: `${SERVICE_USER_PREFIX}${doc._id}`,
      kind: 'service',
      name: doc.name,
      role: 'member',
      maintainers: doc.maintainers ?? [],
    };
  }

  function maintainersOf(tokenId) {
    return cache.get(tokenId)?.maintainers ?? null;
  }

  return { list, create, revoke, authenticate, maintainersOf, ready };
}
