// FR-2.3: automatic metadata probe after the Target becomes healthy (and again after a restart).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createProber } from '../src/probe.js';

const listenOn = (server, port = 0) => new Promise((r) => server.listen(port, '127.0.0.1', () => r(server.address().port)));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout waiting for condition');
};

const META = {
  schema: 'air-meta/v1',
  serverName: 'store-api',
  releaseVersion: '3.4.1',
  protocols: [{ name: 'Online Store API', version: '2.0.0', port: 8080 }],
};

/** In-process Target: /health (switchable) and /.well-known/air-meta (fails `metaFailures` times first). */
function target({ healthy = true, metaFailures = 0 } = {}) {
  const t = { healthy, metaFailures, metaHits: 0, healthHits: 0 };
  t.server = http.createServer((req, res) => {
    if (req.url === '/health') {
      t.healthHits += 1;
      res.statusCode = t.healthy ? 200 : 503;
      return res.end('ok');
    }
    if (req.url === '/.well-known/air-meta') {
      t.metaHits += 1;
      if (t.metaFailures > 0) {
        t.metaFailures -= 1;
        res.statusCode = 503;
        return res.end('starting');
      }
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify(META));
    }
    res.statusCode = 404;
    return res.end();
  });
  return t;
}

const planFor = (port, extra = {}) => ({
  system: {
    health: { http: { port, path: '/health' }, interval: 20, timeout: 500, retries: 2 },
    metaEndpoint: `:${port}/.well-known/air-meta`,
    ...extra,
  },
});

test('metadata is probed automatically once the Target is healthy; body uses `metadata`', async () => {
  const t = target();
  const port = await listenOn(t.server);
  const posted = [];
  const prober = createProber({
    plan: planFor(port),
    targetHost: '127.0.0.1',
    // Serialize exactly like the ingest client does.
    postMeta: async (r) => posted.push(JSON.parse(JSON.stringify(r))),
    metaDelayMs: 5,
  });
  prober.start();
  await until(() => posted.length === 1);
  await prober.metaIdle();
  assert.equal(prober.current().status, 'healthy');
  const body = posted[0];
  assert.deepEqual(Object.keys(body).sort(), ['attempts', 'metadata', 'ok', 'status']);
  assert.equal(body.ok, true);
  assert.equal(body.status, 200);
  assert.equal(body.attempts, 1);
  assert.deepEqual(body.metadata, META);
  // Steady healthy probes do not re-probe the metadata.
  const hits = t.healthHits;
  await until(() => t.healthHits >= hits + 3);
  assert.equal(posted.length, 1);
  assert.equal(t.metaHits, 1);
  prober.stop();
  await new Promise((r) => t.server.close(r));
});

test('no automatic probe without metaEndpoint', async () => {
  const t = target();
  const port = await listenOn(t.server);
  const posted = [];
  const plan = planFor(port);
  delete plan.system.metaEndpoint;
  const prober = createProber({ plan, targetHost: '127.0.0.1', postMeta: async (r) => posted.push(r), metaDelayMs: 5 });
  prober.start();
  await until(() => prober.current().status === 'healthy');
  await until(() => t.healthHits >= 3);
  await prober.metaIdle();
  assert.equal(posted.length, 0);
  assert.equal(t.metaHits, 0);
  prober.stop();
  await new Promise((r) => t.server.close(r));
});

test('metadata probe retries until the endpoint answers', async () => {
  const t = target({ metaFailures: 2 });
  const port = await listenOn(t.server);
  const posted = [];
  const prober = createProber({
    plan: planFor(port),
    targetHost: '127.0.0.1',
    postMeta: async (r) => posted.push(JSON.parse(JSON.stringify(r))),
    metaDelayMs: 5,
  });
  prober.start();
  await until(() => posted.length === 1);
  prober.stop();
  assert.equal(t.metaHits, 3);
  assert.equal(posted[0].ok, true);
  assert.equal(posted[0].attempts, 3);
  assert.deepEqual(posted[0].metadata, META);
  await new Promise((r) => t.server.close(r));
});

test('metadata probe gives up after metaRetries and posts the error', async () => {
  const t = target({ metaFailures: 100 });
  const port = await listenOn(t.server);
  const posted = [];
  const prober = createProber({
    plan: planFor(port),
    targetHost: '127.0.0.1',
    postMeta: async (r) => posted.push(JSON.parse(JSON.stringify(r))),
    metaRetries: 3,
    metaDelayMs: 5,
  });
  prober.start();
  await until(() => posted.length === 1);
  prober.stop();
  assert.equal(t.metaHits, 3);
  assert.equal(posted[0].ok, false);
  assert.equal(posted[0].status, 503);
  assert.equal(posted[0].error, 'HTTP 503');
  assert.equal(posted[0].attempts, 3);
  assert.equal(posted[0].metadata, undefined);
  await new Promise((r) => t.server.close(r));
});

test('metadata is probed again after a Target restart (unhealthy -> healthy)', async () => {
  const t = target();
  const port = await listenOn(t.server);
  const posted = [];
  const prober = createProber({
    plan: planFor(port),
    targetHost: '127.0.0.1',
    postMeta: async (r) => posted.push(JSON.parse(JSON.stringify(r))),
    metaDelayMs: 5,
  });
  prober.start();
  await until(() => posted.length === 1);
  await prober.metaIdle();
  t.healthy = false;
  await until(() => prober.current().status === 'unhealthy');
  assert.equal(posted.length, 1);
  t.healthy = true;
  await until(() => posted.length === 2);
  await prober.metaIdle();
  assert.equal(prober.current().status, 'healthy');
  assert.equal(posted[1].ok, true);
  assert.deepEqual(posted[1].metadata, META);
  prober.stop();
  await new Promise((r) => t.server.close(r));
});

test('probeMeta() on demand (probe.meta control command) returns the wire body', async () => {
  const t = target();
  const port = await listenOn(t.server);
  const posted = [];
  const prober = createProber({ plan: planFor(port), targetHost: '127.0.0.1', postMeta: async (r) => posted.push(r), metaDelayMs: 5 });
  const result = await prober.probeMeta();
  assert.equal(result.ok, true);
  assert.deepEqual(result.metadata, META);
  // The ack result is serialized: only `metadata` goes on the wire.
  assert.equal(JSON.stringify(result).includes('"meta"'), false);
  assert.equal(posted.length, 1);
  await new Promise((r) => t.server.close(r));
});
