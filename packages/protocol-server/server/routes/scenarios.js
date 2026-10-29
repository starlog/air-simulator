// Scenario run API (M3 §S16). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'scenarios are not implemented yet'));

/**
 * Creates the scenarios router. Mounted at /api/sim/runs (before the runs router).
 * POST /:runId/scenarios { scenario } (owner/admin) → 202 { reportId }.
 * @param {object} ctx Application context (store, scenarios, auth).
 * @returns {import('express').Router}
 */
export function createScenariosRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.post('/:runId/scenarios', notImplemented);
  return router;
}
