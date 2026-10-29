// Live Target swap API (M3 §S6). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'swap is not implemented yet'));

/**
 * Creates the swap router. Mounted at /api/sim/runs (before the runs router).
 * POST /:runId/services/:serviceId/swap { image } | { virtual: true } (owner/admin, audit run.swap) → 202 { swapId }.
 * @param {object} ctx Application context (store, swap, auth).
 * @returns {import('express').Router}
 */
export function createSwapRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.post('/:runId/services/:serviceId/swap', notImplemented);
  return router;
}
