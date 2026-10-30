// Server baselines API: list/get (name or name@rev), create, save a new revision, update metadata, delete.
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { maskConfigText, MASK } from '../secrets/index.js';
import { createBaselines } from '../baselines/index.js';

const wrap = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

/**
 * Creates the baselines router. Mounted at /api/sim/baselines.
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createBaselinesRouter(ctx) {
  const router = Router({ mergeParams: true });
  let fallback = null;
  const svc = () => ctx.baselines || (fallback ??= createBaselines(ctx));
  const audit = (req, action, name, detail) => ctx.auth?.audit?.(req, action, { kind: 'baseline', id: name }, detail);

  /** Hub global `baseline.changed { name, revision, actor }` (M4 §S4); never fails the request. */
  function publishChanged(req, name, revision) {
    try {
      ctx.hub?.publishGlobal?.('baseline.changed', { name, revision: revision ?? null, actor: req.user?.email ?? req.user?.id ?? null });
    } catch (err) {
      ctx.log?.warn?.({ err: err.message, baseline: name }, 'baseline.changed publish failed');
    }
  }

  /**
   * Notification settings of a baseline doc for a viewer (M4 §S4): the Slack webhook decrypted for maintainers and
   * admins, MASK for everyone else, null when none is set.
   */
  function notifyView(doc, canSee) {
    const stored = doc?.notify?.slack?.webhook;
    if (typeof stored !== 'string' || !stored) return { slack: { webhook: null } };
    if (!canSee) return { slack: { webhook: MASK } };
    let webhook;
    try {
      webhook = typeof ctx.secrets?.decrypt === 'function' ? ctx.secrets.decrypt(stored) : stored;
    } catch {
      webhook = MASK;
    }
    return { slack: { webhook } };
  }

  /** Loads the baseline doc (404) and checks admin-or-maintainer (403). */
  async function requireMaintainer(req, name) {
    svc().parseRef(name);
    const doc = await ctx.team?.baselines?.get?.(name);
    if (!doc) throw new HttpError(404, 'baseline-not-found', `baseline not found: ${name}`);
    if (!svc().canMaintain(req.user, doc)) throw new HttpError(403, 'forbidden', 'only admins and baseline maintainers may modify this baseline');
    return doc;
  }

  router.get('/', wrap(async (req, res) => {
    res.json({ items: await svc().list() });
  }));

  router.post('/', wrap(async (req, res) => {
    const body = req.body || {};
    const out = await svc().create(
      { name: body.name, description: body.description, config: body.config, note: body.note },
      req.user || {},
    );
    await audit(req, 'baseline.create', out.name, { revision: out.revision, note: body.note ?? '' });
    res.status(201).json(out);
  }));

  router.get('/:name/revisions', wrap(async (req, res) => {
    svc().parseRef(req.params.name);
    const { items } = await svc().listRevisions(req.params.name);
    res.json({ items });
  }));

  router.get('/:name/diff', wrap(async (req, res) => {
    svc().parseRef(req.params.name);
    const doc = await ctx.team?.baselines?.get?.(req.params.name);
    if (!doc) throw new HttpError(404, 'baseline-not-found', `baseline not found: ${req.params.name}`);
    // Secret env values are masked for viewers who are not admins or baseline maintainers (M3 §S11).
    const masker = ctx.secrets?.maskConfigText ?? maskConfigText;
    const transform = svc().canMaintain(req.user, doc) ? undefined : masker;
    const { result } = await svc().diff(req.params.name, req.query.from, req.query.to, transform);
    res.json(result);
  }));

  router.get('/:ref', wrap(async (req, res) => {
    let out = await svc().get(req.params.ref);
    const canSee = svc().canMaintain(req.user, { maintainers: out?.maintainers });
    if (out && typeof ctx.team?.baselines?.get === 'function') {
      const doc = await ctx.team.baselines.get(out.name);
      out = { ...out, notify: notifyView(doc, canSee) };
    }
    // Secret env values are hidden from viewers who are not admins or baseline maintainers (M3 §S11).
    if (typeof out?.config === 'string' && !canSee) {
      const masker = ctx.secrets?.maskConfigText ?? maskConfigText;
      return res.json({ ...out, config: masker(out.config) });
    }
    res.json(out);
  }));

  router.put('/:name', wrap(async (req, res) => {
    const { name } = req.params;
    await requireMaintainer(req, name);
    const body = req.body || {};
    const out = await svc().save(name, { config: body.config, note: body.note }, req.user || {});
    await audit(req, 'baseline.save', name, { revision: out.revision, note: body.note ?? '' });
    publishChanged(req, name, out.revision);
    res.json(out);
  }));

  router.patch('/:name', wrap(async (req, res) => {
    const { name } = req.params;
    await requireMaintainer(req, name);
    const body = req.body || {};
    const patch = {};
    if (body.description !== undefined) patch.description = body.description;
    if (body.maintainers !== undefined) patch.maintainers = body.maintainers;
    const doc = await svc().update(name, patch);
    await audit(req, 'baseline.update', name, patch);
    publishChanged(req, name, doc?.latestRevision);
    res.json(doc);
  }));

  router.delete('/:name', wrap(async (req, res) => {
    const { name } = req.params;
    if (req.user?.role !== 'admin') throw new HttpError(403, 'forbidden', 'only admins may delete baselines');
    svc().parseRef(name);
    await svc().remove(name);
    await audit(req, 'baseline.delete', name);
    res.status(204).end();
  }));

  return router;
}
