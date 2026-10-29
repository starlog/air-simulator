// Cross-service trace view (M3 §S2). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'traces are not implemented yet'));

/**
 * Creates the traces router. Mounted at /api/sim/runs (before the runs router).
 * GET /:runId/traces/:traceId → { traceId, spans: [...] }.
 * @param {object} ctx Application context (traces).
 * @returns {import('express').Router}
 */
export function createTracesRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/:runId/traces/:traceId', notImplemented);
  return router;
}
