// Run archives API (M3 §S12). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'archives are not implemented yet'));

/**
 * Creates the archives router. Mounted at /api/sim/archives.
 * GET / → { items }, GET /:runId (download), POST /:runId/import → restores a read-only run.
 * @param {object} ctx Application context (archives, auth).
 * @returns {import('express').Router}
 */
export function createArchivesRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/', notImplemented);
  router.get('/:runId', notImplemented);
  router.post('/:runId/import', notImplemented);
  return router;
}
