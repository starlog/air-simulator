// Full-body capture (docs/m3-contracts.md §X10, AC-P1-17): bodies beyond maxBodyBytes spill to files that the ingest
// client uploads with PUT /ingest/v1/bodies/:eventId/:part after the event is enqueued; JSON bodies are masked first;
// bodySampleRate keeps metadata only.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { createCapture, FULL_BODIES } from '../src/capture.js';
import { createIngestClient } from '../src/ingest-client.js';
import { forwardHttp, completeExchange } from '../src/ingress.js';

const MiB = 1024 * 1024;
const KiB = 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (buf) => createHash('sha256').update(buf).digest('hex');

async function waitFor(fn, timeoutMs = 5000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(stepMs);
  }
}

const servers = [];
const dirs = [];
const clients = [];
after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(() => r()));
  }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'airsim-bodies-'));
  dirs.push(d);
  return d;
}

function readAll(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

async function listen(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return server;
}

// Deterministic, incompressible-looking 5 MiB payload.
const BIG = (() => {
  const b = Buffer.alloc(5 * MiB);
  let x = 2463534242;
  for (let i = 0; i < b.length; i += 1) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b[i] = x & 0xff;
  }
  return b;
})();

// JSON document larger than 64 KiB with secrets at several depths.
const SECRET_DOC = {
  token: 'top-secret-token',
  items: Array.from({ length: 3000 }, (_, i) => ({ id: i, name: `item-${i}`, password: `pw-${i}-hunter2` })),
};
const SECRET_JSON = Buffer.from(JSON.stringify(SECRET_DOC));

/** In-process Target: GET /big (5 MiB binary), GET /json (large JSON with secrets), POST /echo-size. */
async function startTarget() {
  const server = await listen(async (req, res) => {
    if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': BIG.length });
      // Several writes so the proxy sees the body as a stream of chunks.
      for (let off = 0; off < BIG.length; off += 256 * KiB) res.write(BIG.subarray(off, off + 256 * KiB));
      res.end();
      return;
    }
    if (req.url === '/json') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': SECRET_JSON.length });
      res.end(SECRET_JSON);
      return;
    }
    const body = await readAll(req);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ received: body.length }));
  });
  return { port: server.address().port };
}

/**
 * Fake ingest: records decoded event batches and body uploads.
 * `state.bodyFailures` = number of body PUTs answered 503 before succeeding; `state.bodyStatus` = fixed status.
 */
async function fakeIngest() {
  const state = { bodyFailures: 0, bodyStatus: null };
  const events = [];
  const bodies = [];
  const bodyAttempts = [];
  const server = await listen(async (req, res) => {
    const raw = await readAll(req);
    const m = /^\/ingest\/v1\/bodies\/([^/]+)\/([^/]+)$/.exec(req.url);
    if (m && req.method === 'PUT') {
      bodyAttempts.push({ eventId: decodeURIComponent(m[1]), part: m[2] });
      if (state.bodyStatus) {
        res.writeHead(state.bodyStatus).end('{}');
        return;
      }
      if (state.bodyFailures > 0) {
        state.bodyFailures -= 1;
        res.writeHead(503).end('{}');
        return;
      }
      bodies.push({ eventId: decodeURIComponent(m[1]), part: m[2], headers: req.headers, bytes: raw });
      res.writeHead(201, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    if (req.url === '/ingest/v1/events') {
      const text = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
      for (const l of text.split('\n').filter(Boolean)) events.push(JSON.parse(l));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  return { url: `http://127.0.0.1:${server.address().port}`, state, events, bodies, bodyAttempts };
}

function ingestClient(url, options = {}) {
  const c = createIngestClient({ ingestUrl: url, token: 'tok-1', runId: 'r1', serviceId: 's1' }, {
    flushIntervalMs: 20,
    minBackoffMs: 20,
    maxBackoffMs: 40,
    ...options,
  });
  clients.push(c);
  return c;
}

/**
 * Minimal capturing proxy built from the real ingress pieces: forwardHttp streams both bodies through the
 * capture recorder and completeExchange enqueues the finished event.
 */
async function startProxy({ targetPort, capture, ingest }) {
  const finished = [];
  const agent = new http.Agent({ keepAlive: false });
  const server = await listen(async (req, res) => {
    const rec = capture.startHttp({ method: req.method, path: req.url, headers: req.headers, peer: { from: 'test', to: 's1' } });
    await forwardHttp({ req, res, rec, host: '127.0.0.1', port: targetPort, path: req.url, headers: req.headers, agent, timeoutMs: 5000 });
    finished.push(await completeExchange({ ingest }, rec));
  });
  return { port: server.address().port, finished };
}

function request(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: urlPath, headers: body ? { 'content-type': 'application/octet-stream', 'content-length': body.length } : {} }, async (res) => {
      resolve({ status: res.statusCode, body: await readAll(res) });
    });
    req.on('error', reject);
    req.end(body);
  });
}

describe('full body capture (§X10)', () => {
  test('a 5 MiB response keeps 64 KiB inline plus a pending bodyRef; the uploaded bytes match sha256', async () => {
    const target = await startTarget();
    const ing = await fakeIngest();
    const bodyDir = tmpDir();
    const capture = createCapture({ capture: { maxBodyBytes: 64 * KiB, fullBody: true } }, { serviceId: 's1', runId: 'r1', bodyDir });
    const ingest = ingestClient(ing.url);
    const proxy = await startProxy({ targetPort: target.port, capture, ingest });

    const r = await request(proxy.port, 'GET', '/big');
    assert.equal(r.status, 200);
    assert.equal(sha(r.body), sha(BIG), 'the client receives the full body unchanged');

    await waitFor(() => proxy.finished.length === 1);
    await ingest.flush(5000);
    await waitFor(() => ing.bodies.length === 1 && ing.events.length === 1);

    const ev = ing.events[0];
    assert.equal(ev.response.encoding, 'base64');
    assert.equal(Buffer.from(ev.response.body, 'base64').length, 64 * KiB, 'event keeps only the first 64 KiB');
    assert.deepEqual(Buffer.from(ev.response.body, 'base64'), BIG.subarray(0, 64 * KiB));
    assert.equal(ev.response.truncated, true);
    assert.equal(ev.response.bodySize, BIG.length);
    assert.deepEqual(ev.response.bodyRef, { pending: true, size: BIG.length });
    assert.equal(ev.request.bodyRef, undefined, 'a small (empty) request body is not spilled');
    assert.equal(ev.bodySampled, undefined);

    const up = ing.bodies[0];
    assert.equal(up.eventId, ev._id);
    assert.equal(up.part, 'response');
    assert.equal(up.headers.authorization, 'Bearer tok-1');
    assert.equal(up.headers['content-length'], String(BIG.length));
    assert.equal(up.headers['x-air-sha256'], sha(BIG));
    assert.equal(up.bytes.length, BIG.length);
    assert.equal(sha(up.bytes), sha(BIG));

    await waitFor(() => ingest.stats().bodies.pending === 0);
    assert.deepEqual(fs.readdirSync(bodyDir), [], 'spill file deleted after the upload');
    assert.equal(ingest.stats().bodies.uploaded, 1);
  });

  test('a large request body is uploaded as part "request"', async () => {
    const target = await startTarget();
    const ing = await fakeIngest();
    const bodyDir = tmpDir();
    const capture = createCapture({ capture: { maxBodyBytes: 64 * KiB, fullBody: true } }, { serviceId: 's1', runId: 'r1', bodyDir });
    const ingest = ingestClient(ing.url);
    const proxy = await startProxy({ targetPort: target.port, capture, ingest });

    const payload = BIG.subarray(0, MiB + 17);
    const r = await request(proxy.port, 'POST', '/echo-size', payload);
    assert.equal(JSON.parse(r.body.toString()).received, payload.length);
    await waitFor(() => proxy.finished.length === 1);
    await ingest.flush(5000);
    await waitFor(() => ing.bodies.length === 1 && ing.events.length === 1);

    const ev = ing.events[0];
    assert.deepEqual(ev.request.bodyRef, { pending: true, size: payload.length });
    assert.equal(ev.response.bodyRef, undefined);
    assert.equal(ing.bodies[0].part, 'request');
    assert.equal(sha(ing.bodies[0].bytes), sha(payload));
    assert.equal(ing.bodies[0].headers['x-air-sha256'], sha(payload));
    await waitFor(() => fs.readdirSync(bodyDir).length === 0);
  });

  test('JSON full bodies are masked before upload', async () => {
    const target = await startTarget();
    const ing = await fakeIngest();
    const bodyDir = tmpDir();
    const capture = createCapture(
      { capture: { maxBodyBytes: 64 * KiB, fullBody: true, redact: ['$..password', '$.token'] } },
      { serviceId: 's1', runId: 'r1', bodyDir },
    );
    const ingest = ingestClient(ing.url);
    const proxy = await startProxy({ targetPort: target.port, capture, ingest });

    const r = await request(proxy.port, 'GET', '/json');
    assert.equal(sha(r.body), sha(SECRET_JSON), 'the client still gets the unmasked body');
    await waitFor(() => proxy.finished.length === 1);
    await ingest.flush(5000);
    await waitFor(() => ing.bodies.length === 1 && ing.events.length === 1);

    const ev = ing.events[0];
    assert.equal(ev.response.truncated, true);
    assert.ok(!ev.response.body.includes('hunter2'), 'inline prefix is masked');
    assert.ok(!ev.response.body.includes('top-secret-token'));

    const up = ing.bodies[0];
    const text = up.bytes.toString('utf8');
    assert.ok(!text.includes('hunter2'), 'uploaded body has no password');
    assert.ok(!text.includes('top-secret-token'), 'uploaded body has no token');
    const doc = JSON.parse(text);
    assert.equal(doc.token, '****');
    assert.equal(doc.items.length, SECRET_DOC.items.length);
    assert.ok(doc.items.every((it) => it.password === '****'));
    assert.equal(doc.items[42].name, 'item-42', 'other fields are kept');
    assert.equal(up.headers['x-air-sha256'], sha(up.bytes), 'sha256 describes the masked bytes');
    assert.equal(up.headers['content-length'], String(up.bytes.length));
    assert.deepEqual(ev.response.bodyRef, { pending: true, size: up.bytes.length });
  });

  test('bodySampleRate 0 keeps metadata only (no bodies, no spill, no upload)', async () => {
    const target = await startTarget();
    const ing = await fakeIngest();
    const bodyDir = tmpDir();
    const capture = createCapture(
      { capture: { maxBodyBytes: 64 * KiB, fullBody: true, bodySampleRate: 0 } },
      { serviceId: 's1', runId: 'r1', bodyDir },
    );
    const ingest = ingestClient(ing.url);
    const proxy = await startProxy({ targetPort: target.port, capture, ingest });

    const r = await request(proxy.port, 'GET', '/big');
    assert.equal(r.body.length, BIG.length);
    await waitFor(() => proxy.finished.length === 1);
    await ingest.flush(5000);
    await waitFor(() => ing.events.length === 1);

    const ev = ing.events[0];
    assert.equal(ev.bodySampled, false);
    assert.equal('body' in ev.request, false);
    assert.equal('body' in ev.response, false);
    assert.equal(ev.response.bodySize, BIG.length);
    assert.equal(ev.response.status, 200);
    assert.equal(ev.request.method, 'GET');
    assert.equal(ev.response.bodyRef, undefined);
    await sleep(50);
    assert.equal(ing.bodyAttempts.length, 0);
    assert.deepEqual(fs.readdirSync(bodyDir), []);
  });

  test('bodySampleRate applies per event and to message events', () => {
    const rolls = [0.1, 0.9];
    const capture = createCapture({ capture: { bodySampleRate: 0.5 } }, { serviceId: 's1', runId: 'r1', random: () => rolls.shift() });
    const a = capture.startEvent({ kind: 'jsonrpc', request: { body: { jsonrpc: '2.0', id: 1, method: 'x' } } });
    a.setResponse({ body: { jsonrpc: '2.0', id: 1, result: 1 } });
    const evA = a.finish();
    assert.equal(evA.bodySampled, undefined);
    assert.equal(evA.request.body, '{"jsonrpc":"2.0","id":1,"method":"x"}');
    const b = capture.startEvent({ kind: 'jsonrpc', request: { body: { jsonrpc: '2.0', id: 2, method: 'x' } } });
    const evB = b.finish();
    assert.equal(evB.bodySampled, false);
    assert.equal('body' in evB.request, false);
    assert.ok(evB.request.bodySize > 0);
  });

  test('fullBody off (default) keeps the existing truncation and spills nothing', async () => {
    const bodyDir = tmpDir();
    const capture = createCapture({ capture: { maxBodyBytes: 1024 } }, { serviceId: 's1', runId: 'r1', bodyDir });
    const rec = capture.startHttp({ method: 'GET', path: '/x', headers: {} });
    rec.setResponse(200, { 'content-type': 'application/octet-stream' });
    rec.addResponseChunk(BIG.subarray(0, 10 * KiB));
    const ev = await rec.finish();
    assert.equal(ev.response.truncated, true);
    assert.equal(ev.response.bodyRef, undefined);
    assert.equal(ev[FULL_BODIES], undefined);
    assert.deepEqual(fs.readdirSync(bodyDir), []);
  });

  test('bodies above fullBodyMaxBytes are not spilled (fullBodyDropped)', async () => {
    const bodyDir = tmpDir();
    const capture = createCapture(
      { capture: { maxBodyBytes: 1024, fullBody: true, fullBodyMaxBytes: 8 * KiB } },
      { serviceId: 's1', runId: 'r1', bodyDir },
    );
    const rec = capture.startHttp({ method: 'GET', path: '/x', headers: {} });
    rec.setResponse(200, { 'content-type': 'application/octet-stream' });
    for (let i = 0; i < 4; i += 1) rec.addResponseChunk(BIG.subarray(i * 3 * KiB, (i + 1) * 3 * KiB));
    const ev = await rec.finish();
    assert.equal(ev.response.bodyRef, undefined);
    assert.equal(ev.response.fullBodyDropped, 'too-large');
    assert.equal(ev[FULL_BODIES], undefined);
    assert.deepEqual(fs.readdirSync(bodyDir), []);
  });

  test('failed uploads are retried with backoff; the file is deleted after success or after giving up', async () => {
    const ing = await fakeIngest();
    const dir = tmpDir();
    const ingest = ingestClient(ing.url, { bodyMaxAttempts: 3 });

    // Two 503s, then success.
    ing.state.bodyFailures = 2;
    const f1 = path.join(dir, 'e1.response');
    fs.writeFileSync(f1, BIG.subarray(0, 100 * KiB));
    const ok = await ingest.uploadBody('e1', 'response', f1, { sha256: sha(BIG.subarray(0, 100 * KiB)), size: 100 * KiB });
    assert.equal(ok, true);
    assert.equal(ing.bodyAttempts.length, 3);
    assert.equal(sha(ing.bodies[0].bytes), sha(BIG.subarray(0, 100 * KiB)));
    assert.equal(fs.existsSync(f1), false);

    // Always failing: gives up after bodyMaxAttempts and deletes the file.
    ing.state.bodyStatus = 500;
    const f2 = path.join(dir, 'e2.request');
    fs.writeFileSync(f2, 'x');
    assert.equal(await ingest.uploadBody('e2', 'request', f2, { sha256: sha(Buffer.from('x')), size: 1 }), false);
    assert.equal(ing.bodyAttempts.filter((a) => a.eventId === 'e2').length, 3);
    assert.equal(fs.existsSync(f2), false);

    // Permanent rejection: not retried.
    ing.state.bodyStatus = 413;
    const f3 = path.join(dir, 'e3.response');
    fs.writeFileSync(f3, 'y');
    assert.equal(await ingest.uploadBody('e3', 'response', f3, { size: 1 }), false);
    assert.equal(ing.bodyAttempts.filter((a) => a.eventId === 'e3').length, 1);
    assert.equal(fs.existsSync(f3), false);
    assert.equal(ingest.stats().bodies.failed, 2);
  });

  test('tcp parts carry x-air-chunks as base64 JSON', async () => {
    const ing = await fakeIngest();
    const dir = tmpDir();
    const ingest = ingestClient(ing.url);
    const f = path.join(dir, 'e9.tcp-in');
    fs.writeFileSync(f, 'hello world');
    const chunks = [{ offset: 0, length: 5, ts: 1 }, { offset: 5, length: 6, ts: 2 }];
    assert.equal(await ingest.uploadBody('e9', 'tcp-in', f, { sha256: sha(Buffer.from('hello world')), size: 11, chunks }), true);
    const up = ing.bodies[0];
    assert.equal(up.part, 'tcp-in');
    assert.deepEqual(JSON.parse(Buffer.from(up.headers['x-air-chunks'], 'base64').toString('utf8')), chunks);
    assert.equal(up.bytes.toString(), 'hello world');
  });

  test('an event that cannot be queued drops its spill files without uploading', async () => {
    const ing = await fakeIngest();
    const dir = tmpDir();
    const ingest = ingestClient(ing.url, { maxBatchBytes: 200 });
    const f = path.join(dir, 'big-event.response');
    fs.writeFileSync(f, 'z');
    const event = { _id: 'big-event', kind: 'http', request: { headers: { pad: 'p'.repeat(1000) } }, response: {} };
    Object.defineProperty(event, FULL_BODIES, { value: [{ part: 'response', file: f, size: 1, sha256: sha(Buffer.from('z')) }], enumerable: false, configurable: true });
    assert.equal(ingest.enqueue(event), false);
    await waitFor(() => !fs.existsSync(f));
    assert.equal(ing.bodyAttempts.length, 0);
  });
});
