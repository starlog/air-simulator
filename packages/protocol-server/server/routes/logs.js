// Container logs of a service (M3 §S3). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'container logs are not implemented yet'));

/**
 * Creates the logs router. Mounted at /api/sim/runs (before the runs router).
 * GET /:runId/services/:serviceId/logs?tail=200&since=<iso>&container=target|proxy → { items: [{ ts, stream, line }] }.
 * @param {object} ctx Application context (logs).
 * @returns {import('express').Router}
 */
export function createLogsRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/:runId/services/:serviceId/logs', notImplemented);
  return router;
}
