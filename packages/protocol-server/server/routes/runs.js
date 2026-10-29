// Run lifecycle API.
import { Router } from 'express';

/**
 * Creates the runs router. Mounted at /api/sim/runs (shared with events, metrics, conformance, stream).
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createRunsRouter(ctx) {
  const router = Router({ mergeParams: true });
  return router;
}
