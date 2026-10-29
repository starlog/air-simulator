// M3 wiring (docs/m3-contracts.md §W): stub routes answer 501, unknown paths stay 404, config defaults,
// runs.js capacity/secrets hooks and server startup/close with the stub services.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { MongoClient } from 'mongodb';
import { createAdminApp, createIngestApp } from '../server/app.js';
import { loadServerConfig } from '../server/config.js';
import { startServer } from '../server/index.js';
import { HttpError } from '../server/errors.js';
import { createBodies } from '../server/bodies/index.js';
import { createTraces } from '../server/traces/index.js';
import { createLogs } from '../server/logs/index.js';
import { createCompat } from '../server/compat/index.js';
import { createDesignerWatch } from '../server/catalog/watcher.js';
import { recompileService } from '../server/runs/recompile.js';
import { createReadiness } from '../server/readiness/index.js';
import { createCapacity } from '../server/runs/capacity.js';
import { createServiceTokens } from '../server/auth/service-tokens.js';
import { createImageGc } from '../server/images/gc.js';
import { createSecrets } from '../server/secrets/index.js';
import { createArchives } from '../server/archives/index.js';
import { createScenarios } from '../server/scenarios/index.js';
import { createSwap } from '../server/runs/swap.js';
import { createExposeGateway } from '../server/expose-gateway.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';

function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
}

const close = (s) => new Promise((resolve) => {
  s.close(() => resolve());
  s.closeAllConnections?.();
});

async function call(base, method, p, body) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, body: json };
}

// Every new admin route of §S that §W wires (method, path).
const NEW_ROUTES = [
  ['GET', '/api/sim/runs/r1/events/e1/body/request'],
  ['GET', '/api/sim/runs/r1/events/e1/body/tcp-out'],
  ['GET', '/api/sim/runs/r1/traces/t1'],
  ['GET', '/api/sim/runs/r1/services/api/logs?tail=200&container=target'],
  ['GET', '/api/sim/compat'],
  ['POST', '/api/sim/compat', {}],
  ['PUT', '/api/sim/compat/rule1', {}],
  ['DELETE', '/api/sim/compat/rule1'],
  ['POST', '/api/sim/runs/r1/services/api/plan/recompile', { dryRun: true }],
  ['GET', '/api/sim/readiness?baseline=b&protocol=p&version=1.0.0'],
  ['GET', '/api/sim/admin/capacity'],
  ['GET', '/api/sim/admin/service-tokens'],
  ['POST', '/api/sim/admin/service-tokens', { name: 'ci', maintainers: [] }],
  ['DELETE', '/api/sim/admin/service-tokens/tok1'],
  ['GET', '/api/sim/archives'],
  ['GET', '/api/sim/archives/r1'],
  ['POST', '/api/sim/archives/r1/import', {}],
  ['POST', '/api/sim/runs/r1/scenarios', { scenario: { name: 's', steps: [] } }],
  ['POST', '/api/sim/runs/r1/services/api/swap', { image: 'x:1' }],
  ['GET', '/api/sim/runs/r1/assert?service=api'],
  ['POST', '/api/sim/runs/r1/services/api/ws/c1/inject', { message: 'ch › msg' }],
];

describe('admin app with stub ctx', () => {
  let server;
  let base;
  before(async () => {
    server = await listen(createAdminApp({ clientDist: '/nonexistent' }));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    if (server) await close(server);
  });

  for (const [method, p, body] of NEW_ROUTES) {
    test(`${method} ${p} answers 501 not-implemented`, async () => {
      const res = await call(base, method, p, body);
      assert.equal(res.status, 501);
      assert.equal(res.body?.code, 'not-implemented');
    });
  }

  test('unknown paths and wrong methods still answer 404', async () => {
    const cases = [
      ['GET', '/api/sim/nope'],
      ['GET', '/api/sim/runs/r1/traces'],
      ['GET', '/api/sim/runs/r1/events/e1/body'],
      ['GET', '/api/sim/runs/r1/scenarios'],
      ['GET', '/api/sim/runs/r1/services/api/swap'],
      ['PUT', '/api/sim/runs/r1/assert', {}],
      ['GET', '/api/sim/runs/r1/services/api/plan/recompile'],
      ['GET', '/api/sim/runs/r1/services/api/ws/c1/inject'],
      ['PATCH', '/api/sim/compat/rule1', {}],
      ['DELETE', '/api/sim/readiness'],
      ['GET', '/api/sim/admin/nope'],
      ['PUT', '/api/sim/admin/capacity', {}],
      ['DELETE', '/api/sim/archives/r1'],
      ['GET', '/api/sim/compat/rule1/extra'],
    ];
    for (const [method, p, body] of cases) {
      const res = await call(base, method, p, body);
      assert.equal(res.status, 404, `${method} ${p}`);
      assert.equal(res.body?.code, 'not_found', `${method} ${p}`);
    }
  });

  test('existing routes keep their behaviour', async () => {
    const health = await call(base, 'GET', '/api/sim/health');
    assert.notEqual(health.status, 404);
    assert.notEqual(health.status, 501);
  });
});

test('admin M3 routes require the admin role', async () => {
  const member = { id: 'u1', email: 'm@example.com', name: 'm', role: 'member' };
  const auth = {
    middleware: (req, res, next) => {
      req.user = { ...member };
      next();
    },
    requireAdmin: (req, res, next) => (req.user?.role === 'admin' ? next() : next(new HttpError(403, 'forbidden', 'admin role required'))),
  };
  const server = await listen(createAdminApp({ clientDist: '/nonexistent', auth }));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const [method, p] of [['GET', '/api/sim/admin/capacity'], ['GET', '/api/sim/admin/service-tokens'], ['DELETE', '/api/sim/admin/service-tokens/x']]) {
      const res = await call(base, method, p);
      assert.equal(res.status, 403, `${method} ${p}`);
    }
    // Non-admin M3 routes are reachable by members (stub answers 501).
    assert.equal((await call(base, 'GET', '/api/sim/compat')).status, 501);
    assert.equal((await call(base, 'GET', '/api/sim/readiness')).status, 501);
  } finally {
    await close(server);
  }
});

test('ingest app: PUT /ingest/v1/bodies/:eventId/:part is behind proxy auth and answers 501', async () => {
  const seen = [];
  const ingest = {
    auth(req, res, next) {
      seen.push(req.path);
      if (req.headers.authorization !== 'Bearer good') return next(new HttpError(401, 'unauthorized', 'missing bearer token'));
      req.proxy = { runId: 'r1', serviceId: 'api', tokenHash: 'h' };
      next();
    },
  };
  const server = await listen(createIngestApp({ ingest }));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const put = (part, token) => fetch(`${base}/ingest/v1/bodies/e1/${part}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: Buffer.from('hello'),
    });
    const anon = await put('request');
    assert.equal(anon.status, 401);
    for (const part of ['request', 'response', 'tcp-in', 'tcp-out']) {
      const res = await put(part, 'good');
      assert.equal(res.status, 501);
      assert.equal((await res.json()).code, 'not-implemented');
    }
    const wrong = await fetch(`${base}/ingest/v1/bodies/e1/request`, { headers: { authorization: 'Bearer good' } });
    assert.equal(wrong.status, 404);
    assert.ok(seen.length >= 6);
  } finally {
    await close(server);
  }
});

describe('runs.js capacity and secrets hooks', () => {
  const goodConfig = {
    apiVersion: 'airsim/v1',
    name: 'demo',
    protocols: [{ ref: 'shop', version: '1.2.0' }],
    services: [{ id: 'api', image: 'shop-api:1', serves: [{ protocol: 'shop', port: 8080 }] }],
  };
  const calls = [];
  const runDoc = { _id: 'r-1', name: 'demo', status: 'running', config: goodConfig, owner: { kind: 'user', id: 'local' }, services: [] };
  const ctx = {
    clientDist: '/nonexistent',
    store: { plans: { latest: async () => null } },
    controller: {
      async createRun(config, opts) {
        calls.push(['createRun', opts.name ?? config.name]);
        return { runId: 'r-1' };
      },
      async getRun() {
        return { ...runDoc, runId: 'r-1' };
      },
      async listRuns() {
        return { items: [runDoc], nextCursor: null };
      },
    },
    capacity: {
      async check(config, user) {
        calls.push(['capacity', config.name, user?.id]);
        if (config.name === 'too-big') {
          throw new HttpError(429, 'capacity-exceeded', 'no room', { requested: 2, reserved: 1, limit: 2 });
        }
      },
    },
    secrets: {
      maskRun(run, viewer) {
        calls.push(['maskRun', run.runId, viewer?.id]);
        return { ...run, masked: true };
      },
    },
  };
  let server;
  let base;
  before(async () => {
    server = await listen(createAdminApp(ctx));
    base = `http://127.0.0.1:${server.address().port}/api/sim`;
  });
  after(async () => {
    if (server) await close(server);
  });

  test('POST /runs checks capacity before creating the run', async () => {
    calls.length = 0;
    const ok = await call(base, 'POST', '/runs', { config: goodConfig });
    assert.equal(ok.status, 202);
    assert.deepEqual(calls.map((c) => c[0]), ['capacity', 'createRun']);
    assert.deepEqual(calls[0], ['capacity', 'demo', 'local']);

    calls.length = 0;
    const big = await call(base, 'POST', '/runs', { config: { ...goodConfig, name: 'too-big' } });
    assert.equal(big.status, 429);
    assert.equal(big.body.code, 'capacity-exceeded');
    assert.equal(big.body.limit, 2);
    assert.deepEqual(calls.map((c) => c[0]), ['capacity'], 'createRun is not called');
  });

  test('GET /runs/:id and GET /runs map responses through secrets.maskRun', async () => {
    calls.length = 0;
    const one = await call(base, 'GET', '/runs/r-1');
    assert.equal(one.status, 200);
    assert.equal(one.body.masked, true);
    assert.equal(one.body.runId, 'r-1');
    const list = await call(base, 'GET', '/runs');
    assert.equal(list.status, 200);
    assert.equal(list.body.items.length, 1);
    assert.equal(list.body.items[0].masked, true);
    assert.deepEqual(calls.filter((c) => c[0] === 'maskRun').map((c) => c.slice(1)), [['r-1', 'local'], ['r-1', 'local']]);
  });

  test('without capacity/secrets services runs.js behaves as before', async () => {
    const bare = { ...ctx, capacity: undefined, secrets: { maskRun: () => undefined } };
    const s = await listen(createAdminApp(bare));
    try {
      const b = `http://127.0.0.1:${s.address().port}/api/sim`;
      assert.equal((await call(b, 'POST', '/runs', { config: goodConfig })).status, 202);
      const one = await call(b, 'GET', '/runs/r-1');
      assert.equal(one.status, 200);
      assert.equal(one.body.masked, undefined);
      assert.equal(one.body.runId, 'r-1');
    } finally {
      await close(s);
    }
  });
});

describe('server config M3 keys', () => {
  test('defaults', () => {
    const c = loadServerConfig({});
    assert.deepEqual(c.allowedRegistries, []);
    assert.deepEqual(c.registryAuth, {});
    assert.equal(c.dnsStub, false);
    assert.equal(c.designerPollMs, 10000);
    assert.equal(c.memoryHeadroom, 0.8);
    assert.equal(c.serviceMaxRuns, 4);
    assert.equal(c.imageGcDays, 14);
    assert.equal(c.imageStorageQuota, 200 * 1024 ** 3);
    assert.match(c.secretKey, /^[0-9a-f]{64}$/);
    assert.equal(c.secretKeyEphemeral, true);
    assert.equal(c.archiveDir, path.resolve(process.cwd(), '.airsim', 'archives'));
    assert.equal(c.archiveDays, 90);
    assert.equal(c.archiveQuota, 500 * 1024 ** 3);
    assert.equal(c.exposeGatewayPort, undefined);
    assert.equal(c.exposeDomain, undefined);
    // A random key per process: two loads differ.
    assert.notEqual(loadServerConfig({}).secretKey, c.secretKey);
  });

  test('every env override', () => {
    const key = 'AB'.repeat(32);
    const c = loadServerConfig({
      SIM_ALLOWED_REGISTRIES: 'Registry.example.com/team/, ghcr.io/acme/',
      SIM_REGISTRY_AUTH: '{"registry.example.com":{"username":"u","password":"p"}}',
      SIM_DNS_STUB: 'true',
      SIM_DESIGNER_POLL_MS: '30s',
      SIM_MEMORY_HEADROOM: '0.5',
      SIM_SERVICE_MAX_RUNS: '7',
      SIM_IMAGE_GC_DAYS: '3',
      SIM_IMAGE_STORAGE_QUOTA: '1048576',
      SIM_SECRET_KEY: key,
      SIM_ARCHIVE_DIR: '/var/lib/airsim/archives',
      SIM_ARCHIVE_DAYS: '30',
      SIM_ARCHIVE_QUOTA: '2048',
      SIM_EXPOSE_GATEWAY_PORT: '8443',
      SIM_EXPOSE_DOMAIN: 'sim.example.com',
    });
    assert.deepEqual(c.allowedRegistries, ['registry.example.com/team/', 'ghcr.io/acme/']);
    assert.deepEqual(c.registryAuth, { 'registry.example.com': { username: 'u', password: 'p' } });
    assert.equal(c.dnsStub, true);
    assert.equal(c.designerPollMs, 30000);
    assert.equal(c.memoryHeadroom, 0.5);
    assert.equal(c.serviceMaxRuns, 7);
    assert.equal(c.imageGcDays, 3);
    assert.equal(c.imageStorageQuota, 1048576);
    assert.equal(c.secretKey, key.toLowerCase());
    assert.equal(c.secretKeyEphemeral, false);
    assert.equal(c.archiveDir, '/var/lib/airsim/archives');
    assert.equal(c.archiveDays, 30);
    assert.equal(c.archiveQuota, 2048);
    assert.equal(c.exposeGatewayPort, 8443);
    assert.equal(c.exposeDomain, 'sim.example.com');
  });

  test('malformed values are rejected without echoing secrets', () => {
    assert.throws(() => loadServerConfig({ SIM_SECRET_KEY: 'short-secret' }), (err) => /SIM_SECRET_KEY/.test(err.message) && !err.message.includes('short-secret'));
    assert.throws(() => loadServerConfig({ SIM_REGISTRY_AUTH: '{"x": "hunter2"' }), (err) => /SIM_REGISTRY_AUTH/.test(err.message) && !err.message.includes('hunter2'));
    assert.throws(() => loadServerConfig({ SIM_REGISTRY_AUTH: '[]' }), /SIM_REGISTRY_AUTH/);
    assert.throws(() => loadServerConfig({ SIM_MEMORY_HEADROOM: '0' }), /SIM_MEMORY_HEADROOM/);
    assert.throws(() => loadServerConfig({ SIM_MEMORY_HEADROOM: 'abc' }), /SIM_MEMORY_HEADROOM/);
    assert.throws(() => loadServerConfig({ SIM_DNS_STUB: 'maybe' }), /SIM_DNS_STUB/);
    assert.throws(() => loadServerConfig({ SIM_SERVICE_MAX_RUNS: '1.5' }), /SIM_SERVICE_MAX_RUNS/);
    assert.throws(() => loadServerConfig({ SIM_DESIGNER_POLL_MS: '5d' }), /SIM_DESIGNER_POLL_MS/);
  });
});

test('stub modules expose the documented functions', async () => {
  const ctx = {};
  const notImpl = (err) => err instanceof HttpError && err.status === 501 && err.code === 'not-implemented';

  const bodies = createBodies(ctx);
  await assert.rejects(bodies.put('r', 'e', 'request', null, { size: 0, sha256: '' }), notImpl);
  await assert.rejects(bodies.open('r', 'e', 'request'), notImpl);
  await bodies.remove('r');

  await assert.rejects(createTraces(ctx).getTrace('r', 't'), notImpl);

  const logs = createLogs(ctx);
  await logs.start();
  await logs.stop();
  await assert.rejects(logs.list('r', 's', {}), notImpl);

  const compat = createCompat(ctx);
  for (const fn of ['list', 'create', 'update', 'remove']) await assert.rejects(compat[fn](), notImpl);
  assert.deepEqual(await compat.rulesFor({ serverName: 'x' }), []);

  const watch = createDesignerWatch(ctx);
  await watch.start();
  await watch.stop();
  assert.deepEqual(await watch.checkOnce(), { alerts: [] });

  await assert.rejects(recompileService(ctx, 'r', 's', {}), notImpl);

  const readiness = createReadiness(ctx);
  await readiness.recordRun('r');
  await readiness.recordReport('r', 'cf-1');
  await assert.rejects(readiness.query({}), notImpl);

  const capacity = createCapacity(ctx);
  await capacity.check({}, {});
  assert.equal(typeof capacity.reservationOf({}), 'number');
  await assert.rejects(capacity.summary(), notImpl);

  const tokens = createServiceTokens(ctx);
  for (const fn of ['list', 'create', 'revoke']) await assert.rejects(tokens[fn](), notImpl);
  assert.equal(await tokens.authenticate('airsim_svc_x'), null);

  const gc = createImageGc(ctx);
  await gc.start();
  await gc.stop();
  await gc.markUsed('sha256:x');
  await gc.ensureQuota(10);
  await assert.rejects(gc.runOnce(), notImpl);

  const secrets = createSecrets(ctx);
  assert.equal(secrets.decrypt(secrets.encrypt('v')), 'v');
  const cfg = { name: 'x' };
  assert.equal(secrets.maskConfig(cfg, {}, {}), cfg);
  const run = { runId: 'r' };
  assert.equal(secrets.maskRun(run, {}), run);

  const archives = createArchives(ctx);
  await archives.start();
  await archives.stop();
  assert.equal(await archives.archiveRun('r'), null);
  for (const fn of ['list', 'open', 'importArchive']) await assert.rejects(archives[fn]('r'), notImpl);

  const scenarios = createScenarios(ctx);
  await assert.rejects(scenarios.runScenario('r', { name: 's', steps: [] }), notImpl);
  await scenarios.stop();

  await assert.rejects(createSwap(ctx).swap('r', 's', { virtual: true }), notImpl);

  const gw = createExposeGateway(ctx);
  await gw.start();
  await gw.stop();
  assert.equal(gw.url(), null);
});

describe('server startup and close with the M3 stubs', () => {
  const dbName = `airsim_test_${crypto.randomBytes(5).toString('hex')}`;
  let srv;
  before(async () => {
    srv = await startServer({ port: 0, ingestPort: 0, host: '127.0.0.1', ingestHost: '127.0.0.1', mongoUri: uri, designerMongoUri: uri, dbName });
  });
  after(async () => {
    await srv?.close();
    const c = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    try {
      await c.db(dbName).dropDatabase();
    } finally {
      await c.close();
    }
  });

  test('ctx carries every M3 service', () => {
    for (const name of ['bodies', 'traces', 'logs', 'compat', 'designerWatch', 'readiness', 'capacity', 'serviceTokens',
      'imageGc', 'secrets', 'archives', 'scenarios', 'swap', 'exposeGateway']) {
      assert.ok(srv.ctx[name] && typeof srv.ctx[name] === 'object', `ctx.${name}`);
    }
    assert.equal(typeof srv.ctx.config.secretKey, 'string');
  });

  test('new routes are mounted on the running server', async () => {
    const res = await call(srv.adminUrl, 'GET', '/api/sim/runs/r1/traces/t1');
    assert.equal(res.status, 501);
    assert.equal((await call(srv.adminUrl, 'GET', '/api/sim/readiness')).status, 501);
    const ingest = await fetch(`${srv.ingestUrl}/ingest/v1/bodies/e1/request`, { method: 'PUT', body: 'x' });
    assert.equal(ingest.status, 401, 'body upload requires a proxy token');
    const unknown = await fetch(`${srv.ingestUrl}/nope`);
    assert.equal(unknown.status, 404);
  });

  test('close stops the services and is idempotent', async () => {
    await srv.close();
    await srv.close();
  });
});
