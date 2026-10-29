// Contract test for full-body storage (M3 §S1): the exact PUT produced by the proxy ingest client
// (packages/proxy/src/ingest-client.js uploadBody, imported by relative path) against the real ingest app,
// body-before-event and event-before-body, sha256 checks, download, NDJSON/HAR export and heartbeat spool stats.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createIngestApp } from '../server/app.js';
import { createIngest } from '../server/ingest/index.js';
import { createBodies, BODY_BUCKET } from '../server/bodies/index.js';
import { createBodiesRouter } from '../server/routes/bodies.js';
import { createEventsRouter } from '../server/routes/events.js';
import { errorMiddleware } from '../server/errors.js';
import { createIngestClient } from '../../proxy/src/ingest-client.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const FULL_BODIES = Symbol.for('airsim.fullBodies');
let client;
let db;
let store;
let ctx;
let ingestServer;
let adminServer;
let ingestBase;
let adminBase;
let tmpDir;
let svcSeq = 0;
const clients = [];

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

/** A fresh service of run r1 with its own token and proxy ingest client (keeps the per-token rate limit low). */
async function newProxy(options = {}) {
  svcSeq += 1;
  const serviceId = `svc${svcSeq}`;
  await store.services.upsert('r1', serviceId, {});
  const token = await ctx.ingest.issueToken('r1', serviceId);
  const ic = createIngestClient(
    { ingestUrl: ingestBase, token },
    { flushIntervalMs: 10, minBackoffMs: 10, maxBackoffMs: 50, bodyMaxAttempts: 3, ...options },
  );
  clients.push(ic);
  return { serviceId, token, ic };
}

/** Writes a spill file like capture.js does and returns its upload descriptor. */
function spill(name, buf) {
  const file = path.join(tmpDir, name);
  fs.writeFileSync(file, buf);
  return { file, size: buf.length, sha256: sha(buf) };
}

function httpEvent(id, serviceId, over = {}) {
  return {
    _id: id,
    runId: 'r1',
    serviceId,
    ts: new Date().toISOString(),
    kind: 'http',
    phase: 'closed',
    direction: 'ingress',
    peer: { from: 'driver', to: serviceId },
    operationKey: 'POST /upload',
    decision: 'bypass',
    request: { method: 'POST', path: '/upload', headers: { 'content-type': 'application/json' }, body: '{"a', bodySize: 10, truncated: true },
    response: { status: 200, headers: { 'content-type': 'application/octet-stream' }, body: 'AAAA', bodySize: 10, truncated: true, encoding: 'base64' },
    ...over,
  };
}

const getEvent = (id) => store.events.get(id);
const bodyFiles = (eventId) => db.collection(`${BODY_BUCKET}.files`).find({ 'metadata.eventId': eventId }).toArray();

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  store = createStore(db);
  await store.ensureIndexes();
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airsim-bodies-test-'));
  ctx = {
    config: { ingestHost: '127.0.0.1', subnetPool: '10.231.0.0/16' },
    db,
    store,
    hub: { publish() {} },
    log: {},
  };
  ctx.ingest = createIngest(ctx);
  ctx.bodies = createBodies(ctx);
  await store.runs.create({ _id: 'r1', status: 'running' });

  ingestServer = createIngestApp(ctx).listen(0, '127.0.0.1');
  await new Promise((r) => ingestServer.once('listening', r));
  ingestBase = `http://127.0.0.1:${ingestServer.address().port}`;

  const app = express();
  app.use('/api/sim/runs', createBodiesRouter(ctx));
  app.use('/api/sim/runs', createEventsRouter(ctx));
  app.use(errorMiddleware);
  adminServer = app.listen(0, '127.0.0.1');
  await new Promise((r) => adminServer.once('listening', r));
  adminBase = `http://127.0.0.1:${adminServer.address().port}`;
});

after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  for (const s of [ingestServer, adminServer]) {
    s?.closeAllConnections?.();
    await new Promise((r) => (s ? s.close(r) : r()));
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

test('body before event: proxy uploadBody PUT is stored, the ref is applied when the event arrives', async () => {
  const { serviceId, ic } = await newProxy();
  const buf = randomBytes(600 * 1024); // several GridFS chunks
  const d = spill('e-before.response', buf);
  const ok = await ic.uploadBody('e-before', 'response', d.file, { sha256: d.sha256, size: d.size });
  assert.equal(ok, true);
  assert.equal(fs.existsSync(d.file), false, 'the client deletes the spill file after success');
  const files = await bodyFiles('e-before');
  assert.equal(files.length, 1);
  assert.equal(files[0].length, buf.length);
  assert.equal(files[0].metadata.sha256, d.sha256);
  assert.equal(files[0].metadata.serviceId, serviceId);

  ic.enqueue(httpEvent('e-before', serviceId, {
    response: { status: 200, headers: { 'content-type': 'application/octet-stream' }, bodySize: buf.length, truncated: true, bodyRef: { pending: true, size: buf.length } },
  }));
  await ic.flush();
  const e = await getEvent('e-before');
  assert.deepEqual(e.response.bodyRef, { fileId: String(files[0]._id), size: buf.length, sha256: d.sha256 });
});

test('event before body: the PUT sets request.bodyRef on the stored event', async () => {
  const { serviceId, ic } = await newProxy();
  const buf = Buffer.from(JSON.stringify({ items: Array.from({ length: 2000 }, (_, i) => ({ i, name: `n${i}` })) }));
  ic.enqueue(httpEvent('e-after', serviceId, {
    request: { method: 'POST', path: '/upload', headers: { 'content-type': 'application/json' }, bodySize: buf.length, truncated: true, bodyRef: { pending: true, size: buf.length } },
  }));
  await ic.flush();
  assert.deepEqual((await getEvent('e-after')).request.bodyRef, { pending: true, size: buf.length });
  const d = spill('e-after.request', buf);
  assert.equal(await ic.uploadBody('e-after', 'request', d.file, { sha256: d.sha256, size: d.size }), true);
  const ref = (await getEvent('e-after')).request.bodyRef;
  assert.equal(ref.size, buf.length);
  assert.equal(ref.sha256, d.sha256);
  assert.match(ref.fileId, /^[0-9a-f]{24}$/);
  assert.equal(ref.pending, undefined);
});

test('capture flow: enqueue with full-body descriptors uploads both parts and links them', async () => {
  const { serviceId, ic } = await newProxy();
  const reqBuf = Buffer.from('{"big":"' + 'x'.repeat(100000) + '"}');
  const resBuf = randomBytes(70000);
  const ev = httpEvent('e-flow', serviceId, {
    request: { method: 'POST', path: '/upload', headers: { 'content-type': 'application/json' }, bodySize: reqBuf.length, truncated: true, bodyRef: { pending: true, size: reqBuf.length } },
    response: { status: 200, headers: { 'content-type': 'application/octet-stream' }, bodySize: resBuf.length, truncated: true, bodyRef: { pending: true, size: resBuf.length } },
  });
  const uploads = [
    { part: 'request', ...spill('e-flow.request', reqBuf), contentType: 'application/json' },
    { part: 'response', ...spill('e-flow.response', resBuf), contentType: 'application/octet-stream' },
  ];
  Object.defineProperty(ev, FULL_BODIES, { value: uploads, enumerable: false, configurable: true, writable: true });
  assert.equal(ic.enqueue(ev), true);
  await ic.flush();
  assert.equal(ic.stats().bodies.uploaded, 2);
  const e = await getEvent('e-flow');
  assert.equal(e.request.bodyRef.sha256, sha(reqBuf));
  assert.equal(e.response.bodyRef.sha256, sha(resBuf));
  assert.ok(e.request.bodyRef.fileId && e.response.bodyRef.fileId);
});

test('a closed event replacing the open one keeps the body ref', async () => {
  const { serviceId, ic } = await newProxy();
  const buf = Buffer.from('payload-'.repeat(5000));
  const pendingRes = { status: 200, headers: { 'content-type': 'text/plain' }, bodySize: buf.length, truncated: true, bodyRef: { pending: true, size: buf.length } };
  ic.enqueue(httpEvent('e-phase', serviceId, { phase: 'open', response: pendingRes }));
  await ic.flush();
  const d = spill('e-phase.response', buf);
  assert.equal(await ic.uploadBody('e-phase', 'response', d.file, { sha256: d.sha256, size: d.size }), true);
  ic.enqueue(httpEvent('e-phase', serviceId, { phase: 'closed', response: pendingRes }));
  await ic.flush();
  const e = await getEvent('e-phase');
  assert.equal(e.phase, 'closed');
  assert.equal(e.response.bodyRef.sha256, d.sha256);
  assert.equal(e.response.bodyRef.pending, undefined);
});

test('tcp payload: x-air-chunks sidecar is stored on tcp.payload.<in|out>', async () => {
  const { serviceId, ic } = await newProxy();
  const inBuf = Buffer.from('HELLO\r\nWORLD\r\n');
  const outBuf = Buffer.from('+OK\r\n');
  const ts = new Date().toISOString();
  const inChunks = [{ offset: 0, length: 7, ts }, { offset: 7, length: 7, ts }];
  const outChunks = [{ offset: 0, length: 5, ts }];
  ic.enqueue({
    _id: 'e-tcp',
    runId: 'r1',
    serviceId,
    ts,
    kind: 'tcp',
    phase: 'closed',
    direction: 'ingress',
    tcp: { bytesIn: inBuf.length, bytesOut: outBuf.length, payload: { in: { pending: true, size: inBuf.length }, out: { pending: true, size: outBuf.length }, truncated: false } },
  });
  await ic.flush();
  const di = spill('e-tcp.tcp-in', inBuf);
  const dout = spill('e-tcp.tcp-out', outBuf);
  assert.equal(await ic.uploadBody('e-tcp', 'tcp-in', di.file, { sha256: di.sha256, size: di.size, chunks: inChunks }), true);
  assert.equal(await ic.uploadBody('e-tcp', 'tcp-out', dout.file, { sha256: dout.sha256, size: dout.size, chunks: outChunks }), true);
  const e = await getEvent('e-tcp');
  assert.equal(e.tcp.payload.in.sha256, di.sha256);
  assert.equal(e.tcp.payload.in.size, inBuf.length);
  assert.deepEqual(e.tcp.payload.in.chunks, inChunks);
  assert.deepEqual(e.tcp.payload.out.chunks, outChunks);
  assert.equal(e.tcp.payload.truncated, false);

  const res = await fetch(`${adminBase}/api/sim/runs/r1/events/e-tcp/body/tcp-in`);
  assert.equal(res.status, 200);
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), inBuf);
  assert.deepEqual(JSON.parse(Buffer.from(res.headers.get('x-air-chunks'), 'base64').toString()), inChunks);
});

test('sha256 mismatch: 422 sha256-mismatch, nothing stored, the client drops the upload', async () => {
  const { token, ic } = await newProxy();
  const buf = Buffer.from('some body bytes');
  const d = spill('e-sha.response', buf);
  assert.equal(await ic.uploadBody('e-sha', 'response', d.file, { sha256: sha(Buffer.from('other')), size: d.size }), false);
  assert.equal(ic.stats().bodies.failed, 1);
  assert.equal(fs.existsSync(d.file), false);
  assert.equal((await bodyFiles('e-sha')).length, 0);

  const res = await fetch(`${ingestBase}/ingest/v1/bodies/e-sha/response`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream', 'x-air-sha256': sha(Buffer.from('nope')) },
    body: buf,
  });
  assert.equal(res.status, 422);
  assert.equal((await res.json()).code, 'sha256-mismatch');
  assert.equal((await bodyFiles('e-sha')).length, 0);
});

test('ingest PUT validation: auth, part, scope, size limit, retry replaces the copy', async () => {
  const a = await newProxy();
  const b = await newProxy();
  const put = (token, url, buf, headers = {}) =>
    fetch(`${ingestBase}/ingest/v1/bodies/${url}`, {
      method: 'PUT',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/octet-stream', ...headers },
      body: buf,
    });
  assert.equal((await put(null, 'x1/request', Buffer.from('a'))).status, 401);
  const badPart = await put(a.token, 'x1/headers', Buffer.from('a'));
  assert.equal(badPart.status, 400);
  assert.equal((await badPart.json()).code, 'invalid-part');
  const badChunks = await put(a.token, 'x1/tcp-in', Buffer.from('a'), { 'x-air-chunks': 'not-base64-json' });
  assert.equal(badChunks.status, 400);
  assert.equal((await badChunks.json()).code, 'invalid-chunks');

  // The event belongs to service a: b may not attach a body to it.
  a.ic.enqueue(httpEvent('e-scope', a.serviceId));
  await a.ic.flush();
  const forbidden = await put(b.token, 'e-scope/request', Buffer.from('x'));
  assert.equal(forbidden.status, 403);

  // A body uploaded by b for an id that later turns out to be a's event is never applied to it.
  assert.equal((await put(b.token, 'e-foreign/request', Buffer.from('foreign'))).status, 201);
  a.ic.enqueue(httpEvent('e-foreign', a.serviceId, { request: { method: 'POST', headers: {}, bodyRef: { pending: true, size: 7 } } }));
  await a.ic.flush();
  assert.deepEqual((await getEvent('e-foreign')).request.bodyRef, { pending: true, size: 7 });

  ctx.config.fullBodyMaxBytes = 16;
  try {
    const big = await put(a.token, 'e-big/request', Buffer.alloc(32, 1));
    assert.equal(big.status, 413);
    assert.equal((await big.json()).code, 'body-too-large');
  } finally {
    delete ctx.config.fullBodyMaxBytes;
  }
  assert.equal((await bodyFiles('e-big')).length, 0);

  // A retried upload of the same part replaces the earlier copy.
  const first = await put(a.token, 'e-scope/response', Buffer.from('one'));
  assert.equal(first.status, 201);
  const second = await put(a.token, 'e-scope/response', Buffer.from('two!'), { 'x-air-sha256': sha(Buffer.from('two!')) });
  assert.equal(second.status, 201);
  const j = await second.json();
  assert.equal(j.applied, true);
  const files = await bodyFiles('e-scope');
  assert.equal(files.length, 1);
  assert.equal(String(files[0]._id), j.fileId);
  assert.equal((await getEvent('e-scope')).response.bodyRef.size, 4);
});

test('download: streams the bytes as an attachment, 404 body-not-found / unknown run', async () => {
  const e = await getEvent('e-before');
  const res = await fetch(`${adminBase}/api/sim/runs/r1/events/e-before/body/response`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="e-before\.response"$/);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(Number(res.headers.get('content-length')), e.response.bodyRef.size);
  const bytes = Buffer.from(await res.arrayBuffer());
  assert.equal(sha(bytes), e.response.bodyRef.sha256);

  const json = await fetch(`${adminBase}/api/sim/runs/r1/events/e-after/body/request`);
  assert.equal(json.status, 200);
  assert.match(json.headers.get('content-type'), /application\/json/);
  assert.equal(JSON.parse(await json.text()).items.length, 2000);

  const missing = await fetch(`${adminBase}/api/sim/runs/r1/events/e-after/body/response`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, 'body-not-found');
  const noRun = await fetch(`${adminBase}/api/sim/runs/nope/events/e-before/body/response`);
  assert.equal(noRun.status, 404);
  const badPart = await fetch(`${adminBase}/api/sim/runs/r1/events/e-before/body/other`);
  assert.equal(badPart.status, 400);
});

test('export: fullBodies=true adds fullBody base64 per event; HAR uses the full text', async () => {
  const lines = async (qs) => {
    const res = await fetch(`${adminBase}/api/sim/runs/r1/events/export?${qs}`);
    assert.equal(res.status, 200);
    return (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  };
  const plain = await lines('format=ndjson');
  assert.ok(plain.length >= 5);
  assert.ok(plain.every((e) => e.fullBody === undefined));

  const full = await lines('format=ndjson&fullBodies=true');
  const byId = new Map(full.map((e) => [e._id, e]));
  const before = byId.get('e-before');
  const stored = Buffer.from(await (await fetch(`${adminBase}/api/sim/runs/r1/events/e-before/body/response`)).arrayBuffer());
  assert.equal(before.fullBody.response, stored.toString('base64'));
  assert.equal(before.fullBody.request, undefined);
  const flow = byId.get('e-flow');
  assert.ok(flow.fullBody.request && flow.fullBody.response);
  assert.equal(sha(Buffer.from(flow.fullBody.request, 'base64')), flow.request.bodyRef.sha256);
  assert.equal(sha(Buffer.from(flow.fullBody.response, 'base64')), flow.response.bodyRef.sha256);
  // Events without a stored body are unchanged.
  assert.equal(byId.get('e-foreign').fullBody, undefined);

  const har = await (await fetch(`${adminBase}/api/sim/runs/r1/events/export?format=har`)).json();
  const reqTexts = har.log.entries.map((x) => x.request.postData?.text).filter(Boolean);
  const afterText = reqTexts.find((t) => t.startsWith('{"items"'));
  assert.ok(afterText, 'HAR request text is the full stored JSON body');
  assert.equal(JSON.parse(afterText).items.length, 2000);
  const binary = har.log.entries.find((x) => x.response.content.encoding === 'base64' && x.response.content.text === before.fullBody.response);
  assert.ok(binary, 'binary full body is base64 in HAR content');
});

test('heartbeat: spool stats from the proxy client are stored on the service', async () => {
  const spoolDir = fs.mkdtempSync(path.join(tmpDir, 'spool-'));
  const { serviceId, ic } = await newProxy({ spoolDir });
  assert.equal(await ic.heartbeat({ epoch: 1, queue: 3, dropped: 1, counters: [] }), true);
  let svc = await store.services.get('r1', serviceId);
  assert.deepEqual(svc.proxy.spool, ic.spoolStats());
  assert.equal(typeof svc.proxy.spool.bytes, 'number');
  assert.equal(typeof svc.proxy.spool.segments, 'number');
  assert.equal(svc.proxy.queue, 3);
  assert.equal(svc.proxy.dropped, 1);

  assert.equal(await ic.post('/heartbeat', { epoch: 1, counters: [], spool: { bytes: 8192, segments: 2 } }).then(() => true), true);
  svc = await store.services.get('r1', serviceId);
  assert.deepEqual(svc.proxy.spool, { bytes: 8192, segments: 2 });

  const plain = await newProxy();
  assert.equal(await plain.ic.heartbeat({ epoch: 1, counters: [] }), true);
  svc = await store.services.get('r1', plain.serviceId);
  assert.equal(svc.proxy.spool, null);
});

test('remove(runId) deletes every stored body of the run', async () => {
  await ctx.bodies.remove('r1');
  assert.equal(await db.collection(`${BODY_BUCKET}.files`).countDocuments({ 'metadata.runId': 'r1' }), 0);
  assert.equal(await db.collection(`${BODY_BUCKET}.chunks`).countDocuments({}), 0);
  const res = await fetch(`${adminBase}/api/sim/runs/r1/events/e-before/body/response`);
  assert.equal(res.status, 404);
});
