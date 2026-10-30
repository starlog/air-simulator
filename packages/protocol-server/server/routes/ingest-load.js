// Load test progress from the driver proxy (docs/m4-contracts.md §S2). Stub until the server-load task fills it in.
import express, { Router } from 'express';
import { HttpError } from '../errors.js';

/**
 * Creates the ingest load router. Mounted at /ingest/v1 on the ingest app after the ingest router, whose
 * proxy-token middleware has already set req.proxy = { runId, serviceId, tokenHash }.
 * POST /load/progress { reportId, elapsedMs, iterations, requests, errors, rps } (driver token only)
 * → hub load.progress.
 * @param {object} ctx Application context (hub, store, scenarios).
 * @returns {import('express').Router}
 */
export function createIngestLoadRouter(ctx) {
  void ctx;
  const router = Router({ mergeParams: true });
  const json = express.json({ limit: '1mb' });

  router.post('/load/progress', json, (req, res, next) => {
    if (!req.proxy?.runId) return next(new HttpError(401, 'unauthorized', 'missing bearer token'));
    next(new HttpError(501, 'not-implemented', 'load progress is not implemented yet'));
  });

  return router;
}
