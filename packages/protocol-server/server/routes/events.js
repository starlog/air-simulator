// Traffic event queries for a run.
import { Router } from 'express';

/**
 * Creates the events router. Mounted at /api/sim/runs; defines routes under /:runId/events.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createEventsRouter(ctx) {
  const router = Router({ mergeParams: true });
  return router;
}
