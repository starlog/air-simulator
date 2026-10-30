// Express applications: the admin/API app (GUI + /api/sim) and the ingest app (/ingest/v1).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { HttpError, errorMiddleware } from './errors.js';
import { createHealthRouter } from './routes/health.js';
import { createDocsRouter } from './routes/docs.js';
import { createCatalogRouter } from './routes/catalog.js';
import { createConfigsRouter } from './routes/configs.js';
import { createPlansRouter } from './routes/plans.js';
import { createRunsRouter } from './routes/runs.js';
import { createEventsRouter } from './routes/events.js';
import { createMetricsRouter } from './routes/metrics.js';
import { createConformanceRouter } from './routes/conformance.js';
import { createStreamRouter } from './routes/stream.js';
import { createLayoutRouter } from './routes/layout.js';
import { createIngestRouter } from './routes/ingest.js';
import { createAdminRouter } from './routes/admin.js';
import { createAuthRouter } from './routes/auth.js';
import { createMeRouter } from './routes/me.js';
import { createAdminUsersRouter } from './routes/admin-users.js';
import { createImagesRouter } from './routes/images.js';
import { createBaselinesRouter } from './routes/baselines.js';
import { createRunLifecycleRouter } from './routes/run-lifecycle.js';
import { createBodiesRouter } from './routes/bodies.js';
import { createIngestBodiesRouter } from './routes/ingest-bodies.js';
import { createTracesRouter } from './routes/traces.js';
import { createLogsRouter } from './routes/logs.js';
import { createCompatRouter } from './routes/compat.js';
import { createRecompileRouter } from './routes/recompile.js';
import { createReadinessRouter } from './routes/readiness.js';
import { createAdminM3Router } from './routes/admin-m3.js';
import { createArchivesRouter } from './routes/archives.js';
import { createScenariosRouter } from './routes/scenarios.js';
import { createSwapRouter } from './routes/swap.js';
import { createAssertRouter } from './routes/assert.js';
import { createWsInjectRouter } from './routes/ws-inject.js';
import { createReplayRouter } from './routes/replay.js';
import { createMcpRouter } from './routes/mcp.js';
import { createNotifyRouter } from './routes/notify.js';
import { createIngestLoadRouter } from './routes/ingest-load.js';
import { createAuth } from './auth/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLIENT_DIST = path.resolve(here, '..', 'client', 'dist');

/**
 * Creates the admin app serving /api/sim and the built GUI.
 * @param {object} [ctx] Application context passed to every router. ctx.clientDist overrides the GUI directory.
 *   ctx.auth (createAuth) is created when absent.
 * @returns {import('express').Express}
 */
export function createAdminApp(ctx = {}) {
  const app = express();
  app.disable('x-powered-by');
  // Only a reverse proxy on the loopback interface may set X-Forwarded-* (req.ip for audit).
  app.set('trust proxy', 'loopback');
  // Without an auth service (tests), create one: local mode yields the local admin,
  // google mode still requires credentials (fail closed).
  if (!ctx.auth) ctx.auth = createAuth(ctx);
  app.use(express.json({ limit: '10mb' }));

  // Public endpoints.
  app.use('/api/sim/health', createHealthRouter(ctx));
  app.use('/api/sim/auth', createAuthRouter(ctx));
  app.use('/api/sim/docs', createDocsRouter());

  // Everything else under /api/sim requires an identity (req.user).
  app.use('/api/sim', ctx.auth.middleware);

  app.use('/api/sim/me', createMeRouter(ctx));
  app.use('/api/sim/admin', createAdminUsersRouter(ctx));
  app.use('/api/sim/admin', createAdminM3Router(ctx));
  app.use('/api/sim/compat', createCompatRouter(ctx));
  app.use('/api/sim/readiness', createReadinessRouter(ctx));
  app.use('/api/sim/archives', createArchivesRouter(ctx));
  app.use('/api/sim/images', createImagesRouter(ctx));
  // M4 (docs/m4-contracts.md §W): baseline notify settings before the baselines router.
  app.use('/api/sim/baselines', createNotifyRouter(ctx));
  app.use('/api/sim/baselines', createBaselinesRouter(ctx));
  app.use('/api/sim/catalog', createCatalogRouter(ctx));
  app.use('/api/sim/configs', createConfigsRouter(ctx));
  app.use('/api/sim/plans', createPlansRouter(ctx));
  app.use('/api/sim/runs', createRunLifecycleRouter(ctx));
  app.use('/api/sim/runs', createEventsRouter(ctx));
  app.use('/api/sim/runs', createMetricsRouter(ctx));
  app.use('/api/sim/runs', createConformanceRouter(ctx));
  app.use('/api/sim/runs', createStreamRouter(ctx));
  app.use('/api/sim/runs', createLayoutRouter(ctx));
  // M3 run-scoped routers (docs/m3-contracts.md §W).
  app.use('/api/sim/runs', createBodiesRouter(ctx));
  app.use('/api/sim/runs', createTracesRouter(ctx));
  app.use('/api/sim/runs', createLogsRouter(ctx));
  app.use('/api/sim/runs', createRecompileRouter(ctx));
  app.use('/api/sim/runs', createScenariosRouter(ctx));
  app.use('/api/sim/runs', createSwapRouter(ctx));
  app.use('/api/sim/runs', createAssertRouter(ctx));
  app.use('/api/sim/runs', createWsInjectRouter(ctx));
  // M4 run-scoped routers (docs/m4-contracts.md §W).
  app.use('/api/sim/runs', createReplayRouter(ctx));
  app.use('/api/sim/runs', createRunsRouter(ctx));
  // M4 MCP endpoint (Streamable HTTP), behind the auth middleware above.
  app.use('/api/sim/mcp', createMcpRouter(ctx));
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
  // After the ingest router: its proxy-token middleware has set req.proxy; the body stream is untouched.
  app.use('/ingest/v1', createIngestBodiesRouter(ctx));
  // M4 load progress from the driver proxy (docs/m4-contracts.md §S2), also behind the proxy-token middleware.
  app.use('/ingest/v1', createIngestLoadRouter(ctx));
  app.use(errorMiddleware);
  return app;
}
