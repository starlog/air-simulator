// Container logs of a service (M3 §S3).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Creates the logs router. Mounted at /api/sim/runs (before the runs router).
 * GET /:runId/services/:serviceId/logs?tail=200&since=<iso>&container=target|proxy → { items: [{ ts, stream, line }] }.
 * @param {object} ctx Application context (logs, store).
 * @returns {import('express').Router}
 */
export function createLogsRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/:runId/services/:serviceId/logs', wrap(async (req, res) => {
    const { runId, serviceId } = req.params;
    if (!ctx.logs) throw new HttpError(503, 'unavailable', 'container logs are not available');
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'not_found', `run not found: ${runId}`);
    const { tail, since, container } = req.query;
    for (const [k, v] of Object.entries({ tail, since, container })) {
      if (v !== undefined && typeof v !== 'string') throw new HttpError(400, 'bad_request', `invalid ${k}`);
    }
    res.json(await ctx.logs.list(runId, serviceId, { tail, since, container }));
  }));
  return router;
}
