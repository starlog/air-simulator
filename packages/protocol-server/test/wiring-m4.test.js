// M4 wiring (docs/m4-contracts.md §W): new routes are mounted, modules export the documented names, §S8 config
// defaults, hub.on and server startup/close with the M4 services. Stub behaviour (501 / no-op) is never asserted:
// the feature tasks replace the stub bodies.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createAdminApp, createIngestApp } from '../server/app.js';
import { loadServerConfig } from '../server/config.js';
import { startServer } from '../server/index.js';
import { HttpError } from '../server/errors.js';
import { createHub } from '../server/stream/hub.js';
import { createReplay } from '../server/replay/index.js';
import { createNotifier } from '../server/notify/index.js';
import { createMcpTools } from '../server/mcp/index.js';
import { createRunTls } from '../server/tls/index.js';
import { createReplayRouter } from '../server/routes/replay.js';
import { createMcpRouter } from '../server/routes/mcp.js';
import { createNotifyRouter } from '../server/routes/notify.js';
import { createIngestLoadRouter } from '../server/routes/ingest-load.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';

/**
 * A route is mounted when the answer is neither the /api catch-all 404 nor 405. `allow405` is only used for the
 * stateless MCP GET/DELETE, which the Streamable HTTP transport may legitimately answer with 405.
 */
function assertMounted(res, label, { allow405 = false } = {}) {
  const catchAll = res.status === 404 && /no such endpoint/.test(String(res.body?.error ?? res.body?.message ?? ''));
  assert.ok(!catchAll, `${label} is not mounted (catch-all 404)`);
  if (!allow405) assert.ok(res.status !== 405, `${label} method not routed`);
}

function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
}

const close = (s) => new Promise((resolve) => {
  s.close(() => resolve());
  s.closeAllConnections?.();
});

async function call(base, method, p, body, headers = {}) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10000),
  });
  // An MCP SSE stream may stay open: only its status matters here.
  if (String(res.headers.get('content-type') || '').startsWith('text/event-stream')) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, body: null };
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, body: json };
}

// Every new admin route of §S that §W wires (method, path, body, headers, assertMounted options).
const MCP_HEADERS = { accept: 'application/json, text/event-stream' };
const NEW_ROUTES = [
  ['POST', '/api/sim/runs/r1/events/e1/replay', {}],
  ['POST', '/api/sim/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, MCP_HEADERS],
  ['GET', '/api/sim/mcp', undefined, MCP_HEADERS, { allow405: true }],
  ['DELETE', '/api/sim/mcp', undefined, MCP_HEADERS, { allow405: true }],
  ['PUT', '/api/sim/baselines/b1/notify', { slack: { webhook: null } }],
];

describe('admin app: M4 routes are mounted', () => {
  let server;
  let base;
  before(async () => {
    server = await listen(createAdminApp({ clientDist: '/nonexistent' }));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    if (server) await close(server);
  });

  for (const [method, p, body, headers, opts] of NEW_ROUTES) {
    test(`${method} ${p} is mounted`, async () => {
      const res = await call(base, method, p, body, headers);
      assertMounted(res, `${method} ${p}`, opts);
    });
  }

  test('unknown neighbours still answer the catch-all 404', async () => {
    const cases = [
      ['GET', '/api/sim/runs/r1/events/e1/replay/extra'],
      ['POST', '/api/sim/runs/r1/events/e1/replayx', {}],
      ['GET', '/api/sim/mcp/extra'],
      ['POST', '/api/sim/baselines/b1/notify/extra', {}],
    ];
    for (const [method, p, body] of cases) {
      const res = await call(base, method, p, body);
      assert.equal(res.status, 404, `${method} ${p}`);
      assert.equal(res.body?.code, 'not_found', `${method} ${p}`);
    }
  });

  test('existing routes keep their behaviour', async () => {
    const health = await call(base, 'GET', '/api/sim/health');
    assert.equal(health.status, 200);
    const list = await call(base, 'GET', '/api/sim/baselines');
    assertMounted(list, 'GET /api/sim/baselines');
  });
});

test('MCP endpoint sits behind the auth middleware', async () => {
  const seen = [];
  const auth = {
    middleware: (req, res, next) => {
      seen.push(req.originalUrl);
      next(new HttpError(401, 'unauthorized', 'authentication required'));
    },
    requireAdmin: (req, res, next) => next(new HttpError(403, 'forbidden', 'admin role required')),
  };
  const server = await listen(createAdminApp({ clientDist: '/nonexistent', auth }));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const [method, p, body, headers] of NEW_ROUTES) {
      const res = await call(base, method, p, body, headers);
      assert.equal(res.status, 401, `${method} ${p}`);
    }
    assert.ok(seen.includes('/api/sim/mcp'));
  } finally {
    await close(server);
  }
});

test('ingest app: POST /ingest/v1/load/progress is mounted behind proxy auth', async () => {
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
    const progress = { reportId: 'sc-1', elapsedMs: 1000, iterations: 1, requests: 2, errors: 0, rps: 2 };
    const anon = await call(base, 'POST', '/ingest/v1/load/progress', progress);
    assert.equal(anon.status, 401);
    const res = await call(base, 'POST', '/ingest/v1/load/progress', progress, { authorization: 'Bearer good' });
    assert.ok(![401, 404, 405].includes(res.status), `load/progress: ${res.status}`);
    const wrongMethod = await fetch(`${base}/ingest/v1/load/progress`, { headers: { authorization: 'Bearer good' } });
    assert.equal(wrongMethod.status, 404);
    assert.ok(seen.includes('/load/progress'));
  } finally {
    await close(server);
  }
});

describe('server config M4 keys (§S8)', () => {
  test('defaults', () => {
    const c = loadServerConfig({});
    assert.equal(c.loadMaxConcurrency, 50);
    assert.equal(c.loadMaxDurationMs, 30 * 60 * 1000);
    assert.equal(c.egressAllowPrivate, false);
    assert.equal(c.notifyAllowHttp, false);
    assert.equal(c.mcpEnabled, true);
  });

  test('env overrides', () => {
    const c = loadServerConfig({
      SIM_LOAD_MAX_CONCURRENCY: '10',
      SIM_LOAD_MAX_DURATION: '5m',
      SIM_EGRESS_ALLOW_PRIVATE: 'true',
      SIM_NOTIFY_ALLOW_HTTP: '1',
      SIM_MCP_ENABLED: 'false',
    });
    assert.equal(c.loadMaxConcurrency, 10);
    assert.equal(c.loadMaxDurationMs, 300000);
    assert.equal(c.egressAllowPrivate, true);
    assert.equal(c.notifyAllowHttp, true);
    assert.equal(c.mcpEnabled, false);
  });

  test('malformed values are rejected', () => {
    assert.throws(() => loadServerConfig({ SIM_LOAD_MAX_CONCURRENCY: '1.5' }), /SIM_LOAD_MAX_CONCURRENCY/);
    assert.throws(() => loadServerConfig({ SIM_LOAD_MAX_CONCURRENCY: '0' }), /SIM_LOAD_MAX_CONCURRENCY/);
    assert.throws(() => loadServerConfig({ SIM_LOAD_MAX_DURATION: '2d' }), /SIM_LOAD_MAX_DURATION/);
    assert.throws(() => loadServerConfig({ SIM_EGRESS_ALLOW_PRIVATE: 'maybe' }), /SIM_EGRESS_ALLOW_PRIVATE/);
    assert.throws(() => loadServerConfig({ SIM_NOTIFY_ALLOW_HTTP: 'yes' }), /SIM_NOTIFY_ALLOW_HTTP/);
    assert.throws(() => loadServerConfig({ SIM_MCP_ENABLED: 'off' }), /SIM_MCP_ENABLED/);
  });
});

test('M4 modules expose the documented names (feature tasks fill them in)', () => {
  const ctx = { config: {} };
  const replay = createReplay(ctx);
  assert.equal(typeof replay.replay, 'function');
  const notifier = createNotifier(ctx);
  for (const fn of ['start', 'stop', 'notify']) assert.equal(typeof notifier[fn], 'function', `notifier.${fn}`);
  assert.equal(typeof createMcpTools, 'function');
  assert.equal(typeof createRunTls, 'function');
  for (const factory of [createReplayRouter, createMcpRouter, createNotifyRouter, createIngestLoadRouter]) {
    assert.equal(typeof factory, 'function', factory.name);
    assert.equal(typeof factory(ctx), 'function', `${factory.name} returns a router`);
  }
});

describe('hub.on', () => {
  test('receives run frames and global frames after delivery, then unsubscribes', () => {
    const hub = createHub();
    const seen = [];
    const written = [];
    const res = { write: (s) => { written.push(s); return true; }, end() {}, on() {} };
    hub.subscribe('r1', res);
    const off = hub.on((runId, type, data) => {
      // Delivery happens before the listener runs.
      seen.push([runId, type, data, written.length]);
    });
    assert.equal(typeof off, 'function');
    hub.publish('r1', 'run.status', { runId: 'r1', status: 'failed' });
    hub.publishGlobal('baseline.changed', { name: 'b', revision: 2, actor: 'a@example.com' });
    assert.deepEqual(seen, [
      ['r1', 'run.status', { runId: 'r1', status: 'failed' }, 1],
      ['*', 'baseline.changed', { name: 'b', revision: 2, actor: 'a@example.com' }, 1],
    ]);
    off();
    off();
    hub.publish('r1', 'run.status', { runId: 'r1', status: 'stopped' });
    assert.equal(seen.length, 2);
    assert.equal(written.length, 2, 'SSE delivery continues without listeners');
    hub.close();
  });

  test('listener errors are caught and other listeners still run', async () => {
    const hub = createHub();
    const seen = [];
    hub.on(() => {
      throw new Error('boom');
    });
    hub.on(async () => {
      throw new Error('async boom');
    });
    hub.on((runId, type) => seen.push(`${runId}:${type}`));
    assert.doesNotThrow(() => hub.publish('r1', 'alert', { kind: 'target-update' }));
    assert.doesNotThrow(() => hub.publishGlobal('alert', { kind: 'target-update' }));
    assert.deepEqual(seen, ['r1:alert', '*:alert']);
    // Give a rejected listener promise a tick: it must not surface as an unhandled rejection.
    await new Promise((resolve) => setImmediate(resolve));
    hub.close();
  });

  test('wrappers of hub.publish (M3 attach pattern) still reach hub.on listeners', () => {
    const hub = createHub();
    const seen = [];
    hub.on((runId, type) => seen.push(type));
    const original = hub.publish;
    hub.publish = function publish(runId, type, data) {
      return original.call(this, runId, type, data);
    };
    hub.publish('r1', 'conformance.finished', { reportId: 'x' });
    assert.deepEqual(seen, ['conformance.finished']);
    hub.close();
  });
});

describe('server startup and close with the M4 services', () => {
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

  test('ctx carries the M4 services and the hub supports on()', () => {
    for (const name of ['replay', 'notifier', 'mcp']) {
      assert.ok(srv.ctx[name] && typeof srv.ctx[name] === 'object', `ctx.${name}`);
    }
    assert.equal(typeof srv.ctx.replay.replay, 'function');
    assert.equal(typeof srv.ctx.notifier.start, 'function');
    assert.equal(typeof srv.ctx.notifier.stop, 'function');
    assert.equal(typeof srv.ctx.hub.on, 'function');
    assert.equal(srv.ctx.config.loadMaxConcurrency, 50);
    assert.equal(srv.ctx.config.mcpEnabled, true);
  });

  test('new routes are mounted on the running server', async () => {
    for (const [method, p, body, headers, opts] of NEW_ROUTES) {
      assertMounted(await call(srv.adminUrl, method, p, body, headers), `${method} ${p}`, opts);
    }
    const anon = await fetch(`${srv.ingestUrl}/ingest/v1/load/progress`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(anon.status, 401, 'load progress requires a proxy token');
  });

  test('close stops the services and is idempotent', async () => {
    await srv.close();
    await srv.close();
  });
});
