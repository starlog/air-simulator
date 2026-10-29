// Server-side compat registry (collection compat_rules) (M3 §S4, FR-2-C, AC-P1-2).
//
// Registry rules map a server release range to the protocol version it implements, like config `compat:` rules,
// but live in the Protocol Server DB so that a run config does not have to carry them. prepare.js and
// meta-verify.js append rulesFor() after the config rules (config rules first: on a tie the config rule wins).
import { randomUUID } from 'node:crypto';
import semver from 'semver';
import { normalizeVersion } from '@airsim/shared/semver';
import { HttpError } from '../errors.js';

export const COMPAT_COLLECTION = 'compat_rules';

/** Writable fields of a rule. */
const FIELDS = ['serverName', 'releaseRange', 'protocol', 'protocolVersion', 'note'];
/** Server-managed fields: ignored when a client echoes a stored rule back. */
const READ_ONLY = new Set(['_id', 'id', 'source', 'createdAt', 'updatedAt', 'createdBy']);

/**
 * @typedef {object} CompatRule
 * @property {string} _id
 * @property {string} serverName
 * @property {string} releaseRange
 * @property {string} protocol
 * @property {string} protocolVersion
 * @property {string} [note]
 * @property {'registry'} source
 * @property {Date} createdAt
 * @property {Date} updatedAt
 * @property {string} createdBy
 */

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const lower = (s) => String(s ?? '').toLowerCase();

/** Identity recorded in createdBy (email, or the user id for principals without an email such as service tokens). */
export function actorOf(user) {
  return user?.email || user?.id || null;
}

/** Whether `user` may modify / delete `rule` (admins, or the member that created it). */
export function canModifyRule(user, rule) {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const who = [user.email, user.id].filter(Boolean);
  return !!rule?.createdBy && who.includes(rule.createdBy);
}

/** Whether two semver ranges overlap (includePrerelease, like the resolver). */
export function rangesOverlap(a, b) {
  try {
    return semver.intersects(a, b, { includePrerelease: true });
  } catch {
    return false;
  }
}

/**
 * Validates a complete rule input; returns the normalized writable fields.
 * @throws {HttpError} 400 invalid-request with `errors: [{ path, message }]`.
 */
export function validateRule(input) {
  const errors = [];
  if (!isObj(input)) throw new HttpError(400, 'invalid-request', 'compat rule must be an object', { errors: [{ path: '', message: 'expected an object' }] });
  for (const key of Object.keys(input)) {
    if (!FIELDS.includes(key) && !READ_ONLY.has(key)) errors.push({ path: key, message: `unknown field "${key}"` });
  }
  const str = (key) => {
    const v = input[key];
    if (typeof v !== 'string' || !v.trim()) {
      errors.push({ path: key, message: `${key} must be a non-empty string` });
      return undefined;
    }
    return v.trim();
  };
  const serverName = str('serverName');
  const protocol = str('protocol');
  const releaseRange = str('releaseRange');
  if (releaseRange !== undefined && semver.validRange(releaseRange, { includePrerelease: true }) === null) {
    errors.push({ path: 'releaseRange', message: `releaseRange "${releaseRange}" is not a valid semver range` });
  }
  let protocolVersion = str('protocolVersion');
  if (protocolVersion !== undefined) {
    const n = normalizeVersion(protocolVersion);
    if (!n) errors.push({ path: 'protocolVersion', message: `protocolVersion "${protocolVersion}" is not a semver version` });
    else protocolVersion = n;
  }
  let note;
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string') errors.push({ path: 'note', message: 'note must be a string' });
    else if (input.note.trim()) note = input.note.trim();
  }
  if (errors.length) {
    throw new HttpError(400, 'invalid-request', `invalid compat rule: ${errors.map((e) => `${e.path || '(root)'}: ${e.message}`).join('; ')}`, { errors });
  }
  return { serverName, releaseRange, protocol, protocolVersion, ...(note !== undefined && { note }) };
}

/** Converts a stored registry rule to the resolver format used by resolveSupportedVersion (see compatRules()). */
export function toResolverRule(rule) {
  return {
    serverName: rule.serverName,
    protocol: rule.protocol,
    range: rule.releaseRange,
    supportedVersion: rule.protocolVersion,
    source: 'registry',
    id: rule._id,
  };
}

/**
 * Creates the compat registry.
 * @param {object} ctx Application context (db, log).
 * @returns {{
 *   list: (filter?: { serverName?: string, protocol?: string }) => Promise<{ items: CompatRule[] }>,
 *   get: (id: string) => Promise<CompatRule|null>,
 *   create: (input: object, user: object) => Promise<{ rule: CompatRule, warnings: Array<{ code: 'compat-overlap', ruleIds: string[] }> }>,
 *   update: (id: string, input: object, user: object) => Promise<{ rule: CompatRule, warnings: Array<{ code: 'compat-overlap', ruleIds: string[] }> }>,
 *   remove: (id: string, user: object) => Promise<CompatRule>,
 *   rulesFor: (input?: { serverName?: string }) => Promise<object[]>,
 *   ensureIndexes: () => Promise<void>
 * }}
 *   rulesFor returns registry rules (resolver format `{ serverName, protocol, range, supportedVersion, source:
 *   'registry', id }`, oldest first) to append after the config rules (prepare.js, meta-verify.js).
 *   update/remove throw 404 compat-rule-not-found and 403 forbidden (admins, or members for rules they created).
 */
export function createCompat(ctx) {
  const col = () => {
    if (!ctx.db) throw new HttpError(503, 'compat-unavailable', 'compat registry database is not available');
    return ctx.db.collection(COMPAT_COLLECTION);
  };
  let indexes = null;
  const ensureIndexes = () => {
    if (!indexes) {
      indexes = col()
        .createIndex({ serverName: 1, createdAt: 1 })
        .then(() => {})
        .catch((err) => {
          indexes = null;
          ctx.log?.warn?.({ err: err.message }, 'compat_rules index creation failed');
        });
    }
    return indexes;
  };

  async function all(serverName) {
    const filter = serverName !== undefined && serverName !== null && serverName !== '' ? { serverName: String(serverName) } : {};
    return col().find(filter).sort({ serverName: 1, createdAt: 1, _id: 1 }).toArray();
  }

  /** compat-overlap warnings for `rule` against the other rules of the same serverName + protocol. */
  async function overlapWarnings(rule) {
    const others = (await all(rule.serverName)).filter(
      (r) => r._id !== rule._id && lower(r.protocol) === lower(rule.protocol) && rangesOverlap(r.releaseRange, rule.releaseRange),
    );
    if (!others.length) return [];
    return [{
      code: 'compat-overlap',
      ruleIds: [rule._id, ...others.map((r) => r._id)],
      message: `releaseRange "${rule.releaseRange}" of ${rule.serverName} / ${rule.protocol} overlaps ${others
        .map((r) => `"${r.releaseRange}" (${r._id})`)
        .join(', ')}`,
    }];
  }

  async function load(id) {
    const rule = await col().findOne({ _id: String(id) });
    if (!rule) throw new HttpError(404, 'compat-rule-not-found', `compat rule ${id} not found`);
    return rule;
  }

  return {
    ensureIndexes,

    async list(filter = {}) {
      let items = await all(filter?.serverName);
      if (filter?.protocol) items = items.filter((r) => lower(r.protocol) === lower(filter.protocol));
      return { items };
    },

    async get(id) {
      return col().findOne({ _id: String(id) });
    },

    async create(input, user) {
      const fields = validateRule(input);
      const now = new Date();
      const rule = {
        _id: `cr-${randomUUID()}`,
        ...fields,
        source: 'registry',
        createdAt: now,
        updatedAt: now,
        createdBy: actorOf(user),
      };
      await ensureIndexes();
      await col().insertOne(rule);
      return { rule, warnings: await overlapWarnings(rule) };
    },

    async update(id, input, user) {
      if (!isObj(input)) throw new HttpError(400, 'invalid-request', 'compat rule must be an object', { errors: [{ path: '', message: 'expected an object' }] });
      const current = await load(id);
      if (!canModifyRule(user, current)) throw new HttpError(403, 'forbidden', 'only admins and the rule creator may modify this compat rule');
      // Missing fields keep their stored value; `note: null` (or '') removes the note.
      const merged = {};
      for (const key of FIELDS) {
        if (Object.prototype.hasOwnProperty.call(input, key)) merged[key] = input[key];
        else if (current[key] !== undefined) merged[key] = current[key];
      }
      for (const key of Object.keys(input)) if (!FIELDS.includes(key)) merged[key] = input[key];
      const fields = validateRule(merged);
      const rule = { ...fields, _id: current._id, source: 'registry', createdAt: current.createdAt, updatedAt: new Date(), createdBy: current.createdBy };
      await col().replaceOne({ _id: current._id }, rule);
      return { rule, warnings: await overlapWarnings(rule) };
    },

    async remove(id, user) {
      const current = await load(id);
      if (!canModifyRule(user, current)) throw new HttpError(403, 'forbidden', 'only admins and the rule creator may delete this compat rule');
      await col().deleteOne({ _id: current._id });
      return current;
    },

    async rulesFor(input = {}) {
      if (!ctx.db) return [];
      const rules = await col()
        .find(input?.serverName ? { serverName: String(input.serverName) } : {})
        .sort({ createdAt: 1, _id: 1 })
        .toArray();
      return rules.map(toResolverRule);
    },
  };
}
