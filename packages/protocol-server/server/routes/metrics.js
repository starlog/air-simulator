// Metrics queries for a run.
import { Router } from 'express';

/**
 * Creates the metrics router. Mounted at /api/sim/runs; defines routes under /:runId/metrics.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createMetricsRouter(ctx) {
  const router = Router({ mergeParams: true });
  return router;
}
