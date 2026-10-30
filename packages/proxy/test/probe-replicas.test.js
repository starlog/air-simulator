// Health probes on a replicated service (M4 §X5 follow-up): the prober uses the shared Target pool and probes the
// first healthy replica, so a replica 0 that is down does not make the service unhealthy while other replicas are up.
// In-process Targets on 127.0.0.1 with distinct ports (pool entries `host:port`).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createProber } from '../src/probe.js';
import { createTargetPool, targetPoolOf } from '../src/targets.js';

const closers = [];
after(async () => {
  for (const c of closers.reverse()) await c().catch(() => {});
});

const listen = (server) =>
  new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

/** A port nothing listens on (connection refused). */
async function deadPort() {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}

/** In-process Target replica answering /health (status switchable) and /.well-known/air-meta. */
async function replica(name, { status = 200 } = {}) {
  const t = { name, status, healthHits: 0, metaHits: 0 };
  t.server = http.createServer((req, res) => {
    if (req.url === '/health') {
      t.healthHits += 1;
      res.statusCode = t.status;
      return res.end(name);
    }
    if (req.url === '/.well-known/air-meta') {
      t.metaHits += 1;
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ schema: 'air-meta/v1', serverName: name }));
    }
    res.statusCode = 404;
    return res.end();
  });
  t.port = await listen(t.server);
  closers.push(() => new Promise((r) => t.server.close(() => r())));
  return t;
}

const healthPlan = (extra = {}) => ({
  system: { health: { http: { port: 1, path: '/health' }, interval: 10000, timeout: 500, retries: 1 }, ...extra },
});

function startedProber(deps) {
  const prober = createProber({ autoMeta: false, ...deps });
  // start() runs one tick; tests drive further ticks themselves (long interval).
  prober.start();
  closers.push(async () => prober.stop());
  return prober;
}

async function settle(prober) {
  const end = Date.now() + 3000;
  while (prober.current().status === 'starting' && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
}

test('replica 0 down, replica 1 up: the service is healthy and replica 0 is marked down', async () => {
  const dead = await deadPort();
  const up = await replica('r1');
  const pool = createTargetPool([`127.0.0.1:${dead}`, `127.0.0.1:${up.port}`]);
  const prober = startedProber({ plan: healthPlan(), targetHost: '127.0.0.1', targets: pool });
  await settle(prober);
  assert.equal(prober.current().status, 'healthy');
  assert.equal(prober.current().detail, 'HTTP 200');
  assert.equal(up.healthHits, 1);
  assert.equal(pool.isDown(0), true, 'the refusing replica is marked down in the shared pool');
  // The next probe goes straight to the first healthy replica.
  assert.deepEqual(pool.first(), { host: '127.0.0.1', port: up.port, replica: 1 });
  await prober.tick();
  assert.equal(prober.current().status, 'healthy');
  assert.equal(up.healthHits, 2);
});

test('all replicas failing: unhealthy with the detail of the first replica', async () => {
  const dead = await deadPort();
  const bad = await replica('r1', { status: 503 });
  const pool = createTargetPool([`127.0.0.1:${dead}`, `127.0.0.1:${bad.port}`]);
  const prober = startedProber({ plan: healthPlan(), targetHost: '127.0.0.1', targets: pool });
  await settle(prober);
  assert.equal(prober.current().status, 'unhealthy');
  assert.match(prober.current().detail, /ECONNREFUSED/);
  assert.equal(bad.healthHits, 1, 'the other replica was tried too');
  assert.equal(pool.isDown(1), false, 'an HTTP error status does not mark a replica down');
});

test('healthy replica 0 is probed first; other replicas are not contacted', async () => {
  const r0 = await replica('r0');
  const r1 = await replica('r1');
  const pool = createTargetPool([`127.0.0.1:${r0.port}`, `127.0.0.1:${r1.port}`]);
  const prober = startedProber({ plan: healthPlan(), targetHost: '127.0.0.1', targets: pool });
  await settle(prober);
  await prober.tick();
  assert.equal(prober.current().status, 'healthy');
  assert.equal(r0.healthHits, 2);
  assert.equal(r1.healthHits, 0);
});

test('tcp health check uses the first healthy replica', async () => {
  const dead = await deadPort();
  const up = await replica('r1');
  const pool = createTargetPool([`127.0.0.1:${dead}`, `127.0.0.1:${up.port}`]);
  const plan = { system: { health: { tcp: { port: 1 }, interval: 10000, timeout: 500, retries: 1 } } };
  const prober = startedProber({ plan, targetHost: '127.0.0.1', targets: pool });
  await settle(prober);
  assert.equal(prober.current().status, 'healthy');
  assert.equal(prober.current().detail, 'tcp connect ok');
});

test('metadata probe goes to a healthy replica', async () => {
  const dead = await deadPort();
  const up = await replica('r1');
  const pool = createTargetPool([`127.0.0.1:${dead}`, `127.0.0.1:${up.port}`]);
  const posted = [];
  const prober = createProber({
    plan: healthPlan({ metaEndpoint: ':1/.well-known/air-meta' }),
    targetHost: '127.0.0.1',
    targets: pool,
    autoMeta: false,
    metaRetries: 1,
    postMeta: async (r) => posted.push(r),
  });
  const r = await prober.probeMeta();
  assert.equal(r.ok, true);
  assert.deepEqual(r.metadata, { schema: 'air-meta/v1', serverName: 'r1' });
  assert.equal(up.metaHits, 1);
  assert.equal(posted.length, 1);
});

test('the prober shares the cfg pool (AIRSIM_TARGET_HOSTS) with the other listeners', async () => {
  const dead = await deadPort();
  const up = await replica('r1');
  const cfg = { serviceId: 'svc', targetHost: '127.0.0.1', targetHosts: [`127.0.0.1:${dead}`, `127.0.0.1:${up.port}`] };
  const prober = startedProber({ cfg, plan: healthPlan(), targetHost: '127.0.0.1' });
  await settle(prober);
  assert.equal(prober.current().status, 'healthy');
  assert.equal(targetPoolOf({ cfg }, '127.0.0.1').isDown(0), true, 'the shared pool learned that replica 0 is down');
});

test('single Target: probes targetHost on the health port, unchanged', async () => {
  const t = await replica('only');
  const plan = { system: { health: { http: { port: t.port, path: '/health' }, interval: 10000, timeout: 500, retries: 1 } } };
  const prober = startedProber({ plan, targetHost: '127.0.0.1', cfg: { targetHost: '127.0.0.1' } });
  await settle(prober);
  assert.equal(prober.current().status, 'healthy');
  assert.equal(t.healthHits, 1);

  // A single Target that is down is unhealthy (no other host is tried).
  const dead = await deadPort();
  const plan2 = { system: { health: { http: { port: dead, path: '/health' }, interval: 10000, timeout: 500, retries: 1 } } };
  const p2 = startedProber({ plan: plan2, targetHost: '127.0.0.1' });
  await settle(p2);
  assert.equal(p2.current().status, 'unhealthy');
  assert.match(p2.current().detail, /ECONNREFUSED/);
});
