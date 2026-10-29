// Health endpoint.
import { Router } from 'express';

/**
 * Creates the health router. Mounted at /api/sim/health.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createHealthRouter(ctx) {
  const router = Router({ mergeParams: true });
  return router;
}
