// Plan recompile of a running service (M3 §S7). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'plan recompile is not implemented yet'));

/**
 * Creates the recompile router. Mounted at /api/sim/runs (before the runs router).
 * POST /:runId/services/:serviceId/plan/recompile { simulation?, targetVersions?, dryRun? } (owner/admin)
 * → { revision, plan } or { preview: plan }. Uses recompileService from ../runs/recompile.js.
 * @param {object} ctx Application context (store, auth).
 * @returns {import('express').Router}
 */
export function createRecompileRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.post('/:runId/services/:serviceId/plan/recompile', notImplemented);
  return router;
}
