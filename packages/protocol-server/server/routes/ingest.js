// Ingest API used by air-proxy instances (events, heartbeats, plan fetch).
import { Router } from 'express';

/**
 * Creates the ingest router. Mounted at /ingest/v1 on the ingest listener.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createIngestRouter(ctx) {
  const router = Router({ mergeParams: true });
  return router;
}
