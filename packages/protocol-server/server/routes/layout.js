// Dynamic layout document of a run (FR-8-B, PRD §6.7).
import { Router } from 'express';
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

  return router;
}
