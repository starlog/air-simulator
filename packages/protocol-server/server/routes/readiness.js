// Readiness matrix API (M3 §S8). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'readiness is not implemented yet'));

/**
 * Creates the readiness router. Mounted at /api/sim/readiness.
 * GET /?baseline=&protocol=&version= → { protocol, baseline, operations, modules, cells, progress, remaining }.
 * @param {object} ctx Application context (readiness).
 * @returns {import('express').Router}
 */
export function createReadinessRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/', notImplemented);
  return router;
}
