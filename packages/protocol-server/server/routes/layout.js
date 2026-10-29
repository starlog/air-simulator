// Dynamic layout document of a run (FR-8-B, PRD §6.7).
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { createLayoutService } from '../layout/index.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Creates the layout router. Mounted at /api/sim/runs; defines GET /:runId/layout.
 * Visibility follows GET /runs/:id: every authenticated user may read any run.
 * @param {object} ctx Application context (store, hub, layout). ctx.layout is created when absent.
 * @returns {import('express').Router}
 */
export function createLayoutRouter(ctx) {
  const router = Router({ mergeParams: true });
  const layout = () => ctx.layout ?? (ctx.layout = createLayoutService(ctx));

  router.get('/:runId/layout', wrap(async (req, res) => {
    res.json(await layout().get(req.params.runId));
  }));

  const canControl = (user, run) => {
    if (typeof ctx.auth?.canControlRun === 'function') return ctx.auth.canControlRun(user, run);
    if (!user) return false;
    return user.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user.id);
  };

  /** Validates the PUT body; returns { cards, reuseForName }. */
  function parseBody(body) {
    const bad = (msg) => new HttpError(400, 'invalid-request', msg);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw bad('body must be an object');
    const { cards = {}, reuseForName = false } = body;
    if (!cards || typeof cards !== 'object' || Array.isArray(cards)) throw bad('cards must be an object');
    if (typeof reuseForName !== 'boolean') throw bad('reuseForName must be a boolean');
    const out = {};
    for (const [id, o] of Object.entries(cards)) {
      if (!o || typeof o !== 'object' || Array.isArray(o)) throw bad(`cards.${id} must be an object`);
      const c = {};
      if (o.size !== undefined) {
        if (!['s', 'm', 'l'].includes(o.size)) throw bad(`cards.${id}.size must be s, m or l`);
        c.size = o.size;
      }
      if (o.order !== undefined) {
        if (typeof o.order !== 'number' || !Number.isFinite(o.order)) throw bad(`cards.${id}.order must be a number`);
        c.order = o.order;
      }
      if (o.hidden !== undefined) {
        if (typeof o.hidden !== 'boolean') throw bad(`cards.${id}.hidden must be a boolean`);
        c.hidden = o.hidden;
      }
      out[id] = c;
    }
    return { cards: out, reuseForName };
  }

  router.put('/:runId/layout/overrides', wrap(async (req, res) => {
    const run = await ctx.store.runs.get(req.params.runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${req.params.runId} not found`);
    if (!canControl(req.user, run)) throw new HttpError(403, 'forbidden', 'only the run owner or an admin may change the layout');
    const input = parseBody(req.body);
    const out = await layout().setOverrides(run._id, input);
    try {
      await ctx.auth?.audit?.(req, 'layout.overrides', { kind: 'run', id: run._id }, { reuseForName: input.reuseForName });
    } catch {
      // audit failures never fail the request
    }
    res.json(out);
  }));

  return router;
}
