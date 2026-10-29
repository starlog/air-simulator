// Full body download of an event (M3 §S1). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'event bodies are not implemented yet'));

/**
 * Creates the bodies router. Mounted at /api/sim/runs (before the runs router).
 * GET /:runId/events/:eventId/body/:part streams the stored bytes (content-disposition attachment;
 * 404 body-not-found).
 * @param {object} ctx Application context (store, bodies).
 * @returns {import('express').Router}
 */
export function createBodiesRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/:runId/events/:eventId/body/:part', notImplemented);
  return router;
}
