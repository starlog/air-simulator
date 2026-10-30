// Load test progress from the driver proxy (docs/m4-contracts.md §S2, §X4).
import express, { Router } from 'express';
import { HttpError } from '../errors.js';

const COUNTERS = ['elapsedMs', 'iterations', 'requests', 'errors', 'rps'];

/**
 * Validates a progress body and returns the hub frame `{ reportId, elapsedMs, iterations, requests, errors, rps }`.
 * @param {any} body
 * @returns {{ reportId: string, elapsedMs: number, iterations: number, requests: number, errors: number, rps: number }}
 */
export function parseLoadProgress(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid-progress', 'progress must be an object');
  }
  if (typeof body.reportId !== 'string' || !body.reportId) {
    throw new HttpError(400, 'invalid-progress', 'reportId is required');
  }
  const frame = { reportId: body.reportId };
  for (const k of COUNTERS) {
    const v = body[k];
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
      throw new HttpError(400, 'invalid-progress', `${k} must be a non-negative number`, { field: k });
    }
    frame[k] = v;
  }
  return frame;
}

/**
 * Creates the ingest load router. Mounted at /ingest/v1 on the ingest app after the ingest router, whose
 * proxy-token middleware has already set req.proxy = { runId, serviceId, tokenHash }.
 * POST /load/progress { reportId, elapsedMs, iterations, requests, errors, rps } (driver token only)
 * → 200 { ok: true } and hub load.progress { reportId, elapsedMs, iterations, requests, errors, rps }.
 * Errors: 401 unauthorized (no proxy token), 403 forbidden (token of a non-driver proxy), 400 invalid-progress,
 * 404 report-not-found (not the run's running load test, when the scenarios service is available).
 * @param {object} ctx Application context (hub, store, scenarios).
 * @returns {import('express').Router}
 */
export function createIngestLoadRouter(ctx) {
  const router = Router({ mergeParams: true });
  const json = express.json({ limit: '1mb' });

  router.post('/load/progress', json, (req, res, next) => {
    try {
      const proxy = req.proxy;
      if (!proxy?.runId) throw new HttpError(401, 'unauthorized', 'missing bearer token');
      if (proxy.serviceId !== 'driver') {
        throw new HttpError(403, 'forbidden', 'load progress is accepted from the driver proxy only');
      }
      const frame = parseLoadProgress(req.body);
      if (typeof ctx.scenarios?.recordProgress === 'function') {
        // The scenarios service publishes the hub frame for the run's running load test only.
        if (!ctx.scenarios.recordProgress(proxy.runId, frame)) {
          throw new HttpError(404, 'report-not-found', `no running load test ${frame.reportId} in run ${proxy.runId}`);
        }
      } else {
        ctx.hub?.publish?.(proxy.runId, 'load.progress', frame);
      }
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
