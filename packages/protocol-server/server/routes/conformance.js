// Conformance jobs and reports for a run.
import { Router } from 'express';

/**
 * Creates the conformance router. Mounted at /api/sim/runs; defines routes under /:runId/conformance.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createConformanceRouter(ctx) {
  const router = Router({ mergeParams: true });
  return router;
}
