// Assert summary of a run for CI gates (M3 §S17). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'assert summary is not implemented yet'));

/**
 * Creates the assert router. Mounted at /api/sim/runs (before the runs router).
 * GET /:runId/assert?service= → { runId, services: [...] }.
 * @param {object} ctx Application context (store, query).
 * @returns {import('express').Router}
 */
export function createAssertRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/:runId/assert', notImplemented);
  return router;
}
