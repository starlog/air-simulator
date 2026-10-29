// Express applications: the admin/API app (GUI + /api/sim) and the ingest app (/ingest/v1).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { HttpError, errorMiddleware } from './errors.js';
import { createHealthRouter } from './routes/health.js';
import { createCatalogRouter } from './routes/catalog.js';
import { createConfigsRouter } from './routes/configs.js';
import { createPlansRouter } from './routes/plans.js';
import { createRunsRouter } from './routes/runs.js';
import { createEventsRouter } from './routes/events.js';
import { createMetricsRouter } from './routes/metrics.js';
import { createConformanceRouter } from './routes/conformance.js';
import { createStreamRouter } from './routes/stream.js';
import { createIngestRouter } from './routes/ingest.js';
import { createAdminRouter } from './routes/admin.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLIENT_DIST = path.resolve(here, '..', 'client', 'dist');

/**
 * Creates the admin app serving /api/sim and the built GUI.
 * @param {object} [ctx] Application context passed to every router. ctx.clientDist overrides the GUI directory.
 * @returns {import('express').Express}
 */
export function createAdminApp(ctx = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '10mb' }));

  app.use('/api/sim/health', createHealthRouter(ctx));
  app.use('/api/sim/catalog', createCatalogRouter(ctx));
  app.use('/api/sim/configs', createConfigsRouter(ctx));
  app.use('/api/sim/plans', createPlansRouter(ctx));
  app.use('/api/sim/runs', createEventsRouter(ctx));
  app.use('/api/sim/runs', createMetricsRouter(ctx));
  app.use('/api/sim/runs', createConformanceRouter(ctx));
  app.use('/api/sim/runs', createStreamRouter(ctx));
  app.use('/api/sim/runs', createRunsRouter(ctx));
  app.use('/api/sim', createAdminRouter(ctx));

  app.use('/api', (req, res, next) => {
    next(new HttpError(404, 'not_found', `no such endpoint: ${req.method} ${req.originalUrl}`));
  });

  const clientDist = ctx.clientDist || DEFAULT_CLIENT_DIST;
  const indexHtml = path.join(clientDist, 'index.html');
  if (fs.existsSync(indexHtml)) {
    app.use(express.static(clientDist, { index: false }));
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      // root option keeps dot-directories in the absolute path (e.g. .ralph-worktrees) from being rejected
      res.sendFile('index.html', { root: clientDist });
    });
  }

  app.use(errorMiddleware);
  return app;
}

/**
 * Creates the ingest app used by air-proxy instances.
 * @param {object} [ctx] Application context.
 * @returns {import('express').Express}
 */
export function createIngestApp(ctx = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use('/ingest/v1', createIngestRouter(ctx));
  app.use(errorMiddleware);
  return app;
}
