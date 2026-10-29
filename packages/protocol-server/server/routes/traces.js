// Cross-service trace view (M3 §S2).
import { Router } from 'express';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Creates the traces router. Mounted at /api/sim/runs (before the runs router).
 * GET /:runId/traces/:traceId → { traceId, spans: [...] }; 404 when the trace has no events.
 * @param {object} ctx Application context (traces).
 * @returns {import('express').Router}
 */
export function createTracesRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/:runId/traces/:traceId', wrap(async (req, res) => {
    res.json(await ctx.traces.getTrace(req.params.runId, req.params.traceId));
  }));
  return router;
}
