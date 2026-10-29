// Full body upload from air-proxy (M3 §S1, §X10). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'body upload is not implemented yet'));

/**
 * Creates the ingest bodies router. Mounted at /ingest/v1 on the ingest app after the ingest router, whose
 * proxy-token middleware has already set req.proxy = { runId, serviceId, tokenHash } (unauthenticated requests
 * never reach this router). The request body is the raw, unparsed stream.
 * PUT /bodies/:eventId/:part (part = request|response|tcp-in|tcp-out; headers content-length, x-air-sha256,
 * x-air-chunks for tcp parts).
 * @param {object} ctx Application context (store, bodies, ingest).
 * @returns {import('express').Router}
 */
export function createIngestBodiesRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.put('/bodies/:eventId/:part', notImplemented);
  return router;
}
