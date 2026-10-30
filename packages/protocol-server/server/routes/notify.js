// Baseline notification settings (docs/m4-contracts.md §S4).
// PUT /api/sim/baselines/:name/notify { slack: { webhook: string | null } } stores the Slack webhook encrypted
// (ctx.secrets.encrypt) on the baseline doc as notify.slack.webhook.
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { MASK } from '../secrets/index.js';
import { createBaselines } from '../baselines/index.js';
import { isValidWebhookUrl } from '../notify/index.js';

const wrap = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Baselines collection name of the team store (server/store/team.js). */
const BASELINES_COLLECTION = 'sim_baselines';

/**
 * Persists notify.slack.webhook (already encrypted, or null) on the baseline doc.
 * Uses the team store setter (ctx.team.baselines.setNotify); stores without one (older or partial team
 * stores) fall back to updating the baselines collection directly.
 * @returns {Promise<boolean>} false when the baseline does not exist.
 */
async function storeWebhook(ctx, name, value) {
  if (typeof ctx.team?.baselines?.setNotify === 'function') {
    return !!(await ctx.team.baselines.setNotify(name, { slack: { webhook: value } }));
  }
  if (typeof ctx.db?.collection !== 'function') throw new HttpError(503, 'unavailable', 'team store is not available');
  const r = await ctx.db.collection(BASELINES_COLLECTION).updateOne(
    { _id: name },
    { $set: { 'notify.slack.webhook': value, updatedAt: new Date() } },
  );
  return r.matchedCount > 0;
}

/**
 * Creates the baseline notify router. Mounted at /api/sim/baselines (before the baselines router).
 * PUT /:name/notify { slack: { webhook: string | null } } (maintainer/admin, audit baseline.notify; stored encrypted).
 * Answers 200 { name, notify: { slack: { webhook } } } with the plain webhook (the caller is a maintainer).
 * @param {object} ctx Application context (team, baselines, secrets, auth, config).
 * @returns {import('express').Router}
 */
export function createNotifyRouter(ctx) {
  const router = Router({ mergeParams: true });
  let fallback = null;
  const svc = () => ctx.baselines || (fallback ??= createBaselines(ctx));

  router.put('/:name/notify', wrap(async (req, res) => {
    const { name } = req.params;
    const ref = svc().parseRef(name);
    if (ref.revision !== undefined) throw new HttpError(400, 'invalid-request', 'notify settings belong to the baseline, not to a revision');
    const doc = await ctx.team?.baselines?.get?.(name);
    if (!doc) throw new HttpError(404, 'baseline-not-found', `baseline not found: ${name}`);
    if (!svc().canMaintain(req.user, doc)) {
      throw new HttpError(403, 'forbidden', 'only admins and baseline maintainers may change notification settings');
    }

    const body = req.body;
    if (!isObj(body) || !isObj(body.slack) || !Object.hasOwn(body.slack, 'webhook')) {
      throw new HttpError(400, 'invalid-request', 'body must be { slack: { webhook: string | null } }');
    }
    const webhook = body.slack.webhook;
    if (webhook !== null && typeof webhook !== 'string') {
      throw new HttpError(400, 'invalid-request', 'slack.webhook must be a string or null');
    }
    const url = typeof webhook === 'string' ? webhook.trim() : null;
    const allowHttp = ctx.config?.notifyAllowHttp === true;
    if (url !== null && url !== '' && !isValidWebhookUrl(url, allowHttp)) {
      throw new HttpError(400, 'invalid-request', allowHttp
        ? 'slack.webhook must be an http(s) URL'
        : 'slack.webhook must be an https URL');
    }
    const plain = url || null;

    let stored = null;
    if (plain) {
      if (typeof ctx.secrets?.encrypt !== 'function') throw new HttpError(503, 'unavailable', 'secret encryption is not available');
      stored = ctx.secrets.encrypt(plain);
    }
    if (!(await storeWebhook(ctx, name, stored))) {
      throw new HttpError(404, 'baseline-not-found', `baseline not found: ${name}`);
    }
    // The webhook itself is a secret: the audit only records whether one is set.
    await ctx.auth?.audit?.(req, 'baseline.notify', { kind: 'baseline', id: name }, { slack: { webhook: plain ? MASK : null } });
    res.json({ name, notify: { slack: { webhook: plain } } });
  }));

  return router;
}
