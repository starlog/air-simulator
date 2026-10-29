// Plan compilation API.
import { Router } from 'express';

/**
 * Creates the plans router. Mounted at /api/sim/plans.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createPlansRouter(ctx) {
  const router = Router({ mergeParams: true });
  return router;
}
