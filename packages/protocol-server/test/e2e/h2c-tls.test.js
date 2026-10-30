// M4 acceptance: h2c on ingress listeners (AC-P2-2) and TLS termination with the Run CA (AC-P2-3).
// docs/m4-contracts.md §C/§P/§V/§X6/§X7/§S6 and the spike results §K2. Docker + MongoDB; runs only with AIRSIM_E2E=1.
//
// AC-P2-2: store-api (3.4.1: S 1.1.0, T 2.0.0) exposed on 8080:
// - HTTP/2 prior knowledge (node:http2) and HTTP/1.1 get the same decision (bypass / simulate / reject), the HTTP/2
//   events carry http.version '2', the HTTP/1.1 ones no `http` field;
// - 10 concurrent streams on one HTTP/2 session → 10 events;
// - serves[].http2 upstream variant: a second service (`store-h2`, same image behind a small h2c front that also
//   speaks HTTP/1.1 for the health probe) whose serve sets http2: true → the proxy talks h2c to the Target (the front
//   reports the HTTP version it received in x-front-http-version).
// AC-P2-3: examples/golden-store/tls.yaml (store-api serve tls: terminate on 8443, exposed here as well):
// - store-web calls https://store-api:8443/v2/categories with verification on → 200, egress event tls.sni store-api;
// - a host client trusting the Run CA → 200 over the TLS expose listener; a client without the CA →
//   tls-handshake-failed (also plain HTTP → ERR_SSL_HTTP_REQUEST);
// - the CA private key (and the leaf keys) appear in no Mongo document, export or archive;
// - the TLS volumes are removed with the run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import https from 'node:https';
import { createReadStream, mkdtempSync, rmSync } from 'node:fs';
import { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import zlib from 'node:zlib';
import forge from 'node-forge';
import { E2E, startStack, loadGolden } from './helpers.js';
import { readTar } from '../../server/archives/index.js';
import { tlsVolumeName, TARGET_CA_FILE, TLS_DIR } from '../../server/runs/controller.js';

const t = E2E ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stack;
let archiveDir;

// ── Key observation (AC-P2-3) ─────────────────────────────────────────────────
// The server is in-process and uses the same node-forge instance: every RSA key pair it generates (Run CA and leaf
// certificates) is recorded here so the test can search for the private keys afterwards. Behaviour is unchanged.
const generatedKeys = [];
const origGenerateKeyPair = forge.pki.rsa.generateKeyPair;

function observeKeyGeneration() {
  forge.pki.rsa.generateKeyPair = function observed(...args) {
    const kp = origGenerateKeyPair.apply(this, args);
    if (kp?.privateKey) generatedKeys.push(kp);
    return kp;
  };
}

function restoreKeyGeneration() {
  forge.pki.rsa.generateKeyPair = origGenerateKeyPair;
}

// ── h2c front for the serves[].http2 variant ──────────────────────────────────
// Runs inside the aircode/store-api image: starts the module-stub on 8081 and serves 8080 with HTTP/1.1 (health
// probes) and HTTP/2 prior knowledge on one port, forwarding to the stub. x-front-http-version tells the test which
// HTTP version the proxy used towards the Target.
const H2C_FRONT = `
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { spawn } from 'node:child_process';

const PREFACE = Buffer.from('PRI * HTTP/2.0\\r\\n\\r\\nSM\\r\\n\\r\\n');
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'host', 'http2-settings']);
const child = spawn(process.execPath, ['/app/server.mjs'], { env: { ...process.env, PORT: '8081' }, stdio: 'inherit' });
child.on('exit', (code) => process.exit(code ?? 1));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { child.kill(sig); process.exit(0); });
const agent = new http.Agent({ keepAlive: true });

function handle(req, res) {
  const headers = {};
  for (const [k, v] of Object.entries(req.headers)) if (!k.startsWith(':') && !HOP.has(k)) headers[k] = v;
  headers.host = req.headers[':authority'] || req.headers.host || 'localhost';
  const up = http.request({ host: '127.0.0.1', port: 8081, method: req.method, path: req.url, headers, agent }, (r) => {
    const out = {};
    for (const [k, v] of Object.entries(r.headers)) if (!HOP.has(k)) out[k] = v;
    out['x-front-http-version'] = req.httpVersion;
    res.writeHead(r.statusCode, out);
    r.pipe(res);
  });
  up.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
    res.end(String(e.message || e));
  });
  req.pipe(up);
}

const h1 = http.createServer(handle);
const h2 = http2.createServer({}, handle);
net.createServer({ allowHalfOpen: true, noDelay: true }, (sock) => {
  let buf = Buffer.alloc(0);
  sock.on('error', () => {});
  const onData = (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    const n = Math.min(buf.length, PREFACE.length);
    const prefix = buf.subarray(0, n).equals(PREFACE.subarray(0, n));
    if (prefix && buf.length < PREFACE.length) return;
    sock.removeListener('data', onData);
    sock.pause();
    sock.unshift(buf);
    if (prefix) {
      sock.allowHalfOpen = false;
      h2.emit('connection', sock);
    } else {
      h1.emit('connection', sock);
      sock.resume();
    }
  };
  sock.on('data', onData);
}).listen(8080, () => console.log('h2c front listening on 8080 -> 8081'));
`;

// ── helpers ───────────────────────────────────────────────────────────────────

async function poll(fn, timeoutMs, what, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

async function startRun(config) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await stack.waitForStatus(r.body.runId, ['running'], 180000);
  return r.body.runId;
}

const stopRun = (runId) => stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});

/** Every event of a query (paged, newest first; system events included). */
async function allEvents(runId, query = {}) {
  const items = [];
  let cursor = null;
  for (let i = 0; i < 200; i++) {
    const q = new URLSearchParams({ limit: '500', system: 'true', ...query, ...(cursor ? { cursor } : {}) });
    const r = await stack.api(`/api/sim/runs/${runId}/events?${q}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    items.push(...(r.body.items || []));
    cursor = r.body.nextCursor;
    if (!cursor) break;
  }
  return items;
}

/** Polls the events of a run until pred(items) is truthy (returns it). */
function eventsUntil(runId, pred, query = {}, timeoutMs = 30000) {
  let last = [];
  return poll(async () => {
    last = await allEvents(runId, query);
    return pred(last);
  }, timeoutMs, 'events').catch((err) => {
    const brief = last.slice(0, 40).map((e) => [e.serviceId, e.kind, e.direction, e.decision, e.request?.path, e.traceId, e.error?.code]);
    throw new Error(`${err.message}; last=${JSON.stringify(brief)}`);
  });
}

/** HTTP/1.1 request (fetch) → { status, headers (object), body }. */
async function h1Request(base, { method = 'GET', path, headers = {}, body }) {
  const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(20000) };
  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers['content-type'] ??= 'application/json';
  }
  const res = await fetch(new URL(path, base), init);
  const text = await res.text();
  let parsed = text;
  try { parsed = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, headers: Object.fromEntries(res.headers), body: parsed };
}

/** One HTTP/2 stream on an open session → { status, headers (no pseudo-headers), body }. */
function h2Request(session, { method = 'GET', path, headers = {}, body }) {
  return new Promise((resolve, reject) => {
    const h = { ...headers, ':method': method, ':path': path };
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    if (payload) h['content-type'] ??= 'application/json';
    const stream = session.request(h, { endStream: !payload });
    stream.setTimeout(20000, () => stream.close(http2.constants.NGHTTP2_CANCEL));
    let status = 0;
    let respHeaders = {};
    const chunks = [];
    stream.on('response', (rh) => {
      status = Number(rh[':status']);
      respHeaders = Object.fromEntries(Object.entries(rh).filter(([k]) => !k.startsWith(':')));
    });
    stream.on('data', (c) => chunks.push(c));
    stream.on('error', reject);
    stream.on('close', () => {
      if (!status) return reject(new Error(`h2 stream ${method} ${path} closed without a response (rst ${stream.rstCode})`));
      const text = Buffer.concat(chunks).toString('utf8');
      let parsed = text;
      try { parsed = JSON.parse(text); } catch { /* raw */ }
      resolve({ status, headers: respHeaders, body: parsed });
    });
    if (payload) stream.end(payload);
  });
}

function h2Connect(base) {
  return new Promise((resolve, reject) => {
    const session = http2.connect(base);
    session.once('connect', () => { session.removeListener('error', reject); resolve(session); });
    session.once('error', reject);
  });
}

function containerOf(runId, serviceId, role) {
  return stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
    '--filter', `label=io.aircode.sim.service=${serviceId}`, '--filter', `label=io.aircode.sim.role=${role}`]).trim().split('\n')[0];
}

function volumesOfRun(runId) {
  return stack.docker(['volume', 'ls', '-q', '--filter', `label=io.aircode.sim.run=${runId}`]).trim().split('\n').filter(Boolean);
}

function volumeExists(name) {
  try {
    stack.docker(['volume', 'inspect', name]);
    return true;
  } catch {
    return false;
  }
}

/** HTTPS GET with node:https (TLS verification on) → { status, body } or rejects with the TLS error. */
function httpsGet(url, { ca, servername, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { ca, servername, headers, rejectUnauthorized: true, agent: false, timeout: 15000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = text;
        try { body = JSON.parse(text); } catch { /* raw */ }
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

/** Every string reachable in a document; BSON Binary / Buffers are decoded as latin1 text. */
function textsOf(value, out = []) {
  if (value === null || value === undefined) return out;
  if (typeof value === 'string') out.push(value);
  else if (Buffer.isBuffer(value) || value instanceof Uint8Array) out.push(Buffer.from(value).toString('latin1'));
  else if (value?._bsontype === 'Binary') out.push(Buffer.from(value.buffer).toString('latin1'));
  else if (Array.isArray(value)) for (const v of value) textsOf(v, out);
  else if (typeof value === 'object' && !value._bsontype) {
    for (const [k, v] of Object.entries(value)) {
      out.push(k);
      textsOf(v, out);
    }
  }
  return out;
}

/** Markers of one private key: the first base64 line of its PEM and a prefix of the private exponent. */
function keyNeedles(label, kp) {
  const pem = forge.pki.privateKeyToPem(kp.privateKey);
  const line = pem.split(/\r?\n/).find((l) => /^[A-Za-z0-9+/=]{64}$/.test(l));
  return [
    { label: `${label} PEM`, value: line },
    { label: `${label} d`, value: kp.privateKey.d.toString(16).slice(0, 48) },
  ];
}

function findNeedles(where, text, needles) {
  const hits = [];
  for (const n of needles) if (n.value && text.includes(n.value)) hits.push(`${where}: ${n.label}`);
  return hits;
}

async function scanMongo(db, needles) {
  const hits = [];
  const cols = await db.listCollections({}, { nameOnly: true }).toArray();
  for (const { name } of cols) {
    if (name.startsWith('system.')) continue;
    for await (const doc of db.collection(name).find({})) {
      hits.push(...findNeedles(`mongo ${name} ${doc._id}`, textsOf(doc).join('\n'), needles));
    }
  }
  return { hits, collections: cols.map((c) => c.name) };
}

/** Reads a run archive (<runId>.tar.zst|.tar.gz) → [{ name, text }] with nested .gz entries decompressed. */
async function readArchive(file) {
  const dec = file.endsWith('.zst') ? zlib.createZstdDecompress() : zlib.createGunzip();
  const entries = [];
  await readTar(createReadStream(file).pipe(dec), async ({ name }) => {
    const chunks = [];
    const sink = new Writable({
      write(c, _e, cb) { chunks.push(Buffer.from(c)); cb(); },
      final(cb) {
        let buf = Buffer.concat(chunks);
        if (name.endsWith('.gz')) buf = zlib.gunzipSync(buf);
        entries.push({ name, text: buf.toString('latin1') });
        cb();
      },
    });
    return sink;
  });
  return entries;
}

before(async () => {
  if (!E2E) return;
  archiveDir = mkdtempSync(join(tmpdir(), 'airsim-e2e-h2c-tls-archives-'));
  stack = await startStack({ archiveDir });
});

after(async () => {
  restoreKeyGeneration();
  if (stack) await stack.stop();
  if (archiveDir) rmSync(archiveDir, { recursive: true, force: true });
});

// ── AC-P2-2 ───────────────────────────────────────────────────────────────────

function h2cConfig() {
  return loadGolden('replicas', (c) => {
    c.name = 'store-h2c';
    c.description = 'h2c ingress (store-api) and an h2c upstream (store-h2, serves[].http2)';
    const api = c.services.find((s) => s.id === 'store-api');
    delete api.replicas;
    api.image = 'aircode/store-api:3.4.1';
    c.services.push({
      id: 'store-h2',
      image: 'aircode/store-api:3.4.1',
      entrypoint: ['node', '/app/h2c-front.mjs'],
      files: [{ path: '/app/h2c-front.mjs', content: H2C_FRONT, mode: '0644' }],
      serves: [{ protocol: 'Online Store API', port: 8080, systemPaths: ['/health'], http2: true }],
      healthcheck: { http: { port: 8080, path: '/health' } },
      expose: [{ port: 8080 }],
    });
    return c;
  });
}

const PAY_KEY = '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7';
const CASES = [
  { name: 'bypass', method: 'GET', path: '/v2/categories', status: 200 },
  { name: 'simulate', method: 'POST', path: '/v2/orders/ord-1/payments', body: { method: 'card', token: 'tok_1' }, headers: { 'idempotency-key': PAY_KEY }, status: 201 },
  { name: 'reject', method: 'DELETE', path: '/v2/products/p-1', status: 410 },
];

t('AC-P2-2: h2c prior knowledge gets the HTTP/1.1 decisions, http.version 2, 10 streams → 10 events, serves[].http2 upstream', async () => {
  const runId = await startRun(h2cConfig());
  const tag = `h2c-${randomBytes(4).toString('hex')}`;
  const sessions = [];
  try {
    const apiBase = await stack.expose(runId, 'store-api', 8080);
    const h2Base = await stack.expose(runId, 'store-h2', 8080);

    // ── Same decision over HTTP/1.1 and HTTP/2 ──────────────────────────────
    const session = await h2Connect(apiBase);
    sessions.push(session);
    const answers = {};
    for (const c of CASES) {
      const req = { method: c.method, path: c.path, body: c.body };
      const r1 = await h1Request(apiBase, { ...req, headers: { ...c.headers, 'x-air-trace-id': `${tag}-h1-${c.name}` } });
      const r2 = await h2Request(session, { ...req, headers: { ...c.headers, 'x-air-trace-id': `${tag}-h2-${c.name}` } });
      assert.equal(r1.status, c.status, `${c.name} over HTTP/1.1: ${JSON.stringify(r1)}`);
      assert.equal(r2.status, r1.status, `${c.name} over HTTP/2: ${JSON.stringify(r2)}`);
      assert.equal(r2.headers['x-air-decision'], r1.headers['x-air-decision'], `${c.name} decision header`);
      if (c.name !== 'reject') assert.equal(r1.headers['x-air-decision'], c.name, JSON.stringify(r1.headers));
      answers[c.name] = { r1, r2 };
    }
    assert.deepEqual(answers.bypass.r2.body, answers.bypass.r1.body, 'bypass bodies match');

    const traces = CASES.flatMap((c) => [`${tag}-h1-${c.name}`, `${tag}-h2-${c.name}`]);
    const pairs = await eventsUntil(runId, (items) => {
      const byTrace = new Map(items.filter((e) => e.direction === 'ingress' && e.serviceId === 'store-api').map((e) => [e.traceId, e]));
      return traces.every((tr) => byTrace.has(tr)) ? byTrace : null;
    }, { service: 'store-api', direction: 'ingress' });
    for (const c of CASES) {
      const e1 = pairs.get(`${tag}-h1-${c.name}`);
      const e2 = pairs.get(`${tag}-h2-${c.name}`);
      assert.equal(e1.decision, c.name, JSON.stringify(e1));
      assert.equal(e2.decision, e1.decision, `${c.name}: ${JSON.stringify(e2)}`);
      assert.equal(e2.decidedBy, e1.decidedBy, c.name);
      assert.equal(e2.operationKey, e1.operationKey, c.name);
      assert.equal(e2.response?.status, e1.response?.status, c.name);
      assert.equal(e2.kind, e1.kind, c.name);
      assert.deepEqual(e2.http, { version: '2' }, `${c.name} HTTP/2 event: ${JSON.stringify(e2.http)}`);
      assert.equal(e1.http, undefined, `${c.name} HTTP/1.1 event keeps the M3 shape: ${JSON.stringify(e1.http)}`);
    }

    // ── 10 concurrent streams on one session → 10 events ────────────────────
    const streams = await Promise.all(Array.from({ length: 10 }, (_, i) =>
      h2Request(session, { path: '/v2/categories', headers: { 'x-air-trace-id': `${tag}-s${i}` } })));
    for (const r of streams) assert.equal(r.status, 200, JSON.stringify(r));
    assert.ok(!session.closed && !session.destroyed, 'the 10 streams ran on the one open session');
    const streamEvents = await eventsUntil(runId, (items) => {
      const hit = items.filter((e) => typeof e.traceId === 'string' && e.traceId.startsWith(`${tag}-s`));
      return hit.length >= 10 ? hit : null;
    }, { service: 'store-api', direction: 'ingress' });
    await sleep(1000);
    const settled = (await allEvents(runId, { service: 'store-api', direction: 'ingress' }))
      .filter((e) => typeof e.traceId === 'string' && e.traceId.startsWith(`${tag}-s`));
    assert.equal(settled.length, 10, `exactly 10 events: ${JSON.stringify(settled.map((e) => e.traceId))}`);
    assert.equal(new Set(settled.map((e) => e.traceId)).size, 10);
    for (const e of streamEvents) {
      assert.equal(e.decision, 'bypass', JSON.stringify(e));
      assert.deepEqual(e.http, { version: '2' });
      assert.equal(e.response?.status, 200);
    }

    // ── serves[].http2: the proxy talks h2c to the Target ───────────────────
    const s2 = await h2Connect(h2Base);
    sessions.push(s2);
    const up = [
      ['h1', await h1Request(h2Base, { path: '/v2/categories', headers: { 'x-air-trace-id': `${tag}-up-h1` } })],
      ['h2', await h2Request(s2, { path: '/v2/categories', headers: { 'x-air-trace-id': `${tag}-up-h2` } })],
      ['h1-post', await h1Request(h2Base, {
        method: 'POST', path: '/v2/products/p-1/reviews', body: { rating: 5, comment: 'h2c upstream body' },
        headers: { 'x-air-trace-id': `${tag}-up-post` },
      })],
    ];
    for (const [name, r] of up) {
      assert.ok(r.status >= 200 && r.status < 300, `${name}: ${JSON.stringify(r)}`);
      assert.equal(r.headers['x-air-decision'], 'bypass', `${name}: ${JSON.stringify(r.headers)}`);
      assert.equal(r.headers['x-front-http-version'], '2.0', `${name}: proxy → Target over h2c: ${JSON.stringify(r.headers)}`);
    }
    assert.deepEqual(up[1][1].body, answers.bypass.r1.body, 'h2c upstream answers like the HTTP/1.1 Target');
    const upEvents = await eventsUntil(runId, (items) => {
      const m = new Map(items.map((e) => [e.traceId, e]));
      return [`${tag}-up-h1`, `${tag}-up-h2`, `${tag}-up-post`].every((tr) => m.has(tr)) ? m : null;
    }, { service: 'store-h2', direction: 'ingress' });
    assert.equal(upEvents.get(`${tag}-up-h1`).http, undefined, 'client HTTP/1.1 event has no http field');
    assert.deepEqual(upEvents.get(`${tag}-up-h2`).http, { version: '2' });
    for (const tr of ['up-h1', 'up-h2', 'up-post']) {
      const e = upEvents.get(`${tag}-${tr}`);
      assert.equal(e.decision, 'bypass', JSON.stringify(e));
      assert.ok(e.response?.status >= 200 && e.response.status < 300, JSON.stringify(e.response));
    }
    // The upstream request path is rewritten to S (/v1) like over HTTP/1.1.
    const log = await h1Request(h2Base, { path: '/__requests' });
    assert.equal(log.status, 200, JSON.stringify(log));
    assert.ok(Array.isArray(log.body) && log.body.some((r) => r.method === 'POST' && r.path === '/v1/products/p-1/reviews'),
      JSON.stringify(log.body));
  } finally {
    for (const s of sessions) s.close();
    await stopRun(runId);
  }
});

// ── AC-P2-3 ───────────────────────────────────────────────────────────────────

t('AC-P2-3: tls.yaml: store-web → https://store-api:8443 verified, tls.sni, handshake failures, no CA key at rest, files removed', async () => {
  generatedKeys.length = 0;
  observeKeyGeneration();
  const config = loadGolden('tls', { services: { 'store-api': { expose: [{ port: 8443 }] } } });
  let runId;
  let stopped = false;
  try {
    runId = await startRun(config);
    restoreKeyGeneration();
    const tag = `tls-${randomBytes(4).toString('hex')}`;

    // ── Files: CA in the Targets, leaf certificates/keys in the proxies' TLS volumes ──
    const webTarget = containerOf(runId, 'store-web', 'target');
    assert.ok(webTarget, 'store-web Target container');
    const caPem = stack.docker(['exec', webTarget, 'cat', TARGET_CA_FILE]);
    assert.match(caPem, /-----BEGIN CERTIFICATE-----/);
    const webEnv = stack.docker(['exec', webTarget, 'env']);
    assert.match(webEnv, new RegExp(`^NODE_EXTRA_CA_CERTS=${TARGET_CA_FILE}$`, 'm'));
    const caCert = forge.pki.certificateFromPem(caPem);
    const apiProxy = containerOf(runId, 'store-api', 'proxy');
    assert.ok(apiProxy, 'store-api proxy container');
    const listing = stack.docker(['exec', apiProxy, 'ls', TLS_DIR]).trim().split('\n').sort();
    assert.deepEqual(listing, ['ca.pem', 'store-api-key.pem', 'store-api.pem'], listing.join(','));
    const keyStat = stack.docker(['exec', apiProxy, 'stat', '-c', '%a %u', `${TLS_DIR}/store-api-key.pem`]).trim();
    assert.equal(keyStat, '600 10001', 'leaf key 0600 owned by the proxy user');
    assert.ok(!stack.docker(['exec', apiProxy, 'cat', `${TLS_DIR}/ca.pem`]).includes('PRIVATE KEY'), 'no key in ca.pem');
    const tlsVolumes = [tlsVolumeName(runId, 'store-api'), tlsVolumeName(runId, 'store-web')];
    for (const v of tlsVolumes) assert.ok(volumeExists(v), `TLS volume ${v} exists while running`);

    // The CA key pair is the generated pair whose modulus is the CA certificate's.
    assert.ok(generatedKeys.length >= 2, `observed key generation (${generatedKeys.length}): same node-forge instance`);
    const caKey = generatedKeys.find((kp) => kp.publicKey.n.equals(caCert.publicKey.n));
    assert.ok(caKey, 'the Run CA key pair was generated in-process');
    const leafKeys = generatedKeys.filter((kp) => kp !== caKey);
    const proxyLeafKey = stack.docker(['exec', apiProxy, 'cat', `${TLS_DIR}/store-api-key.pem`]);
    const proxyLeaf = forge.pki.privateKeyFromPem(proxyLeafKey);
    assert.ok(leafKeys.some((kp) => kp.privateKey.n.equals(proxyLeaf.n)), 'the proxy leaf key is an observed leaf key');
    assert.ok(!caKey.privateKey.n.equals(proxyLeaf.n), 'the proxy holds no CA key');

    // ── store-web → https://store-api:8443 with verification on ─────────────
    const viaWeb = await stack.call(runId, 'GET', '/v2/categories', undefined, { 'x-air-trace-id': `${tag}-web` });
    assert.equal(viaWeb.error, undefined, JSON.stringify(viaWeb));
    assert.equal(viaWeb.status, 200, JSON.stringify(viaWeb));
    assert.ok(Array.isArray(viaWeb.body), JSON.stringify(viaWeb.body));
    const webEvents = await eventsUntil(runId, (items) => {
      const egr = items.find((e) => e.traceId === `${tag}-web` && e.serviceId === 'store-web' && e.direction === 'egress');
      const ing = items.find((e) => e.traceId === `${tag}-web` && e.serviceId === 'store-api' && e.direction === 'ingress');
      return egr && ing ? { egr, ing } : null;
    }, { trace: `${tag}-web` });
    assert.equal(webEvents.egr.tls?.sni, 'store-api', JSON.stringify(webEvents.egr));
    assert.equal(webEvents.egr.tls?.mode, 'terminate', JSON.stringify(webEvents.egr.tls));
    assert.equal(webEvents.egr.response?.status, 200, JSON.stringify(webEvents.egr.response));
    assert.equal(webEvents.ing.decision, 'bypass', JSON.stringify(webEvents.ing));
    assert.equal(webEvents.ing.response?.status, 200);

    // ── Host clients on the TLS expose listener ─────────────────────────────
    const exposeUrl = new URL(await stack.expose(runId, 'store-api', 8443));
    const httpsUrl = `https://${exposeUrl.host}/v2/categories`;
    const trusted = await httpsGet(httpsUrl, { ca: caPem, servername: 'localhost', headers: { 'x-air-trace-id': `${tag}-ca` } });
    assert.equal(trusted.status, 200, JSON.stringify(trusted));
    const caEvent = await eventsUntil(runId, (items) => items.find((e) => e.traceId === `${tag}-ca` && e.direction === 'ingress'),
      { trace: `${tag}-ca` });
    assert.equal(caEvent.tls?.mode, 'terminate', JSON.stringify(caEvent));
    assert.equal(caEvent.tls?.sni, 'localhost', JSON.stringify(caEvent.tls));

    const startedFailures = Date.now();
    await assert.rejects(httpsGet(httpsUrl, { servername: 'localhost' }), (err) => {
      assert.match(String(err.code || err.message), /CERT|SELF_SIGNED|UNABLE_TO|VERIFY/, String(err.code || err.message));
      return true;
    }, 'a client without the Run CA refuses the certificate');
    // Plain HTTP on the TLS expose listener.
    await fetch(`http://${exposeUrl.host}/v2/categories`, { signal: AbortSignal.timeout(10000) }).then((r) => r.text()).catch(() => null);
    const failures = await eventsUntil(runId, (items) => {
      const f = items.filter((e) => e.serviceId === 'store-api' && e.error?.code === 'tls-handshake-failed'
        && Date.parse(e.ts) >= startedFailures - 5000);
      return f.length >= 2 && f.some((e) => /ERR_SSL_HTTP_REQUEST/.test(e.error?.message || '')) ? f : null;
    }, { service: 'store-api' });
    for (const f of failures) {
      assert.equal(f.kind, 'tcp', JSON.stringify(f));
      assert.equal(typeof f.error.message, 'string', JSON.stringify(f.error));
    }
    assert.ok(failures.some((e) => !/ERR_SSL_HTTP_REQUEST/.test(e.error.message)), `the untrusting client is a separate failure: ${JSON.stringify(failures.map((e) => e.error))}`);

    // ── No private key at rest: Mongo, export, archive ──────────────────────
    const needles = [
      ...keyNeedles('Run CA key', caKey),
      ...leafKeys.flatMap((kp, i) => keyNeedles(`leaf key ${i}`, kp)),
      { label: 'PRIVATE KEY marker', value: 'PRIVATE KEY' },
    ];
    assert.ok(needles.every((n) => typeof n.value === 'string' && n.value.length >= 11), 'needles built');

    const exported = await fetch(`${stack.adminUrl}/api/sim/runs/${runId}/events/export?format=ndjson&system=true&fullBodies=true`);
    assert.equal(exported.status, 200);
    const exportText = await exported.text();
    assert.ok(exportText.includes(`${tag}-web`), 'export contains the run events');
    assert.deepEqual(findNeedles('export', exportText, needles), []);
    for (const path of [`/api/sim/runs/${runId}`, `/api/sim/runs/${runId}/services`]) {
      const r = await stack.api(path);
      assert.deepEqual(findNeedles(path, JSON.stringify(r.body), needles), []);
    }

    const stop = await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
    assert.equal(stop.status, 200, JSON.stringify(stop.body));
    await stack.waitForStatus(runId, ['stopped'], 180000);
    stopped = true;

    const entry = await poll(async () => {
      const r = await stack.api('/api/sim/archives');
      return r.status === 200 && (r.body.items || []).find((x) => x.runId === runId);
    }, 120000, 'archive index entry');
    await stack.server.ctx.archives.idle();
    const archived = await readArchive(join(archiveDir, entry.file));
    assert.ok(archived.some((e) => e.name === 'run.json'), archived.map((e) => e.name).join(','));
    assert.ok(archived.some((e) => e.text.includes(`${tag}-web`)), 'archive contains the run events');
    const archiveHits = archived.flatMap((e) => findNeedles(`archive ${e.name}`, e.text, needles));
    assert.deepEqual(archiveHits, []);

    const mongo = await scanMongo(stack.server.ctx.db, needles);
    assert.ok(mongo.collections.includes('events'), mongo.collections.join(','));
    assert.deepEqual(mongo.hits, []);

    // ── Files removed with the run ──────────────────────────────────────────
    await poll(() => tlsVolumes.every((v) => !volumeExists(v)), 60000, 'TLS volumes removed');
    await poll(() => volumesOfRun(runId).length === 0, 60000, 'no labelled volume left');
  } finally {
    restoreKeyGeneration();
    if (runId && !stopped) await stopRun(runId);
  }
});
