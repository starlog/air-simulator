// Run archives (M3 §S12, AC-P1-16): stop → archive file with every listed entry (incl. full bodies from GridFS),
// list/download routes, archive-before-purge in the retention job, delete (events + GridFS bodies purged),
// import → the same events/bodies/metrics/reports through the query API, read-only enforcement, expiry/quota.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable, Writable } from 'node:stream';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createAdminApp } from '../server/app.js';
import { HttpError } from '../server/errors.js';
import { createBodies, BODY_BUCKET } from '../server/bodies/index.js';
import { createArchives, readTar, tarStream, parseBodyEntryName, zstdAvailable } from '../server/archives/index.js';
import { startRetention } from '../server/retention.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const DAY = 24 * 3600 * 1000;
let client;
let db;
let store;
let ctx;
let server;
let base;
let archiveDir;
const published = [];

const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const REQ_BODY = Buffer.from(JSON.stringify({ order: 'x'.repeat(5000), n: 1 }));
const RES_BODY = randomBytes(70000);
const TCP_IN = Buffer.from('hello tcp payload');

const controller = {
  async getRun(runId) {
    const run = await store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', 'not found');
    return { ...run, runId, services: await store.services.listByRun(runId) };
  },
  listRuns: (q) => store.runs.list(q),
  async stopRun(runId) {
    await store.runs.setStatus(runId, 'stopped', 'user');
    ctx.hub.publish(runId, 'run.status', { runId, status: 'stopped', reason: 'user', cleanup: null, error: null });
    return { runId, status: 'stopped', cleanup: 'done' };
  },
  async restartService(runId, serviceId) {
    return { runId, serviceId };
  },
  async deleteRun(runId) {
    await store.runs.delete(runId);
    ctx.hub.publish(runId, 'run.status', { runId, status: 'deleted' });
    return { runId, deleted: true };
  },
};

async function call(method, p, body) {
  const res = await fetch(base + p, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try {
    json = JSON.parse(buf.toString('utf8'));
  } catch {
    json = null;
  }
  return { status: res.status, body: json, raw: buf, headers: res.headers };
}

/** Reads every entry of an archive file into a Map(name → Buffer). */
async function readArchive(file) {
  const dec = file.endsWith('.zst') ? zlib.createZstdDecompress() : zlib.createGunzip();
  const entries = new Map();
  await readTar(fs.createReadStream(file).pipe(dec), async ({ name }) => {
    const chunks = [];
    return new Writable({
      write(chunk, enc, cb) {
        chunks.push(chunk);
        cb();
      },
      final(cb) {
        entries.set(name, Buffer.concat(chunks));
        cb();
      },
    });
  });
  return entries;
}

/** Metrics response with the series in a stable order (groups of one time bucket come unordered). */
const sortedMetrics = (m) => ({
  ...m,
  series: [...m.series].sort((a, b) => `${a.t}|${JSON.stringify(a.group)}`.localeCompare(`${b.t}|${JSON.stringify(b.group)}`)),
});

const ndjsonGz = (buf) => zlib.gunzipSync(buf).toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

/** Seeds a stopped-able run with services, plans, events, bodies, metrics, reports and audit entries. */
async function seedRun(runId, { status = 'running', archive, old = false } = {}) {
  const config = { apiVersion: 'airsim/v1', name: `cfg-${runId}`, ...(archive === false ? { run: { archive: false } } : {}) };
  await store.runs.create({
    _id: runId,
    name: `name-${runId}`,
    status,
    config,
    owner: { kind: 'user', id: 'local', email: 'local@localhost' },
    eventCount: 3,
  });
  await store.services.upsert(runId, 'api', { status: 'healthy', image: 'shop-api:1', tokenHash: 'secret-token-hash' });
  await store.plans.save({ runId, serviceId: 'api', revision: 1, protocols: [{ name: 'shop', operations: [] }] });
  await store.plans.save({ runId, serviceId: 'api', revision: 2, protocols: [{ name: 'shop', operations: [] }] });
  const now = Date.now();
  const t0 = old ? now - 30 * DAY : now - 60000;
  const ev = (n, over = {}) => ({
    _id: `${runId}-e${n}`,
    runId,
    serviceId: 'api',
    ts: new Date(t0 + n * 1000),
    kind: 'http',
    phase: 'closed',
    direction: 'ingress',
    peer: { from: 'driver', to: 'api' },
    operationKey: 'POST /orders',
    decision: 'bypass',
    traceId: `${runId}-t1`,
    request: { method: 'POST', path: '/orders', headers: { 'content-type': 'application/json' }, body: '{"order', bodySize: REQ_BODY.length, truncated: true },
    response: { status: 201, headers: { 'content-type': 'application/octet-stream' }, body: 'AA', bodySize: RES_BODY.length, truncated: true },
    ...over,
  });
  await store.events.insertBatch([
    ev(1),
    ev(2, { operationKey: 'GET /orders/{id}', request: { method: 'GET', path: '/orders/1', headers: {}, bodySize: 0 } }),
    ev(3, { kind: 'tcp', operationKey: 'tcp:9000', request: undefined, response: undefined, tcp: { port: 9000, bytesIn: TCP_IN.length } }),
  ]);
  await ctx.bodies.put(runId, `${runId}-e1`, 'request', Readable.from([REQ_BODY]), { size: REQ_BODY.length, sha256: sha(REQ_BODY), serviceId: 'api' });
  await ctx.bodies.put(runId, `${runId}-e1`, 'response', Readable.from([RES_BODY]), { size: RES_BODY.length, serviceId: 'api' });
  await ctx.bodies.put(runId, `${runId}-e3`, 'tcp-in', Readable.from([TCP_IN]), {
    size: TCP_IN.length,
    serviceId: 'api',
    chunks: [{ offset: 0, length: 5, ts: new Date(t0).toISOString() }, { offset: 5, length: TCP_IN.length - 5, ts: null }],
  });
  const meta = { runId, serviceId: 'api', direction: 'ingress', peer: { from: 'driver', to: 'api' }, operationKey: 'POST /orders', decision: 'bypass', statusClass: '2xx' };
  await store.metrics.insertDeltas([
    { ts: new Date(t0 + 1000), meta, count: 7, errors: 1, bytesIn: 10, bytesOut: 20, latency: [1, 2, 3] },
    { ts: new Date(t0 + 2000), meta: { ...meta, operationKey: 'GET /orders/{id}' }, count: 3, errors: 0, bytesIn: 1, bytesOut: 2, latency: [0, 3] },
  ]);
  await store.reports.save({ _id: `cf-${runId}`, runId, kind: 'conformance', status: 'finished', summary: { passed: 2, failed: 0 }, results: [{ operation: 'POST /orders', status: 'pass' }], finishedAt: new Date() });
  await store.reports.save({ _id: `sc-${runId}`, runId, kind: 'scenario', scenario: 'order-payment', status: 'finished', results: [{ operation: 'POST /orders', status: 'pass', captured: { id: '1' } }] });
  await db.collection('sim_audit').insertOne({ at: new Date(), actor: { userId: 'local', email: 'local@localhost' }, action: 'run.create', target: { kind: 'run', id: runId }, detail: null, ip: null });
}

const bodyFileCount = (runId) => db.collection(`${BODY_BUCKET}.files`).countDocuments({ 'metadata.runId': runId });
const archiveFiles = () => fs.readdirSync(archiveDir).filter((f) => !f.startsWith('.'));

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  store = createStore(db);
  await store.ensureIndexes();
  archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airsim-archives-test-'));
  ctx = {
    config: { authMode: 'local', archiveDir, archiveDays: 90, archiveQuota: 1024 ** 3, retentionDays: 7 },
    db,
    store,
    controller,
    clientDist: '/nonexistent',
    hub: {
      publish(runId, type, data) {
        published.push({ runId, type, data });
      },
    },
    log: {},
  };
  ctx.bodies = createBodies(ctx);
  ctx.archives = createArchives(ctx);
  await ctx.archives.start();
  const app = createAdminApp(ctx);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/sim`;
});

after(async () => {
  await ctx?.archives?.stop();
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  if (archiveDir) fs.rmSync(archiveDir, { recursive: true, force: true });
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

test('tar writer/reader round-trip incl. long PAX names', async () => {
  const longName = `bodies/${encodeURIComponent('e'.repeat(150) + '/é')}.request`;
  const data = randomBytes(1300);
  const tar = Buffer.concat(await Readable.from(tarStream([
    { name: 'a.json', size: 2, data: Buffer.from('{}') },
    { name: longName, size: data.length, open: () => Readable.from([data.subarray(0, 700), data.subarray(700)]) },
    { name: 'empty', size: 0, data: Buffer.alloc(0) },
  ])).toArray());
  const seen = new Map();
  // Feed the reader in odd-sized chunks.
  const chunks = [];
  for (let i = 0; i < tar.length; i += 333) chunks.push(tar.subarray(i, i + 333));
  await readTar(Readable.from(chunks), async ({ name }) => {
    const parts = [];
    return new Writable({
      write(c, e, cb) {
        parts.push(c);
        cb();
      },
      final(cb) {
        seen.set(name, Buffer.concat(parts));
        cb();
      },
    });
  });
  assert.deepEqual([...seen.keys()], ['a.json', longName, 'empty']);
  assert.ok(seen.get(longName).equals(data));
  assert.deepEqual(parseBodyEntryName(longName), { eventId: `${'e'.repeat(150)}/é`, part: 'request' });
  await assert.rejects(
    Readable.from(tarStream([{ name: 'short', size: 10, open: () => Readable.from([Buffer.from('abc')]) }])).toArray(),
    /shorter than announced/,
  );
});

test('stop writes the archive with every entry, list and download', async () => {
  const runId = 'r-20260101-arc1';
  await seedRun(runId);
  const stopped = await call('POST', `/runs/${runId}/stop`);
  assert.equal(stopped.status, 200);
  await ctx.archives.idle();

  const ext = zstdAvailable ? 'tar.zst' : 'tar.gz';
  const file = path.join(archiveDir, `${runId}.${ext}`);
  assert.ok(fs.existsSync(file), 'archive file written');
  const entries = await readArchive(file);
  for (const name of ['run.json', 'events.ndjson.gz', 'metrics.ndjson.gz', 'conformance.json', 'audit.ndjson',
    `bodies/${runId}-e1.request`, `bodies/${runId}-e1.response`, `bodies/${runId}-e3.tcp-in`]) {
    assert.ok(entries.has(name), `entry ${name}`);
  }
  assert.ok(entries.get(`bodies/${runId}-e1.request`).equals(REQ_BODY));
  assert.ok(entries.get(`bodies/${runId}-e1.response`).equals(RES_BODY));
  assert.ok(entries.get(`bodies/${runId}-e3.tcp-in`).equals(TCP_IN));
  const manifest = JSON.parse(entries.get('run.json').toString('utf8'));
  assert.equal(manifest.run._id, runId);
  assert.equal(manifest.run.status, 'stopped');
  assert.equal(manifest.services.length, 1);
  assert.equal(manifest.services[0].tokenHash, undefined, 'proxy token hashes are not archived');
  assert.equal(manifest.plans.length, 2);
  const events = ndjsonGz(entries.get('events.ndjson.gz'));
  assert.deepEqual(events.map((e) => e._id), [`${runId}-e1`, `${runId}-e2`, `${runId}-e3`]);
  assert.ok(events[0].ts.$date, 'dates are EJSON');
  assert.equal(events[0].response.bodyRef.size, RES_BODY.length);
  assert.equal(ndjsonGz(entries.get('metrics.ndjson.gz')).length, 2);
  const reports = JSON.parse(entries.get('conformance.json').toString('utf8'));
  assert.deepEqual(reports.map((r) => r.kind).sort(), ['conformance', 'scenario']);
  const audit = entries.get('audit.ndjson').toString('utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(audit.some((a) => a.action === 'run.create'));

  const list = await call('GET', '/archives');
  assert.equal(list.status, 200);
  const item = list.body.items.find((i) => i.runId === runId);
  assert.ok(item, 'listed');
  assert.equal(item.file, `${runId}.${ext}`);
  assert.equal(item.sizeBytes, fs.statSync(file).size);
  assert.equal(item.runName, `name-${runId}`);
  assert.equal(item.owner.id, 'local');
  assert.equal(item.imported, false);
  const ttl = new Date(item.expiresAt) - new Date(item.createdAt);
  assert.equal(ttl, 90 * DAY);
  const mine = await call('GET', '/archives?owner=someone-else');
  assert.equal(mine.body.items.length, 0);

  const dl = await call('GET', `/archives/${runId}`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), new RegExp(`attachment; filename="${runId}\\.tar\\.(zst|gz)"`));
  assert.ok(dl.raw.equals(fs.readFileSync(file)));
  const missing = await call('GET', '/archives/r-nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'archive-not-found');
});

test('run.archive: false opts out', async () => {
  const runId = 'r-20260101-noar';
  await seedRun(runId, { archive: false });
  assert.equal((await call('POST', `/runs/${runId}/stop`)).status, 200);
  await ctx.archives.idle();
  assert.ok(!archiveFiles().some((f) => f.startsWith(runId)));
  assert.equal(await ctx.archives.archiveRun(runId), null);
  const del = await call('DELETE', `/runs/${runId}`);
  assert.equal(del.status, 200);
  assert.ok(!archiveFiles().some((f) => f.startsWith(runId)));
  assert.equal(await bodyFileCount(runId), 0, 'bodies removed with the run');
});

test('retention archives a finished run before purging its events, then delete + import restore everything', async () => {
  const runId = 'r-20260101-arc2';
  // A finished run whose archive was never written (e.g. the server was down when it stopped).
  await seedRun(runId, { status: 'stopped', old: true });
  const before = {
    events: (await call('GET', `/runs/${runId}/events?limit=100`)).body.items,
    metrics: sortedMetrics((await call('GET', `/runs/${runId}/metrics?step=5m&groupBy=operation`)).body),
    conformance: (await call('GET', `/runs/${runId}/conformance`)).body.items,
    scenario: (await call('GET', `/runs/${runId}/scenarios/sc-${runId}`)).body,
  };
  assert.equal(before.events.length, 3);
  assert.ok(!archiveFiles().some((f) => f.startsWith(runId)));

  const retention = startRetention(ctx);
  retention.stop();
  const result = await retention.runOnce();
  assert.ok(result, 'retention ran');
  assert.ok(result.events >= 3, 'old events purged');
  assert.deepEqual(result.archives.archived.includes(runId), true);
  assert.ok(archiveFiles().some((f) => f.startsWith(`${runId}.tar.`)), 'archived before the purge');
  assert.equal((await call('GET', `/runs/${runId}/events`)).body.items.length, 0);

  // Delete the run: events/bodies leave the database, the archive stays.
  const del = await call('DELETE', `/runs/${runId}`);
  assert.equal(del.status, 200);
  assert.equal(await bodyFileCount(runId), 0, 'GridFS bodies purged');
  assert.equal(await db.collection('events').countDocuments({ runId }), 0);
  assert.equal((await call('GET', `/runs/${runId}`)).status, 404);

  // Import → read-only run with the same data.
  const imp = await call('POST', `/archives/${runId}/import`);
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.deepEqual(imp.body, { runId, events: 3, metrics: 2, reports: 2, bodies: 3 });
  const run = await call('GET', `/runs/${runId}`);
  assert.equal(run.status, 200);
  assert.equal(run.body.archived, true);
  assert.equal(run.body.status, 'stopped');
  assert.equal(run.body.services.length, 1);
  assert.equal(run.body.services[0].planRevision, 2);
  assert.equal(run.body.services[0].tokenHash, undefined);

  const events = (await call('GET', `/runs/${runId}/events?limit=100`)).body.items;
  const strip = (e) => {
    const { request, response, tcp, ...rest } = e;
    return rest;
  };
  assert.deepEqual(events.map(strip), before.events.map(strip));
  const e1 = (await call('GET', `/runs/${runId}/events/${runId}-e1`)).body;
  assert.equal(e1.response.bodyRef.size, RES_BODY.length);
  assert.equal(e1.request.bodyRef.sha256, sha(REQ_BODY));
  const reqBody = await call('GET', `/runs/${runId}/events/${runId}-e1/body/request`);
  assert.equal(reqBody.status, 200);
  assert.ok(reqBody.raw.equals(REQ_BODY));
  const resBody = await call('GET', `/runs/${runId}/events/${runId}-e1/body/response`);
  assert.ok(resBody.raw.equals(RES_BODY));
  const tcpBody = await call('GET', `/runs/${runId}/events/${runId}-e3/body/tcp-in`);
  assert.ok(tcpBody.raw.equals(TCP_IN));
  const e3 = (await call('GET', `/runs/${runId}/events/${runId}-e3`)).body;
  assert.equal(e3.tcp.payload.in.chunks.length, 2);

  assert.equal(before.metrics.series.length, 2);
  assert.deepEqual(sortedMetrics((await call('GET', `/runs/${runId}/metrics?step=5m&groupBy=operation`)).body), before.metrics);
  assert.deepEqual((await call('GET', `/runs/${runId}/conformance`)).body.items, before.conformance);
  assert.deepEqual((await call('GET', `/runs/${runId}/scenarios/sc-${runId}`)).body, before.scenario);

  const listed = (await call('GET', '/archives')).body.items.find((i) => i.runId === runId);
  assert.equal(listed.imported, true);

  // Imported data is kept by the retention job.
  const again = await retention.runOnce();
  assert.ok(again);
  assert.equal((await call('GET', `/runs/${runId}/events`)).body.items.length, 3);

  // Read-only enforcement.
  const stop = await call('POST', `/runs/${runId}/stop`);
  assert.equal(stop.status, 409);
  assert.equal(stop.body.code, 'run-archived');
  const restart = await call('POST', `/runs/${runId}/services/api/restart`);
  assert.equal(restart.status, 409);
  assert.equal(restart.body.code, 'run-archived');
  const twice = await call('POST', `/archives/${runId}/import`);
  assert.equal(twice.status, 409);
  assert.equal(twice.body.code, 'run-exists');

  // The archive of an imported run is never rewritten; deleting the restored copy keeps the archive.
  const stat = fs.statSync(path.join(archiveDir, listed.file));
  await ctx.archives.archiveRun(runId);
  assert.equal(fs.statSync(path.join(archiveDir, listed.file)).mtimeMs, stat.mtimeMs);
  assert.equal((await call('DELETE', `/runs/${runId}`)).status, 200);
  assert.ok(fs.existsSync(path.join(archiveDir, listed.file)));
  assert.equal(await bodyFileCount(runId), 0);
});

test('delete archives a finished run first when no archive exists', async () => {
  const runId = 'r-20260101-arc3';
  await seedRun(runId, { status: 'failed' });
  assert.equal((await call('DELETE', `/runs/${runId}`)).status, 200);
  assert.ok(archiveFiles().some((f) => f.startsWith(`${runId}.tar.`)));
  const imp = await call('POST', `/archives/${runId}/import`);
  assert.equal(imp.status, 200);
  assert.equal(imp.body.events, 3);
  assert.equal((await call('GET', `/runs/${runId}`)).body.status, 'failed');
});

test('gzip fallback archives import too', async () => {
  const runId = 'r-20260101-gz01';
  await seedRun(runId, { status: 'stopped' });
  const gz = createArchives(ctx, { compression: 'gzip' });
  const r = await gz.archiveRun(runId);
  assert.equal(r.file, `${runId}.tar.gz`);
  const head = fs.readFileSync(path.join(archiveDir, r.file)).subarray(0, 2);
  assert.deepEqual([...head], [0x1f, 0x8b]);
  await store.runs.delete(runId);
  await ctx.bodies.remove(runId);
  const out = await gz.importArchive(runId, { id: 'local', email: 'local@localhost' });
  assert.deepEqual(out, { runId, events: 3, metrics: 2, reports: 2, bodies: 3 });
  const read = await ctx.bodies.read(runId, `${runId}-e1`, 'response');
  assert.ok(read.equals(RES_BODY));
  // A later zstd archive of the same run supersedes the gzip one.
  if (zstdAvailable) {
    await store.runs.update(runId, { archived: false });
    const z = await ctx.archives.archiveRun(runId);
    assert.equal(z.file, `${runId}.tar.zst`);
    assert.ok(!fs.existsSync(path.join(archiveDir, `${runId}.tar.gz`)));
  }
});

test('a corrupt archive is rejected and nothing is restored', async () => {
  const runId = 'r-20260101-bad1';
  const file = `${runId}.tar.gz`;
  fs.writeFileSync(path.join(archiveDir, file), zlib.gzipSync(Buffer.from('not a tar archive at all'.repeat(40))));
  await db.collection('archives').insertOne({ _id: runId, file, sizeBytes: 10, createdAt: new Date(), expiresAt: null, runName: null, owner: null });
  const r = await call('POST', `/archives/${runId}/import`);
  assert.equal(r.status, 422);
  assert.equal(r.body.code, 'archive-invalid');
  assert.equal(await store.runs.get(runId), null);
});

test('expired archives and archives over the quota are removed (oldest first)', async () => {
  const mk = async (runId, createdAt, expiresAt, size = 100) => {
    const file = `${runId}.tar.gz`;
    fs.writeFileSync(path.join(archiveDir, file), Buffer.alloc(size));
    await db.collection('archives').insertOne({ _id: runId, file, sizeBytes: size, createdAt, expiresAt, runName: null, owner: null });
  };
  await db.collection('archives').deleteMany({});
  for (const f of archiveFiles()) fs.rmSync(path.join(archiveDir, f));
  const now = Date.now();
  await mk('r-exp', new Date(now - 100 * DAY), new Date(now - DAY));
  await mk('r-old', new Date(now - 3 * DAY), new Date(now + DAY));
  await mk('r-mid', new Date(now - 2 * DAY), new Date(now + DAY));
  await mk('r-new', new Date(now - DAY), new Date(now + DAY));
  ctx.config.archiveQuota = 250;
  try {
    const out = await ctx.archives.cleanup();
    assert.deepEqual(out.expired, ['r-exp']);
    assert.deepEqual(out.overQuota, ['r-old']);
  } finally {
    ctx.config.archiveQuota = 1024 ** 3;
  }
  assert.deepEqual(archiveFiles().sort(), ['r-mid.tar.gz', 'r-new.tar.gz']);
  assert.deepEqual((await call('GET', '/archives')).body.items.map((i) => i.runId), ['r-new', 'r-mid']);
});
