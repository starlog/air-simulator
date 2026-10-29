// Docker orphan listing and pruning.
import { Router } from 'express';

/**
 * Creates the admin router (orphans, prune). Mounted at /api/sim.
 * @param {object} ctx Application context (controller, ...).
 * @returns {import('express').Router}
 */
export function createAdminRouter(ctx) {
  const router = Router({ mergeParams: true });

  router.get('/orphans', async (req, res, next) => {
    try {
      res.json({ items: await ctx.controller.orphans() });
    } catch (err) {
      next(err);
    }
  });

  router.post('/prune', async (req, res, next) => {
    try {
      const runId = req.body?.runId ? String(req.body.runId) : undefined;
      res.json(await ctx.controller.prune(runId));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
