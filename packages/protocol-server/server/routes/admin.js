// Docker orphan listing and pruning.
import { Router } from 'express';
import { HttpError } from '../errors.js';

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

  // Admin-only; falls back to a role check when no auth service is wired (fail closed).
  const requireAdmin = (req, res, next) => {
    if (typeof ctx.auth?.requireAdmin === 'function') return ctx.auth.requireAdmin(req, res, next);
    if (req.user?.role === 'admin') return next();
    return next(new HttpError(403, 'forbidden', 'admin role required'));
  };

  router.post('/prune', requireAdmin, async (req, res, next) => {
    try {
      const runId = req.body?.runId ? String(req.body.runId) : undefined;
      const out = await ctx.controller.prune(runId);
      try {
        await ctx.auth?.audit?.(req, 'prune', { kind: 'run', id: runId ?? null }, {
          runIds: out?.runIds ?? [],
          removed: out?.removed ?? null,
        });
      } catch {
        // audit failures never fail the request
      }
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
