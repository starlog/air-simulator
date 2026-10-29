// Protocol catalog (read from Protocol Designer).
import { Router } from 'express';

/**
 * Creates the catalog router. Mounted at /api/sim/catalog.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createCatalogRouter(ctx) {
  const router = Router({ mergeParams: true });
  return router;
}
