// Container log collector, query and route (docs/m3-contracts.md §S3).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createLogs } from '../server/logs/index.js';
import { createLogsRouter } from '../server/routes/logs.js';
import { createDocker } from '../server/runs/docker.js';
import { errorMiddleware, HttpError } from '../server/errors.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${crypto.randomBytes(5).toString('hex')}`;
let client;
let db;

before(async () => {
  client = await MongoClient.connect(uri);
  db = client.db(dbName);
});
after(async () => {
  await db?.dropDatabase();
  await client?.close();
});

/** Fake docker adapter: per container a growing text; honours `since` only as a recorded argument. */
function fakeDocker() {
  const out = new Map();
  const calls = [];
  return {
    out,
    calls,
    logs: async (id, opts = {}) => {
      calls.push({ id, opts });
      if (!out.has(id)) throw new Error('no such container');
      return out.get(id);
    },
  };
}

describe('container logs collector', () => {
  test('collects new lines once, per container, and survives a failing container', async () => {
    const runId = `r${crypto.randomBytes(3).toString('hex')}`;
    await db.collection('services').insertMany([
      { _id: `${runId}/api`, runId, serviceId: 'api', status: 'running', docker: { targetId: 'T1', proxyId: 'P1' } },
      { _id: `${runId}/bad`, runId, serviceId: 'bad', status: 'running', docker: { targetId: 'GONE' } },
    ]);
    const docker = fakeDocker();
    docker.out.set('T1', 'hello\nworld\n');
    docker.out.set('P1', 'proxy up\n');
    const logs = createLogs({ db, docker, config: { retentionDays: 1 }, log: { warn() {} } });
    await logs.pollOnce();
    await logs.pollOnce(); // idle poll: no duplicates
    docker.out.set('T1', 'hello\nworld\nthird\n');
    await logs.pollOnce();

    const target = await logs.list(runId, 'api', { container: 'target' });
    assert.deepEqual(target.items.map((i) => i.line), ['hello', 'world', 'third']);
    assert.equal(target.items[0].stream, 'stdout');
    assert.ok(!Number.isNaN(Date.parse(target.items[0].ts)));
    const proxy = await logs.list(runId, 'api', { container: 'proxy' });
    assert.deepEqual(proxy.items.map((i) => i.line), ['proxy up']);
    const all = await logs.list(runId, 'api');
    assert.equal(all.items.length, 4);
    assert.deepEqual((await logs.list(runId, 'bad')).items, []);
    assert.ok(docker.calls.some((c) => c.id === 'T1' && c.opts.since != null), 'later polls pass since');
  });

  test('a removed container (404) is polled once and not warned about again', async () => {
    const runId = `r${crypto.randomBytes(3).toString('hex')}`;
    await db.collection('services').insertOne({ _id: `${runId}/x`, runId, serviceId: 'x', status: 'running', docker: { targetId: 'RM' } });
    const calls = [];
    const warns = [];
    // Same error shape as the real adapter (server/runs/docker.js toHttpError).
    const docker = { logs: async (id) => { calls.push(id); throw new HttpError(502, 'docker-error', 'no such container', { engineStatus: 404 }); } };
    const logs = createLogs({ db, docker, config: {}, log: { warn: (...a) => warns.push(a) } });
    await logs.pollOnce();
    await logs.pollOnce();
    assert.equal(calls.filter((c) => c === 'RM').length, 1);
    assert.equal(warns.length, 0);
  });

  test('tail, since and validation', async () => {
    const runId = `r${crypto.randomBytes(3).toString('hex')}`;
    const t0 = Date.now() - 60000;
    await db.collection('container_logs').insertMany(
      [1, 2, 3, 4, 5].map((n) => ({ runId, serviceId: 's', container: 'target', ts: new Date(t0 + n * 1000), stream: 'stdout', line: `l${n}` })),
    );
    const logs = createLogs({ db, docker: fakeDocker(), config: {} });
    assert.deepEqual((await logs.list(runId, 's', { tail: 2 })).items.map((i) => i.line), ['l4', 'l5']);
    const since = new Date(t0 + 3000).toISOString();
    assert.deepEqual((await logs.list(runId, 's', { since })).items.map((i) => i.line), ['l4', 'l5']);
    await assert.rejects(logs.list(runId, 's', { tail: 0 }), { status: 400 });
    await assert.rejects(logs.list(runId, 's', { since: 'nope' }), { status: 400 });
    await assert.rejects(logs.list(runId, 's', { container: 'x' }), { status: 400 });
  });

  test('start creates TTL index and stop is idempotent', async () => {
    const logs = createLogs({ db, docker: fakeDocker(), config: { retentionDays: 2 } });
    await logs.start();
    await logs.stop();
    await logs.stop();
    const idx = await db.collection('container_logs').indexes();
    assert.equal(idx.find((i) => i.name === 'ts_ttl')?.expireAfterSeconds, 2 * 86400);
  });
});

describe('logs route', () => {
  let server;
  let base;
  const runId = 'route-run';
  before(async () => {
    await db.collection('container_logs').insertOne({ runId, serviceId: 'api', container: 'target', ts: new Date(), stream: 'stdout', line: 'x' });
    const ctx = {
      store: { runs: { get: async (id) => (id === runId ? { _id: id } : null) } },
      logs: createLogs({ db, docker: fakeDocker(), config: {} }),
    };
    const app = express();
    app.use('/api/sim/runs', createLogsRouter(ctx));
    app.use(errorMiddleware);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}/api/sim/runs`;
  });
  after(() => new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); }));

  test('returns items, 404 for unknown run, 400 for bad query', async () => {
    let res = await fetch(`${base}/${runId}/services/api/logs?tail=200&container=target`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).items.map((i) => i.line), ['x']);
    res = await fetch(`${base}/nope/services/api/logs`);
    assert.equal(res.status, 404);
    res = await fetch(`${base}/${runId}/services/api/logs?tail=abc`);
    assert.equal(res.status, 400);
  });
});

const dockerTest = process.env.AIRSIM_DOCKER_TESTS === '1' ? test : test.skip;

dockerTest('docker: collects output of a real alpine container', async () => {
  const docker = createDocker({});
  const image = 'alpine:3';
  if (!(await docker.imageInspect(image))) return; // never pull from external networks
  const runId = `t${crypto.randomBytes(3).toString('hex')}`;
  const labels = { 'io.aircode.sim.run': runId };
  const created = await docker.createContainer({ name: `airsim-logs-${runId}`, image, cmd: ['sh', '-c', 'echo log-line-one; echo log-line-two'], labels });
  const id = created?.id || created;
  try {
    await docker.start(id);
    await new Promise((r) => setTimeout(r, 1500));
    await db.collection('services').insertOne({ _id: `${runId}/svc`, runId, serviceId: 'svc', status: 'exited', docker: { targetId: id } });
    const logs = createLogs({ db, docker, config: {} });
    await logs.pollOnce();
    const { items } = await logs.list(runId, 'svc', { container: 'target' });
    assert.deepEqual(items.map((i) => i.line), ['log-line-one', 'log-line-two']);
  } finally {
    await docker.remove(id, { force: true }).catch(() => {});
  }
});
