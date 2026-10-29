// Simulation config validation and storage.
import { Router } from 'express';

/**
 * Creates the configs router. Mounted at /api/sim/configs.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createConfigsRouter(ctx) {
  const router = Router({ mergeParams: true });
  return router;
}
