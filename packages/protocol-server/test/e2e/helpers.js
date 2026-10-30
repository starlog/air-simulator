// Shared helpers for Docker-based end-to-end tests (run only with AIRSIM_E2E=1).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomBytes, randomInt } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { MongoClient } from 'mongodb';
import { substituteVars } from '@airsim/shared/overlay';
import { startServer } from '../../server/index.js';
import { seedDesignerDb } from '../helpers/designer-fixtures.js';

const here = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(here, '../../../..');
export const GOLDEN_DIR = resolve(REPO_ROOT, 'examples/golden-store');

export const E2E = process.env.AIRSIM_E2E === '1';

const REQUIRED_IMAGES = [
  'aircode/air-proxy:0.1.0',
  'aircode/store-api:3.4.1',
  'aircode/store-api:3.6.0-dev.2',
  'aircode/store-api:3.6.0',
  'aircode/store-api:nolabel',
  'aircode/store-web:5.0.0-rc.2',
];

/** Runs the docker CLI and returns stdout. */
export function docker(args) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function ensureImages() {
  const missing = [];
  for (const img of REQUIRED_IMAGES) {
    try { docker(['image', 'inspect', img]); } catch { missing.push(img); }
  }
  if (missing.length) {
    throw new Error(
      `Missing Docker images: ${missing.join(', ')}. Run \`npm run build:proxy\` for the proxy image and `
      + '`bash examples/golden-store/fixtures/build.sh` for the golden fixture images.',
    );
  }
}

/** Reads examples/golden-store/<name>.yaml, inlines compatFile and applies overrides.
 * overrides: a function (config) => config | void, or an object merged shallowly where
 * `services` is a map { serviceId: patch } merged per service. */
export function loadGolden(name, overrides) {
  const file = resolve(GOLDEN_DIR, `${name}.yaml`);
  const { text } = substituteVars(readFileSync(file, 'utf8'), process.env);
  const config = YAML.parse(text);
  // compat rules are top-level (config.compat), matching packages/cli/src/load-config.js.
  if (typeof config.compatFile === 'string') {
    config.compat = YAML.parse(readFileSync(resolve(GOLDEN_DIR, config.compatFile), 'utf8'));
    delete config.compatFile;
  }
  if (typeof overrides === 'function') return overrides(config) || config;
  if (overrides) {
    const { services, ...rest } = overrides;
    Object.assign(config, rest);
    for (const [id, patch] of Object.entries(services || {})) {
      const svc = config.services.find((s) => s.id === id);
      if (!svc) throw new Error(`loadGolden: no service ${id} in ${name}`);
      Object.assign(svc, patch);
    }
  }
  return config;
}

/** Starts the Protocol Server in-process with a unique database and returns test helpers. */
export async function startStack(serverOverrides = {}) {
  ensureImages();
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
  const suffix = randomBytes(5).toString('hex');
  const dbName = `airsim_test_${suffix}`;
  const designerDbName = `airsim_test_designer_${suffix}`;
  const mongo = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await mongo.connect();
  await seedDesignerDb(mongo.db(designerDbName));

  const ingestPort = 4310 + randomInt(1, 500);
  const archiveTmp = mkdtempSync(`${tmpdir()}/airsim-e2e-archives-`);
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    ingestHost: '127.0.0.1',
    ingestPort,
    mongoUri: uri,
    dbName,
    designerMongoUri: uri,
    designerDbName,
    ingestUrlForProxies: `http://host.docker.internal:${ingestPort}`,
    // Expose ports are reserved per server process: give each stack its own slice of the range so
    // concurrent stacks (or a local dev server on 20000+) never hand out the same host port.
    exposePortRange: (() => { const lo = 21000 + randomInt(0, 80) * 100; return [lo, lo + 99]; })(),
    // Run archives (M3) go to a throwaway directory instead of <cwd>/.airsim/archives.
    archiveDir: archiveTmp,
    ...serverOverrides,
  });
  const base = server.adminUrl;
  const runIds = new Set();

  async function api(path, opts = {}) {
    const init = { method: opts.method || 'GET', headers: { ...(opts.headers || {}) } };
    if (opts.body !== undefined) {
      init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
      init.headers['content-type'] ??= 'application/json';
    }
    const res = await fetch(base + path, init);
    const text = await res.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* raw */ }
    if (init.method === 'POST' && path === '/api/sim/runs' && body?.runId) runIds.add(body.runId);
    return { status: res.status, body, headers: res.headers };
  }

  async function waitForStatus(runId, statuses, timeoutMs = 120000) {
    const want = Array.isArray(statuses) ? statuses : [statuses];
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      const r = await api(`/api/sim/runs/${runId}`);
      last = r.body;
      if (want.includes(last?.status)) return last;
      if (['failed', 'stopped'].includes(last?.status) && !want.includes(last.status)) {
        throw new Error(`run ${runId} ended as ${last.status}: ${JSON.stringify(last.error)}`);
      }
      await new Promise((r2) => setTimeout(r2, 500));
    }
    throw new Error(`timeout waiting for ${want.join('|')} on ${runId}; last=${last?.status}`);
  }

  async function expose(runId, serviceId, port, auth = {}) {
    const run = (await api(`/api/sim/runs/${runId}`, auth.token ? { headers: { authorization: `Bearer ${auth.token}` } } : {})).body;
    const e = (run.expose || []).find((x) => x.serviceId === serviceId && (port === undefined || x.port === port));
    if (!e) throw new Error(`no expose entry for ${serviceId}:${port}`);
    return e.url;
  }

  async function call(runId, method, path, body, headers, auth = {}) {
    const u = new URL('/call', await expose(runId, 'store-web', 3000, auth));
    u.searchParams.set('method', method);
    u.searchParams.set('path', path);
    if (body !== undefined) u.searchParams.set('body', typeof body === 'string' ? body : JSON.stringify(body));
    if (headers) u.searchParams.set('headers', JSON.stringify(headers));
    const res = await fetch(u);
    return res.json();
  }

  async function stop() {
    // Clean up only this stack's runs. Every stack has its own database, so a global prune() would
    // treat other stacks' runs (or a real local server's runs on the same Docker) as orphans.
    const { controller } = server.ctx;
    const ids = new Set(runIds);
    try {
      const { items } = await server.ctx.store.runs.list({ limit: 1000 });
      for (const r of items || []) ids.add(r._id ?? r.runId);
    } catch { /* fall back to the runs created through api() */ }
    for (const id of ids) {
      try { await controller.stopRun(id, { wait: true }); } catch { /* already stopped or gone */ }
    }
    for (const id of ids) {
      try { await controller.prune(id); } catch { /* nothing left */ }
    }
    await server.resumeIngest().catch(() => {});
    await server.close();
    try { await mongo.db(dbName).dropDatabase(); } catch { /* ignore */ }
    try { await mongo.db(designerDbName).dropDatabase(); } catch { /* ignore */ }
    await mongo.close();
    try { rmSync(archiveTmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }

  /** Returns api/call/expose with the run read through a bearer token (team/google mode). */
  function withToken(token) {
    const auth = { token };
    const bound = (opts = {}) => ({ ...opts, headers: { authorization: `Bearer ${token}`, ...(opts.headers || {}) } });
    return {
      api: (path, opts) => api(path, bound(opts)),
      call: (runId, method, path, body, headers) => call(runId, method, path, body, headers, auth),
      expose: (runId, serviceId, port) => expose(runId, serviceId, port, auth),
    };
  }

  return {
    api, waitForStatus, call, expose, withToken, docker, stop,
    pauseIngest: server.pauseIngest,
    resumeIngest: server.resumeIngest,
    adminUrl: base,
    server,
  };
}
