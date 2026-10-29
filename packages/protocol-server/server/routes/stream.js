// Server-sent event stream for a run.
import { Router } from 'express';

/**
 * Creates the stream router. Mounted at /api/sim/runs; defines routes under /:runId/stream.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createStreamRouter(ctx) {
  const router = Router({ mergeParams: true });
  return router;
}
