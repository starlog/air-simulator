// Per-user run quota and admin-only config fields.
import { HttpError } from '../errors.js';
import { QUOTA_ACTIVE_STATUSES } from '../store/index.js';

export { QUOTA_ACTIVE_STATUSES };

/** Server-wide default for users without an explicit quota (SIM_USER_MAX_RUNS default). */
export const DEFAULT_USER_MAX_RUNS = 2;

/**
 * Counts the runs of a user that occupy resources: status pending/preparing/starting/running/degraded/stopping,
 * plus failed or stopped runs whose cleanup is 'skipped'.
 * @param {object} ctx Application context (store).
 * @param {string} userId
 * @returns {Promise<number>}
 */
export async function activeRunCount(ctx, userId) {
  const runs = ctx?.store?.runs;
  if (typeof runs?.countActiveByOwner === 'function') return runs.countActiveByOwner(userId);
  if (typeof runs?.list !== 'function') return 0;
  // Stores without the counter: apply the same rule (active status, or failed/stopped with cleanup 'skipped').
  const { items } = await runs.list({ owner: userId, status: [...QUOTA_ACTIVE_STATUSES, 'failed', 'stopped'], limit: 1000 });
  return (items || []).filter((r) => (r.owner?.id === undefined || String(r.owner.id) === String(userId))
    && (QUOTA_ACTIVE_STATUSES.includes(r.status) || (['failed', 'stopped'].includes(r.status) && r.cleanup === 'skipped'))).length;
}

/**
 * Resolves the max active runs of a user: user.quota.maxRuns (from the user document when available)
 * ?? config.userMaxRuns ?? 2.
 * @param {object} ctx Application context (team, config).
 * @param {{ id: string, quota?: { maxRuns?: number } }} user
 * @returns {Promise<number>}
 */
export async function maxRunsFor(ctx, user) {
  let quota = user?.quota;
  if (quota?.maxRuns === undefined || quota?.maxRuns === null) {
    try {
      const doc = await ctx?.team?.users?.get?.(user?.id);
      if (doc?.quota) quota = doc.quota;
    } catch {
      // fall back to the server default
    }
  }
  const own = quota?.maxRuns;
  if (Number.isInteger(own) && own >= 0) return own;
  const def = ctx?.config?.userMaxRuns;
  return Number.isInteger(def) && def >= 0 ? def : DEFAULT_USER_MAX_RUNS;
}

/**
 * Throws HttpError 429 quota-exceeded { limit, active } when the user already has as many active runs
 * as allowed. The quota only applies to team (google) mode; the single local user is limited by SIM_MAX_RUNS only.
 * @param {object} ctx Application context (store, team, config).
 * @param {{ id: string }} user Request user.
 * @returns {Promise<{ limit: number|null, active: number }>}
 */
export async function checkQuota(ctx, user) {
  if (ctx?.config?.authMode !== 'google' || !user?.id) return { limit: null, active: 0 };
  const [limit, active] = await Promise.all([maxRunsFor(ctx, user), activeRunCount(ctx, user.id)]);
  if (active >= limit) {
    throw new HttpError(429, 'quota-exceeded', `run quota exceeded: ${active} active run(s), limit ${limit}`, { limit, active });
  }
  return { limit, active };
}

/**
 * Lists config fields a non-admin user may not use.
 * @param {object} config Validated (normalized) simulation config.
 * @param {{ role?: string }} user Request user.
 * @returns {Array<{ path: string, message: string }>}
 */
export function restrictedFieldErrors(config, user) {
  if (user?.role === 'admin') return [];
  const errors = [];
  const services = Array.isArray(config?.services) ? config.services : [];
  services.forEach((s, i) => {
    const expose = Array.isArray(s?.expose) ? s.expose : [];
    expose.forEach((e, k) => {
      if (e && e.hostPort !== undefined && e.hostPort !== null) {
        errors.push({ path: `services[${i}].expose[${k}].hostPort`, message: 'hostPort is admin-only' });
      }
    });
    if (Array.isArray(s?.volumes) ? s.volumes.length > 0 : s?.volumes !== undefined && s?.volumes !== null) {
      errors.push({ path: `services[${i}].volumes`, message: 'volumes are admin-only' });
    }
  });
  if (config?.run?.allowUnsafe === true) errors.push({ path: 'run.allowUnsafe', message: 'allowUnsafe is admin-only' });
  return errors;
}
