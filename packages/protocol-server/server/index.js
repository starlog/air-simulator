// Protocol Server entry point: wires databases, services and the two HTTP listeners.
import { fileURLToPath } from 'node:url';
import express from 'express';
import pino from 'pino';
import { loadServerConfig } from './config.js';
import { connectDatabases } from './db.js';
import { createAdminApp, createIngestApp } from './app.js';
import { createStore } from './store/index.js';
import { createCatalog } from './catalog/index.js';
import { createHub } from './stream/hub.js';
import { createDocker } from './runs/docker.js';
import { createIngest } from './ingest/index.js';
import { createQuery } from './query/index.js';
import { createRunController } from './runs/controller.js';
import { createConformance } from './conformance/index.js';
import { startRetention } from './retention.js';
import { createTeamStore } from './store/team.js';
import { createAuth } from './auth/index.js';
import { createBaselines } from './baselines/index.js';
import { createImages } from './images/index.js';
import { createLifecycle } from './runs/lifecycle.js';
import { createLayoutService } from './layout/index.js';
import { createBodies } from './bodies/index.js';
import { createTraces } from './traces/index.js';
import { createLogs } from './logs/index.js';
import { createCompat } from './compat/index.js';
import { createDesignerWatch } from './catalog/watcher.js';
import { createReadiness } from './readiness/index.js';
import { createCapacity } from './runs/capacity.js';
import { createServiceTokens } from './auth/service-tokens.js';
import { createImageGc } from './images/gc.js';
import { createSecrets } from './secrets/index.js';
import { createArchives } from './archives/index.js';
import { createScenarios } from './scenarios/index.js';
import { createSwap } from './runs/swap.js';
import { createExposeGateway } from './expose-gateway.js';
import { createReplay } from './replay/index.js';
import { createNotifier } from './notify/index.js';
import { createMcpTools } from './mcp/index.js';

function listen(app, port, host) {
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once('listening', () => resolve(server));
    server.once('error', reject);
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

function urlOf(server, host) {
  const { port } = server.address();
  const h = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `http://${h}:${port}`;
}

/** Calls a factory; on failure (e.g. "not implemented") logs a warning and returns undefined. */
function safely(log, name, fn) {
  try {
    return fn();
  } catch (err) {
    log.warn({ err: err.message }, `module ${name} unavailable`);
    return undefined;
  }
}

/** M3 services with an optional start()/stop() lifecycle, in start order (stopped in reverse). */
const M3_LIFECYCLE = ['logs', 'designerWatch', 'imageGc', 'archives', 'scenarios', 'swap', 'exposeGateway'];

/** M4 services with a start()/stop() lifecycle (docs/m4-contracts.md §W), started after the M3 ones. */
const M4_LIFECYCLE = ['notifier'];

/** Every lifecycle service in start order (stopped in reverse). */
const LIFECYCLE = [...M3_LIFECYCLE, ...M4_LIFECYCLE];

/**
 * Starts the Protocol Server (used by main and by tests).
 * @param {object} [overrides] Config overrides merged over loadServerConfig().
 * @returns {Promise<{ ctx: object, adminUrl: string, ingestUrl: string, close: () => Promise<void>,
 *   pauseIngest: () => Promise<void>, resumeIngest: () => Promise<void> }>}
 */
export async function startServer(overrides = {}) {
  const cfg = { ...loadServerConfig(), ...overrides };
  const log = pino({ name: 'air-simulator', level: process.env.LOG_LEVEL || 'info' });
  const dbs = await connectDatabases(cfg);
  const ctx = { config: cfg, db: dbs.db, designerDb: dbs.designerDb, log };

  ctx.store = safely(log, 'store', () => createStore(ctx.db));
  if (ctx.store) {
    try {
      await ctx.store.ensureIndexes?.();
    } catch (err) {
      log.warn({ err: err.message }, 'store.ensureIndexes failed');
    }
  }
  ctx.team = safely(log, 'team', () => createTeamStore(ctx.db));
  if (ctx.team) {
    try {
      await ctx.team.ensureIndexes?.();
    } catch (err) {
      log.warn({ err: err.message }, 'team.ensureIndexes failed');
    }
  }
  if (cfg.secretKeyEphemeral) {
    log.warn('SIM_SECRET_KEY is not set: using a random key for this process; encrypted run secrets will not survive a restart');
  }
  // M3 services used by auth, run preparation and the controller (docs/m3-contracts.md §W).
  ctx.secrets = safely(log, 'secrets', () => createSecrets(ctx));
  ctx.serviceTokens = safely(log, 'serviceTokens', () => createServiceTokens(ctx));
  ctx.compat = safely(log, 'compat', () => createCompat(ctx));
  // Auth is mandatory: a failure here must not silently disable authentication.
  ctx.auth = createAuth(ctx);
  ctx.catalog = safely(log, 'catalog', () => createCatalog(ctx.designerDb));
  ctx.hub = safely(log, 'hub', () => createHub());
  ctx.docker = safely(log, 'docker', () => createDocker({}));
  ctx.ingest = safely(log, 'ingest', () => createIngest(ctx));
  ctx.query = safely(log, 'query', () => createQuery(ctx));
  ctx.capacity = safely(log, 'capacity', () => createCapacity(ctx));
  ctx.bodies = safely(log, 'bodies', () => createBodies(ctx));
  ctx.controller = safely(log, 'controller', () => createRunController(ctx));
  ctx.conformance = safely(log, 'conformance', () => createConformance(ctx));
  ctx.baselines = safely(log, 'baselines', () => createBaselines(ctx));
  ctx.images = safely(log, 'images', () => createImages(ctx));
  ctx.lifecycle = safely(log, 'lifecycle', () => createLifecycle(ctx));
  // Dynamic layout: recomputed on service.status / plan.updated, pushed as SSE layout.updated.
  ctx.layout = safely(log, 'layout', () => createLayoutService(ctx));
  if (ctx.store) safely(log, 'layout.attach', () => ctx.layout?.attach());
  // Remaining M3 services (stubs until their feature tasks fill them).
  ctx.traces = safely(log, 'traces', () => createTraces(ctx));
  ctx.logs = safely(log, 'logs', () => createLogs(ctx));
  ctx.designerWatch = safely(log, 'designerWatch', () => createDesignerWatch(ctx));
  ctx.readiness = safely(log, 'readiness', () => createReadiness(ctx));
  ctx.imageGc = safely(log, 'imageGc', () => createImageGc(ctx));
  ctx.archives = safely(log, 'archives', () => createArchives(ctx));
  ctx.scenarios = safely(log, 'scenarios', () => createScenarios(ctx));
  ctx.swap = safely(log, 'swap', () => createSwap(ctx));
  ctx.exposeGateway = safely(log, 'exposeGateway', () => createExposeGateway(ctx));
  // M4 services (docs/m4-contracts.md §W; stubs until their feature tasks fill them).
  ctx.replay = safely(log, 'replay', () => createReplay(ctx));
  ctx.notifier = safely(log, 'notifier', () => createNotifier(ctx));
  ctx.mcp = safely(log, 'mcp', () => createMcpTools(ctx));

  // Wrap the ingest app so that paths outside /ingest/v1 also answer JSON 404.
  const ingestExpress = express();
  ingestExpress.disable('x-powered-by');
  ingestExpress.use(createIngestApp(ctx));
  ingestExpress.use((req, res) => {
    res.status(404).json({ error: `no such endpoint: ${req.method} ${req.originalUrl}`, code: 'not_found' });
  });

  let adminServer;
  let ingestServer;
  try {
    adminServer = await listen(createAdminApp(ctx), cfg.port, cfg.host);
    ingestServer = await listen(ingestExpress, cfg.ingestPort, cfg.ingestHost);
  } catch (err) {
    if (adminServer) await closeServer(adminServer);
    await dbs.close();
    throw err;
  }
  let ingestListener = ingestServer;
  const ingestPortFixed = ingestServer.address().port;

  const adminUrl = urlOf(adminServer, cfg.host);
  const ingestUrl = urlOf(ingestServer, cfg.ingestHost);

  try {
    await ctx.controller?.reconcile?.();
  } catch (err) {
    log.warn({ err: err.message }, 'controller.reconcile failed');
  }
  // Hourly purge of events/metrics older than config.retentionDays.
  const retention = ctx.store ? safely(log, 'retention', () => startRetention(ctx)) : null;
  // TTL / idle auto-stop and stopped-run retention.
  safely(log, 'lifecycle.start', () => ctx.lifecycle?.start?.());
  // M3/M4 background services; a missing start() is fine, a failing one only logs.
  for (const name of LIFECYCLE) {
    try {
      await ctx[name]?.start?.();
    } catch (err) {
      log.warn({ err: err.message }, `${name}.start failed`);
    }
  }
  log.info(`admin API listening on ${adminUrl}`);
  log.info(`ingest API listening on ${ingestUrl}`);

  async function pauseIngest() {
    if (!ingestListener) return;
    const s = ingestListener;
    ingestListener = null;
    await closeServer(s);
  }
  async function resumeIngest() {
    if (ingestListener) return;
    ingestListener = await listen(ingestExpress, ingestPortFixed, cfg.ingestHost);
  }
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    retention?.stop();
    for (const name of [...LIFECYCLE].reverse()) {
      try {
        await ctx[name]?.stop?.();
      } catch (err) {
        log.warn({ err: err.message }, `${name}.stop failed`);
      }
    }
    try {
      await ctx.lifecycle?.stop?.();
    } catch (err) {
      log.warn({ err: err.message }, 'lifecycle.stop failed');
    }
    ctx.conformance?.close?.();
    try {
      await ctx.controller?.close?.();
    } catch (err) {
      log.warn({ err: err.message }, 'controller.close failed');
    }
    await closeServer(adminServer);
    if (ingestListener) await closeServer(ingestListener);
    await dbs.close();
  }
  return { ctx, adminUrl, ingestUrl, close, pauseIngest, resumeIngest };
}

/**
 * Starts the Protocol Server and installs signal handlers.
 * @returns {Promise<void>}
 */
export async function main() {
  const server = await startServer();
  const shutdown = () => {
    server.close().then(() => process.exit(0), () => process.exit(1));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
