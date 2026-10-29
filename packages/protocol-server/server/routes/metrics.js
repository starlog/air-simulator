// Metrics queries for a run.
import { Router } from 'express';
import { createQuery } from '../query/index.js';
import { HttpError } from '../errors.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Creates the metrics router. Mounted at /api/sim/runs; defines routes under /:runId/metrics.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createMetricsRouter(ctx) {
  const router = Router({ mergeParams: true });
  const query = ctx.query || createQuery(ctx);

  async function requireRun(runId) {
    if (!(await ctx.store.runs.get(runId))) throw new HttpError(404, 'not_found', `run not found: ${runId}`);
  }

  router.get('/:runId/metrics', wrap(async (req, res) => {
    await requireRun(req.params.runId);
    res.json(await query.metricsSeries(req.params.runId, req.query));
  }));

  router.get('/:runId/coverage', wrap(async (req, res) => {
    await requireRun(req.params.runId);
    res.json(await query.coverage(req.params.runId));
  }));

  return router;
}
