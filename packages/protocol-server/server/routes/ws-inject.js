// WS frame injection into an open connection (M3 §S19, §X8). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'WS inject is not implemented yet'));

/**
 * Creates the WS inject router. Mounted at /api/sim/runs (before the runs router).
 * POST /:runId/services/:serviceId/ws/:connectionId/inject { message, payload? } (owner/admin)
 * → control ws.inject → 200 { eventId } / 404.
 * @param {object} ctx Application context (store, ingest, auth).
 * @returns {import('express').Router}
 */
export function createWsInjectRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.post('/:runId/services/:serviceId/ws/:connectionId/inject', notImplemented);
  return router;
}
