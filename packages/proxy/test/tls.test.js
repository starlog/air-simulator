// §X7/§X9 TLS: egress termination with the destination's Run CA leaf (same decision as plain HTTP), TLS on the
// expose (ctl) ingress listener of a terminate serve (HTTP/1.1 and h2 via ALPN), tls-handshake-failed events
// (§K2 D), passthrough L4 relays with SNI (ingress and egress), the ClientHello SNI parser on recorded bytes and
// AIRSIM_TLS_DIR. Certificates come from the server's Run CA module (server/tls/index.js).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { createRunTls } from '../../protocol-server/server/tls/index.js';
import { startIngress } from '../src/ingress.js';
import { startEgress, chooseTlsDestination } from '../src/egress.js';
import { startTcpRelay } from '../src/tcp.js';
import { createCapture, tlsField, tlsHandshakeErrorMessage, TLS_HANDSHAKE_FAILED } from '../src/capture.js';
import { createValidator } from '../src/validate.js';
import { loadProxyConfig, tlsDirOf, DEFAULT_TLS_DIR } from '../src/config.js';
import {
  parseClientHelloSni,
  parseServerHelloVersion,
  createTlsStore,
  tlsStoreOf,
  MAX_CLIENT_HELLO_BYTES,
} from '../src/tls.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const S = fixture('online-store-api@1.0.0');
const T = fixture('online-store-api@2.0.0');
const endpoint = (snap, method, p) => snap.spec.endpoints.find((e) => e.method === method && e.path === p) || null;

function op(method, p, decision, classification) {
  const pattern = `^${p.replace(/\{[^}]+\}/g, '([^/]+)')}$`;
  const target = endpoint(T, method, p);
  const supported = endpoint(S, method, p);
  return {
    key: `${method} ${p}`,
    classification,
    decision,
    decidedBy: 'classification',
    match: { method, pattern, literalSegments: p.split('/').filter((s) => s && !s.startsWith('{')).length },
    target,
    supported,
    stubs: [],
    validateAgainst: decision === 'bypass' && supported ? 'supported' : 'target',
  };
}

const vT = createValidator(T.spec.models);
const vS = createValidator(S.spec.models);
const validator = {
  forProtocol: (_id, against) => (against === 'supported' ? vS : vT),
  validateRequest: (operation, request) => vT.validateRequest(operation, request),
  validateResponse: (operation, status, ct, body, opts = {}) =>
    (opts.against === 'target' ? vT : vS).validateResponse(operation, status, ct, body, opts),
};

const policies = {
  unknownPolicy: 'bypass',
  legacyPathPolicy: 'bypass',
  validateRequests: 'log',
  decisionHeader: true,
  upstreamTimeout: 2000,
  rejectResponse: { rest: { status: 410 }, jsonrpc: { code: -32601 }, wsHandshake: { status: 404 } },
};

const protocols = [
  {
    protocolId: 'store',
    name: 'Online Store API',
    type: 'rest',
    supported: { version: '1.0.0', basePath: '/v1' },
    target: { version: '2.0.0', basePath: '/v2' },
    targetModels: T.spec.models,
    supportedModels: S.spec.models,
    operations: [
      op('GET', '/categories', 'bypass', 'unchanged'),
      op('DELETE', '/products/{productId}', 'reject', 'removed'),
    ],
  },
];

// ── state ───────────────────────────────────────────────────────────────────

let runTls;
let caPem;
let tlsDir;
let target; // plain HTTP Target of store-api
let tlsTarget; // passthrough Target serving its own TLS (secure-db)
const seen = [];
const tlsTargetSeen = [];
let ingress; // store-api proxy: sim 127.0.0.1 (plain), ctl ::1 (TLS terminate) + passthrough listener
let egress; // store-web proxy: egress port with tls terminate → store-api, port with tls passthrough → secure-db
let tcpRelay; // tcp listener with tls passthrough
const ports = {};
const ingest = { events: [], enqueue(e) { this.events.push(e); return true; } };
const metrics = { recorded: [], record(e) { this.recorded.push(e); return true; }, adjust() {} };
const recordedHellos = {}; // name -> ClientHello bytes recorded from a real Node client

/** A currently free TCP port on 127.0.0.1 (egress entries are matched by port, so they need distinct ports). */
async function freePort() {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return port;
}

/** Records the first bytes a Node TLS client sends (its ClientHello) on a raw socket. */
async function recordClientHello(options) {
  const server = net.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const got = new Promise((resolve) => {
    server.once('connection', (sock) => {
      let buf = Buffer.alloc(0);
      sock.on('data', (c) => {
        buf = Buffer.concat([buf, c]);
        if (buf.length >= 5 && buf.length >= 5 + buf.readUInt16BE(3)) {
          resolve(buf);
          sock.destroy();
        }
      });
      sock.on('error', () => {});
    });
  });
  const client = tls.connect({ host: '127.0.0.1', port: server.address().port, ...options });
  client.on('error', () => {});
  const buf = await got;
  client.destroy();
  await new Promise((r) => server.close(r));
  return buf;
}

before(async () => {
  runTls = createRunTls({ runId: 'run-tls' });
  caPem = runTls.ca.certPem;
  const apiLeaf = runTls.issue(['store-api', 'localhost', '127.0.0.1']);
  const dbLeaf = runTls.issue(['secure-db', 'localhost']);
  tlsDir = mkdtempSync(path.join(os.tmpdir(), 'airsim-tls-test-'));
  writeFileSync(path.join(tlsDir, 'ca.pem'), caPem);
  writeFileSync(path.join(tlsDir, 'store-api.pem'), apiLeaf.certPem);
  writeFileSync(path.join(tlsDir, 'store-api-key.pem'), apiLeaf.keyPem, { mode: 0o600 });

  target = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, encrypted: !!req.socket.encrypted });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.url.startsWith('/v1/categories')) res.end(JSON.stringify([{ id: 'c1', name: 'Books' }]));
      else res.end(JSON.stringify({ method: req.method, url: req.url }));
    });
  });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));

  tlsTarget = tls.createServer({ cert: dbLeaf.certPem, key: dbLeaf.keyPem }, (s) => {
    tlsTargetSeen.push({ servername: s.servername, protocol: s.getProtocol() });
    s.on('data', (d) => s.write(`echo:${d}`));
    s.on('error', () => {});
  });
  await new Promise((r) => tlsTarget.listen(0, '127.0.0.1', r));

  // store-api proxy (TLS terminate serve on its listener; passthrough listener in front of its TLS Target).
  const apiPlan = {
    runId: 'run-tls',
    serviceId: 'store-api',
    revision: 1,
    ingress: [
      { port: 0, mode: 'protocol', targetPort: target.address().port, http2: false, tls: 'terminate' },
      { port: 0, mode: 'http', targetPort: tlsTarget.address().port, http2: false, tls: 'passthrough' },
    ],
    egress: [],
    peers: { '127.0.0.1': 'store-web' },
    system: { healthPaths: ['/health'] },
    protocols,
    policies,
    capture: { maxBodyBytes: 65536, loadSampleRate: 1 },
  };
  const apiCapture = createCapture(apiPlan, { serviceId: 'store-api', runId: 'run-tls' });
  ingress = await startIngress({
    cfg: { serviceId: 'store-api', runId: 'run-tls', tlsDir },
    ips: { sim: '127.0.0.1', ctl: '::1' },
    targetHost: '127.0.0.1',
    plan: () => apiPlan,
    matcher: () => null,
    validator: () => validator,
    capture: () => apiCapture,
    ingest,
    metrics,
  });
  ports.api = ingress.listeners[0].port;
  ports.apiPassthrough = ingress.listeners[1].port;

  // store-web proxy: its egress to store-api (terminate) and secure-db (passthrough).
  const webPlan = {
    runId: 'run-tls',
    serviceId: 'store-web',
    revision: 1,
    ingress: [],
    egress: [
      {
        port: await freePort(),
        mode: 'protocol',
        tls: 'terminate',
        destinations: [{ serviceId: 'store-api', simIp: '127.0.0.1', port: ports.api, tls: 'terminate' }],
      },
      {
        port: await freePort(),
        mode: 'http',
        tls: 'passthrough',
        destinations: [{ serviceId: 'secure-db', simIp: '127.0.0.1', port: tlsTarget.address().port, tls: 'passthrough' }],
      },
    ],
    peers: {},
    policies,
    capture: { maxBodyBytes: 65536, loadSampleRate: 1 },
  };
  const webCapture = createCapture(webPlan, { serviceId: 'store-web', runId: 'run-tls' });
  egress = await startEgress({
    cfg: { serviceId: 'store-web', runId: 'run-tls', tlsDir },
    ips: { svc: '127.0.0.1' },
    plan: () => webPlan,
    capture: () => webCapture,
    ingest,
    metrics,
  });
  ports.egressTls = egress.listeners[0].port;
  ports.egressPassthrough = egress.listeners[1].port;

  // tcp listener with tls passthrough (a tcp serve whose clients speak TLS to the Target).
  const tcpPlan = {
    runId: 'run-tls',
    serviceId: 'secure-db',
    ingress: [{ port: 0, mode: 'tcp', tls: 'passthrough', capture: { payload: false, maxBytesPerDirection: 65536, decoder: null } }],
    egress: [],
    peers: { '127.0.0.1': 'store-api' },
  };
  const tcpCapture = createCapture(tcpPlan, { serviceId: 'secure-db', runId: 'run-tls' });
  tcpRelay = await startTcpRelay({
    cfg: { serviceId: 'secure-db', runId: 'run-tls' },
    ips: { sim: '127.0.0.1' },
    targetHost: '::1',
    plan: tcpPlan,
    capture: () => tcpCapture,
    ingest,
    metrics,
  });

  recordedHellos.storeApi = await recordClientHello({ servername: 'store-api', rejectUnauthorized: false });
  recordedHellos.noSni = await recordClientHello({ rejectUnauthorized: false }); // IP host: Node sends no SNI
});

after(async () => {
  await ingress?.close();
  await egress?.close();
  await tcpRelay?.close();
  target.closeAllConnections?.();
  await new Promise((r) => target.close(r));
  await new Promise((r) => tlsTarget.close(r));
  runTls?.dispose();
  if (tlsDir) rmSync(tlsDir, { recursive: true, force: true });
});

// ── helpers ─────────────────────────────────────────────────────────────────

function request(mod, options, body) {
  return new Promise((resolve, reject) => {
    const req = mod.request({ agent: false, ...options }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function waitFor(pred, what, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const e = ingest.events.find(pred);
    if (e) return e;
    if (Date.now() > end) throw new Error(`no event: ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const eventOf = (traceId, direction) =>
  waitFor((e) => e.traceId === traceId && e.direction === direction && e.kind === 'http', `${direction} ${traceId}`);

// ── tests ───────────────────────────────────────────────────────────────────

test('SNI parser on recorded ClientHello bytes (whole first record, split chunks, no SNI, plain bytes)', () => {
  const hello = recordedHellos.storeApi;
  assert.equal(hello[0], 0x16);
  const full = parseClientHelloSni(hello);
  assert.equal(full.complete, true);
  assert.equal(full.tls, true);
  assert.equal(full.sni, 'store-api');
  assert.equal(full.helloBytes, 5 + hello.readUInt16BE(3));
  assert.equal(full.error, undefined);
  // A ClientHello larger than one segment: every proper prefix is incomplete (§K2: buffer the whole record).
  for (const n of [1, 3, 5, 6, 64, hello.length - 1]) {
    const r = parseClientHelloSni(hello.subarray(0, n));
    assert.equal(r.complete, false, `prefix ${n}`);
    assert.equal(r.tls, true);
  }
  // Extra bytes after the record do not matter.
  assert.equal(parseClientHelloSni(Buffer.concat([hello, Buffer.from('trailing')])).sni, 'store-api');

  const noSni = parseClientHelloSni(recordedHellos.noSni);
  assert.equal(noSni.complete, true);
  assert.equal(noSni.sni, null);
  assert.equal(noSni.error, undefined);

  assert.deepEqual(parseClientHelloSni(Buffer.from('GET / HTTP/1.1\r\n')), { complete: true, tls: false, sni: null, error: 'not-handshake' });
  assert.deepEqual(parseClientHelloSni(Buffer.alloc(0)), { complete: false, tls: false, sni: null });

  // Corrupted hello (record header intact, body garbage) never throws.
  const bad = Buffer.from(hello);
  bad.fill(0xff, 9 + 2 + 32);
  const r = parseClientHelloSni(bad);
  assert.equal(r.complete, true);
  assert.equal(r.sni, null);
  assert.match(r.error, /bad-hello/);
  // Oversized record length.
  const big = Buffer.from([0x16, 0x03, 0x01, 0xff, 0xff]);
  assert.equal(parseClientHelloSni(big).error, 'record-too-large');
  assert.ok(MAX_CLIENT_HELLO_BYTES >= 5 + 16384);
  // A ClientHello is not a ServerHello.
  assert.deepEqual(parseServerHelloVersion(hello), { complete: true, version: null });
});

test('TLS store and AIRSIM_TLS_DIR', () => {
  const store = createTlsStore(tlsDir);
  assert.deepEqual(store.ids(), ['store-api']);
  assert.equal(store.caPem, caPem);
  assert.ok(store.contextFor('store-api'));
  assert.ok(store.contextFor('STORE-API'), 'ids are case-insensitive (SNI)');
  assert.equal(store.contextFor('missing'), null);
  assert.equal(store.contextFor('../ca'), null);
  assert.equal(tlsStoreOf({ cfg: {} }), null);
  assert.equal(tlsStoreOf({ cfg: { tlsDir } }), tlsStoreOf({ cfg: { tlsDir } }), 'one store per directory');

  const base = {
    AIRSIM_RUN_ID: 'r1',
    AIRSIM_SERVICE_ID: 's1',
    AIRSIM_TOKEN: 't',
    AIRSIM_INGEST_URL: 'http://server:4000',
    AIRSIM_SUBNETS: '{"ctl":"10.0.0.0/26","sim":"10.0.0.64/26"}',
  };
  assert.equal(loadProxyConfig({ ...base, AIRSIM_TLS_DIR: ' /x/tls ' }).tlsDir, '/x/tls');
  assert.equal(loadProxyConfig(base, { exists: () => false }).tlsDir, null);
  assert.equal(loadProxyConfig(base, { exists: (p) => p === DEFAULT_TLS_DIR }).tlsDir, '/run/airsim/tls');
  assert.equal(tlsDirOf({}, () => false), null);
  assert.equal(DEFAULT_TLS_DIR, '/run/airsim/tls');

  assert.deepEqual(tlsField({ sni: 'a', version: 'TLSv1.3', mode: 'terminate' }), { sni: 'a', version: 'TLSv1.3', mode: 'terminate' });
  assert.equal(tlsField(null), null);
  assert.equal(tlsField({ mode: 'other' }), null);
  assert.equal(tlsHandshakeErrorMessage({ code: 'ERR_SSL_HTTP_REQUEST' }), 'ERR_SSL_HTTP_REQUEST');
  assert.match(tlsHandshakeErrorMessage({ code: 'ECONNRESET' }), /client aborted handshake/);
  assert.equal(TLS_HANDSHAKE_FAILED, 'tls-handshake-failed');

  const entry = {
    destinations: [
      { serviceId: 'plain', tls: null },
      { serviceId: 'store-api', tls: 'terminate' },
      { serviceId: 'secure-db', tls: 'passthrough' },
    ],
  };
  assert.equal(chooseTlsDestination(entry, 'SECURE-DB').serviceId, 'secure-db');
  assert.equal(chooseTlsDestination(entry, 'unknown').serviceId, 'store-api');
  assert.equal(chooseTlsDestination(entry, null).serviceId, 'store-api');
  assert.equal(chooseTlsDestination({ destinations: [] }, 'x'), null);
});

test('egress: a client trusting the Run CA reaches the destination with the same decision as plain HTTP', async () => {
  assert.equal(egress.listeners[0].tls, 'terminate');
  const cases = [
    { method: 'GET', path: '/v2/categories', status: 200, decision: 'bypass' },
    { method: 'DELETE', path: '/v2/products/p1', status: 410, decision: 'reject' },
  ];
  for (const c of cases) {
    const headers = { host: `store-api:${ports.api}` };
    const secure = await request(https, {
      host: '127.0.0.1',
      port: ports.egressTls,
      servername: 'store-api',
      ca: caPem,
      method: c.method,
      path: c.path,
      headers,
    });
    const plain = await request(http, { host: '127.0.0.1', port: ports.egressTls, method: c.method, path: c.path, headers });
    assert.equal(secure.status, c.status, `${c.method} ${c.path} over TLS`);
    assert.equal(plain.status, c.status, `${c.method} ${c.path} plain`);
    assert.equal(secure.headers['x-air-decision'], c.decision);
    assert.equal(plain.headers['x-air-decision'], c.decision);
    assert.equal(secure.body, plain.body);

    const se = await eventOf(secure.headers['x-air-trace-id'], 'egress');
    const pe = await eventOf(plain.headers['x-air-trace-id'], 'egress');
    assert.deepEqual(se.peer, { from: 'store-web', to: 'store-api' });
    assert.deepEqual(se.peer, pe.peer);
    assert.equal(se.decision, pe.decision);
    assert.equal(se.response.status, c.status);
    // §V: tls only on events of TLS connections.
    assert.deepEqual(se.tls, { sni: 'store-api', version: 'TLSv1.3', mode: 'terminate' });
    assert.equal('tls' in pe, false);

    // The destination proxy got plain HTTP on its sim listener and decided the same way for both.
    const si = await eventOf(secure.headers['x-air-trace-id'], 'ingress');
    const pi = await eventOf(plain.headers['x-air-trace-id'], 'ingress');
    for (const k of ['decision', 'decidedBy', 'classification', 'operationKey', 'protocolId']) {
      assert.deepEqual(si[k], pi[k], `${c.method} ${c.path}: ${k}`);
    }
    assert.equal(si.decision, c.decision);
    assert.equal('tls' in si, false, 'the sim listener is plain HTTP');
    assert.equal(si.parentSpanId, se.spanId);
  }
  const last = seen.filter((s) => s.url === '/v1/categories').at(-1);
  assert.equal(last.encrypted, false, 'the Target speaks plain HTTP');
  assert.equal(last.headers.host, `store-api:${ports.api}`);
});

test('egress: keep-alive requests over one TLS connection each get an event', async () => {
  const agent = new https.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    const traces = [];
    for (let i = 0; i < 3; i += 1) {
      const r = await request(https, {
        host: '127.0.0.1',
        port: ports.egressTls,
        servername: 'store-api',
        ca: caPem,
        path: `/v2/categories?i=${i}`,
        headers: { host: 'store-api' },
        agent,
      });
      assert.equal(r.status, 200);
      traces.push(r.headers['x-air-trace-id']);
    }
    assert.equal(new Set(traces).size, 3);
    for (const t of traces) assert.equal((await eventOf(t, 'egress')).tls.mode, 'terminate');
  } finally {
    agent.destroy();
  }
});

test('egress: a client that does not trust the certificate → tls-handshake-failed tcp event', async () => {
  const before = ingest.events.length;
  await assert.rejects(
    request(https, { host: '127.0.0.1', port: ports.egressTls, servername: 'store-api', path: '/v2/categories' }),
    (err) => /UNABLE_TO_VERIFY|SELF_SIGNED|unable to verify/i.test(`${err.code} ${err.message}`),
  );
  const ev = await waitFor(
    (e) => e.kind === 'tcp' && e.error?.code === 'tls-handshake-failed' && e.direction === 'egress' && ingest.events.indexOf(e) >= before,
    'egress tls-handshake-failed',
  );
  assert.equal(ev.phase, 'closed');
  assert.equal(ev.serviceId, 'store-web');
  assert.deepEqual(ev.peer, { from: 'store-web', to: 'store-api' });
  assert.equal(ev.tls.sni, 'store-api');
  assert.equal(ev.tls.mode, 'terminate');
  assert.equal(ev.tcp.closeReason, 'tls-handshake-failed');
  assert.equal(typeof ev.error.message, 'string');
  assert.ok(ev.error.message.length > 0);
  assert.ok(metrics.recorded.includes(ev));
});

test('ingress: the expose (ctl) listener of a terminate serve speaks TLS (HTTP/1.1 and h2), sim stays plain', async () => {
  assert.equal(ingress.listeners[0].tls, 'terminate');
  // HTTP/1.1 over TLS on the ctl address, SAN localhost.
  const r1 = await request(https, { host: '::1', port: ports.api, servername: 'localhost', ca: caPem, path: '/v2/categories' });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers['x-air-decision'], 'bypass');
  const e1 = await eventOf(r1.headers['x-air-trace-id'], 'ingress');
  assert.deepEqual(e1.tls, { sni: 'localhost', version: 'TLSv1.3', mode: 'terminate' });
  assert.equal(e1.decision, 'bypass');

  const rej = await request(https, { host: '::1', port: ports.api, servername: 'store-api', ca: caPem, method: 'DELETE', path: '/v2/products/p9' });
  assert.equal(rej.status, 410);
  assert.equal((await eventOf(rej.headers['x-air-trace-id'], 'ingress')).tls.sni, 'store-api');

  // HTTP/2 negotiated by ALPN on the same TLS listener.
  const session = http2.connect(`https://[::1]:${ports.api}`, { ca: caPem, servername: 'localhost' });
  session.on('error', () => {});
  try {
    const r2 = await new Promise((resolve, reject) => {
      const stream = session.request({ ':method': 'GET', ':path': '/v2/categories' });
      let head = null;
      const chunks = [];
      stream.on('response', (h) => { head = h; });
      stream.on('data', (c) => chunks.push(c));
      stream.on('end', () => resolve({ status: head?.[':status'], headers: head, body: Buffer.concat(chunks).toString() }));
      stream.on('error', reject);
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers['x-air-decision'], 'bypass');
    const e2 = await eventOf(r2.headers['x-air-trace-id'], 'ingress');
    assert.deepEqual(e2.http, { version: '2' });
    assert.deepEqual(e2.tls, { sni: 'localhost', version: 'TLSv1.3', mode: 'terminate' });
  } finally {
    await new Promise((r) => session.close(r));
  }

  // The sim address of the same listener is plain HTTP.
  const plain = await request(http, { host: '127.0.0.1', port: ports.api, path: '/v2/categories' });
  assert.equal(plain.status, 200);
  assert.equal('tls' in (await eventOf(plain.headers['x-air-trace-id'], 'ingress')), false);
});

test('ingress: plain HTTP on the TLS expose listener → tls-handshake-failed (ERR_SSL_HTTP_REQUEST)', async () => {
  const before = ingest.events.length;
  await new Promise((resolve) => {
    const sock = net.connect({ host: '::1', port: ports.api }, () => sock.write('GET /v2/categories HTTP/1.1\r\nhost: x\r\n\r\n'));
    sock.on('error', () => resolve());
    sock.on('close', () => resolve());
    sock.resume();
  });
  const ev = await waitFor(
    (e) => e.kind === 'tcp' && e.error?.code === 'tls-handshake-failed' && e.direction === 'ingress' && ingest.events.indexOf(e) >= before,
    'ingress tls-handshake-failed',
  );
  assert.equal(ev.error.message, 'ERR_SSL_HTTP_REQUEST');
  assert.equal(ev.serviceId, 'store-api');
  assert.equal(ev.peer.to, 'store-api');
  assert.equal(ev.tls.mode, 'terminate');
  assert.equal(ev.tls.sni, null);

  // A client rejecting the certificate shows up as ECONNRESET (§K2 D).
  const n = ingest.events.length;
  await assert.rejects(request(https, { host: '::1', port: ports.api, servername: 'localhost', path: '/' }));
  const ev2 = await waitFor(
    (e) => e.kind === 'tcp' && e.error?.code === 'tls-handshake-failed' && e.direction === 'ingress' && ingest.events.indexOf(e) >= n,
    'ingress untrusted client',
  );
  assert.equal(ev2.tls.sni, 'localhost');
  assert.equal(typeof ev2.error.message, 'string');

  // The listener keeps working.
  const ok = await request(https, { host: '::1', port: ports.api, servername: 'localhost', ca: caPem, path: '/v2/categories' });
  assert.equal(ok.status, 200);
});

async function tlsExchange(port, servername) {
  return new Promise((resolve, reject) => {
    const s = tls.connect({ host: '127.0.0.1', port, servername, ca: caPem }, () => s.write('ping'));
    s.once('data', (d) => {
      const out = { reply: d.toString(), protocol: s.getProtocol(), authorized: s.authorized };
      s.end();
      s.once('close', () => resolve(out));
    });
    s.on('error', reject);
  });
}

test('passthrough: the ingress listener relays L4 to the TLS Target and records the SNI', async () => {
  assert.equal(ingress.listeners[1].tls, 'passthrough');
  const before = ingest.events.length;
  const out = await tlsExchange(ports.apiPassthrough, 'secure-db');
  assert.equal(out.reply, 'echo:ping');
  assert.equal(out.authorized, true, 'the client verified the Target certificate end to end');
  assert.equal(tlsTargetSeen.at(-1).servername, 'secure-db');
  const closed = await waitFor(
    (e) => e.kind === 'tcp' && e.phase === 'closed' && e.direction === 'ingress' && e.serviceId === 'store-api' && ingest.events.indexOf(e) >= before,
    'passthrough close event',
  );
  assert.deepEqual(closed.tls, { sni: 'secure-db', version: 'TLSv1.3', mode: 'passthrough' });
  assert.equal(closed.peer.from, 'store-web');
  assert.ok(closed.tcp.bytesIn > 100, 'the ClientHello was relayed');
  assert.ok(closed.tcp.bytesOut > 100);
  const opened = ingest.events.find((e) => e._id === closed._id && e.phase === 'open');
  assert.equal(opened.tls.sni, 'secure-db');
  assert.equal(opened.tls.mode, 'passthrough');
});

test('passthrough: the egress port relays TLS to the destination with its SNI', async () => {
  assert.equal(egress.listeners[1].tls, 'passthrough');
  const before = ingest.events.length;
  const out = await tlsExchange(ports.egressPassthrough, 'secure-db');
  assert.equal(out.reply, 'echo:ping');
  assert.equal(out.authorized, true);
  const closed = await waitFor(
    (e) => e.kind === 'tcp' && e.phase === 'closed' && e.direction === 'egress' && ingest.events.indexOf(e) >= before,
    'egress passthrough close event',
  );
  assert.deepEqual(closed.peer, { from: 'store-web', to: 'secure-db' });
  assert.deepEqual(closed.tls, { sni: 'secure-db', version: 'TLSv1.3', mode: 'passthrough' });
});

test('passthrough: a tcp listener with tls passthrough records the SNI too', async () => {
  const l = tcpRelay.listeners[0];
  assert.equal(l.tls, 'passthrough');
  const before = ingest.events.length;
  // The relay's Target host is unreachable: the connection is still recorded with its SNI.
  await new Promise((resolve) => {
    const s = tls.connect({ host: '127.0.0.1', port: l.port, servername: 'secure-db', ca: caPem });
    s.on('error', () => resolve());
    s.on('close', () => resolve());
  });
  const closed = await waitFor(
    (e) => e.kind === 'tcp' && e.phase === 'closed' && e.serviceId === 'secure-db' && ingest.events.indexOf(e) >= before,
    'tcp passthrough close event',
  );
  assert.equal(closed.tls.sni, 'secure-db');
  assert.equal(closed.tls.mode, 'passthrough');
  assert.equal(closed.tls.version, null);
});
