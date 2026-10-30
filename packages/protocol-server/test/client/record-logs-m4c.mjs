#!/usr/bin/env node
// Records real M4-C network events for the LogsPage badge render tests (docs/m4-contracts.md §G): HTTP/2 (h2c),
// TLS (terminate on ingress and egress, handshake failures), Target replicas, a load-mode request and external egress
// (allowed HTTP/HTTPS, refused host, private address).
//
// Usage (needs the test MongoDB only - no Docker images, no external network):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-logs-m4c.mjs
//
// 1. Real proxy modules in-process (packages/proxy/src): ingress (h2c sniffer, TLS terminate on the ctl address, a
//    3-host Target pool), peer egress with TLS terminate, external egress. TLS certificates come from the server's
//    Run CA module (server/tls/index.js). The "external" hosts are local servers on 127.0.0.1.
// 2. The events the proxies enqueued are ingested (NDJSON) through the real server ingest module into a throwaway
//    test database; the real events router answers the queries.
// 3. Output fixtures/logs-m4c.json: { _recorded, responses: { "<GET path?query>": body } }.
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../../server/store/index.js';
import { createIngest } from '../../server/ingest/index.js';
import { createEventsRouter } from '../../server/routes/events.js';
import { createRunsRouter } from '../../server/routes/runs.js';
import { errorMiddleware } from '../../server/errors.js';
import { createRunTls } from '../../server/tls/index.js';
import { startIngress } from '../../../proxy/src/ingress.js';
import { startEgress } from '../../../proxy/src/egress.js';
import { startExternalEgress, EGRESS_BLOCKED, EGRESS_PRIVATE_BLOCKED } from '../../../proxy/src/external.js';
import { createCapture, LOAD_HEADER } from '../../../proxy/src/capture.js';
import { createTargetPool } from '../../../proxy/src/targets.js';
import { createMetrics } from '../../../proxy/src/metrics.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/logs-m4c.json');
const RUN_ID = 'r-20261030-logsm4c';
const API = 'store-api';
const WEB = 'store-web';
const LOAD_REPORT = 'sc-20261030-load1';
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[record-logs-m4c]', ...a);

async function waitFor(fn, what, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** Event collector standing in for the proxy's ingest client (serialized like NDJSON). */
function collector() {
  return {
    events: [],
    enqueue(e) {
      this.events.push(JSON.parse(JSON.stringify(e)));
      return true;
    },
  };
}

const closers = [];
const tmpDirs = [];

function listen(srv, host = '127.0.0.1', port = 0) {
  return new Promise((res, rej) => {
    srv.once('error', rej);
    srv.listen({ host, port }, () => {
      srv.removeListener('error', rej);
      res(srv.address().port);
    });
  });
}

async function bindable(host, port) {
  const s = net.createServer();
  try {
    await listen(s, host, port);
    await new Promise((r) => s.close(r));
    return true;
  } catch {
    return false;
  }
}

async function freePort() {
  const s = net.createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}

function call(mod, options, body) {
  return new Promise((res) => {
    const req = mod.request({ agent: false, ...options }, (r) => {
      const chunks = [];
      r.on('data', (c) => chunks.push(c));
      r.on('end', () => res({ status: r.statusCode, headers: r.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', (err) => res({ error: err.code || err.message }));
    req.end(body);
  });
}

function h2Get(url, path, headers = {}, options = {}) {
  return new Promise((res, rej) => {
    const session = http2.connect(url, options);
    session.on('error', rej);
    const stream = session.request({ ':method': 'GET', ':path': path, ...headers });
    let head = null;
    const chunks = [];
    stream.on('response', (h) => { head = h; });
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => session.close(() => res({ status: head?.[':status'], headers: head, text: Buffer.concat(chunks).toString('utf8') })));
    stream.on('error', rej);
  });
}

// ── Targets (3 replicas of store-api) and "external" servers ────────────────────────────────

function startReplica(replica) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ replica, method: req.method, url: req.url, body: Buffer.concat(chunks).toString() || null }));
    });
  });
  closers.push(() => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return listen(server);
}

const answer = (proto) => (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ external: true, proto, host: req.headers.host, path: req.url, echo: Buffer.concat(chunks).toString() }));
  });
};

// ── main ────────────────────────────────────────────────────────────────────────────────────

let client = null;
let server = null;
let exitCode = 0;
let runTls = null;
try {
  runTls = createRunTls({ runId: RUN_ID });
  const caPem = runTls.ca.certPem;
  const apiLeaf = runTls.issue([API, 'localhost', '127.0.0.1']);
  const tlsDir = mkdtempSync(join(tmpdir(), 'airsim-logs-m4c-'));
  tmpDirs.push(tlsDir);
  writeFileSync(join(tlsDir, 'ca.pem'), caPem);
  writeFileSync(join(tlsDir, `${API}.pem`), apiLeaf.certPem);
  writeFileSync(join(tlsDir, `${API}-key.pem`), apiLeaf.keyPem, { mode: 0o600 });

  // store-api proxy: one listener — sim 127.0.0.1 plain (HTTP/1.1 + h2c), ctl ::1 TLS terminate — in front of a
  // 3-host Target pool.
  const replicaPorts = [];
  for (const i of [0, 1, 2]) replicaPorts.push(await startReplica(i));
  const pool = createTargetPool(replicaPorts.map((p) => `127.0.0.1:${p}`));
  const apiPlan = {
    runId: RUN_ID,
    serviceId: API,
    revision: 1,
    ingress: [{ port: 0, mode: 'http', targetPort: replicaPorts[0], http2: false, tls: 'terminate' }],
    egress: [],
    peers: { '127.0.0.1': WEB, '::1': WEB },
    system: { healthPaths: ['/health'] },
    protocols: [],
    policies: { upstreamTimeout: 2000, decisionHeader: true },
    capture: { maxBodyBytes: 65536, redact: [], loadSampleRate: 1 },
  };
  const apiSink = collector();
  const apiIngress = await startIngress({
    cfg: { serviceId: API, runId: RUN_ID, tlsDir },
    ips: { sim: '127.0.0.1', ctl: '::1' },
    targetHost: '127.0.0.1',
    targets: pool,
    plan: () => apiPlan,
    matcher: () => null,
    validator: () => null,
    capture: () => createCapture(apiPlan, { serviceId: API, runId: RUN_ID }),
    ingest: apiSink,
    metrics: createMetrics(),
  });
  closers.push(() => apiIngress.close());
  const apiPort = apiIngress.listeners[0].port;

  const apiEvent = (pred, what) => waitFor(() => apiSink.events.find(pred), what);
  const byTrace = (res, direction = 'ingress') => apiEvent((e) => e.kind === 'http' && e.direction === direction && e.traceId === res.headers['x-air-trace-id'], `event ${res.headers['x-air-trace-id']}`);
  const marks = {};
  const mark = (name, e) => {
    marks[name] = e._id;
    return e;
  };

  // 1. Replicas: three HTTP/1.1 requests (round-robin 0, 1, 2).
  for (let i = 0; i < 3; i += 1) {
    const r = await call(http, { host: '127.0.0.1', port: apiPort, path: `/items/${i}` });
    const served = JSON.parse(r.text).replica;
    mark(`replica${served}`, await byTrace(r));
  }
  // 2. h2c prior knowledge: http.version 2 (+ the replica that served it).
  const h2 = await h2Get(`http://127.0.0.1:${apiPort}`, '/items/h2');
  if (h2.status !== 200) throw new Error(`h2c request: ${JSON.stringify(h2)}`);
  mark('h2c', await byTrace(h2));
  // 3. Load-mode request (x-air-load header → event.load).
  const load = await call(http, { host: '127.0.0.1', port: apiPort, path: '/items/load', headers: { [LOAD_HEADER]: LOAD_REPORT } });
  mark('load', await byTrace(load));
  // 4. TLS terminate on the ctl address: HTTP/1.1 and h2 (ALPN) → tls + http.version 2.
  const t1 = await call(https, { host: '::1', port: apiPort, servername: 'localhost', ca: caPem, path: '/items/tls' });
  if (t1.status !== 200) throw new Error(`tls request: ${JSON.stringify(t1)}`);
  mark('tls', await byTrace(t1));
  const t2 = await h2Get(`https://[::1]:${apiPort}`, '/items/tls-h2', {}, { ca: caPem, servername: 'localhost' });
  mark('tlsH2', await byTrace(t2));
  // 5. Plain HTTP on the TLS listener → tls-handshake-failed (ERR_SSL_HTTP_REQUEST).
  await new Promise((res) => {
    const sock = net.connect({ host: '::1', port: apiPort }, () => sock.write('GET /items/plain HTTP/1.1\r\nhost: x\r\n\r\n'));
    sock.on('error', () => res());
    sock.on('close', () => res());
    sock.resume();
  });
  mark('ingressHandshake', await apiEvent((e) => e.kind === 'tcp' && e.error?.code === 'tls-handshake-failed' && e.direction === 'ingress', 'ingress handshake failure'));

  // store-web proxy: peer egress to store-api with TLS terminate (Run CA leaf) and external egress.
  const webSink = collector();
  const webCapturePlan = { revision: 1, serviceId: WEB, capture: { maxBodyBytes: 65536, loadSampleRate: 1 } };
  const egressPort = await freePort();
  const webPlan = {
    runId: RUN_ID,
    serviceId: WEB,
    revision: 1,
    ingress: [],
    egress: [
      {
        port: egressPort,
        mode: 'http',
        tls: 'terminate',
        destinations: [{ serviceId: API, simIp: '127.0.0.1', port: apiPort, tls: 'terminate' }],
      },
    ],
    peers: {},
    policies: { upstreamTimeout: 2000, decisionHeader: true },
    capture: webCapturePlan.capture,
  };
  const egress = await startEgress({
    cfg: { serviceId: WEB, runId: RUN_ID, tlsDir },
    ips: { svc: '127.0.0.1' },
    plan: () => webPlan,
    capture: () => createCapture(webPlan, { serviceId: WEB, runId: RUN_ID }),
    ingest: webSink,
    metrics: createMetrics(),
  });
  closers.push(() => egress.close());
  const webEvent = (pred, what) => waitFor(() => webSink.events.find(pred), what);

  const eg = await call(https, {
    host: '127.0.0.1',
    port: egress.listeners[0].port,
    servername: API,
    ca: caPem,
    path: '/items/egress-tls',
    headers: { host: `${API}:${apiPort}` },
  });
  if (eg.status !== 200) throw new Error(`egress tls request: ${JSON.stringify(eg)}`);
  mark('egressTls', await webEvent((e) => e.kind === 'http' && e.direction === 'egress' && e.traceId === eg.headers['x-air-trace-id'], 'egress tls event'));
  // A client that does not trust the Run CA → tls-handshake-failed on the egress side.
  const bad = await call(https, { host: '127.0.0.1', port: egress.listeners[0].port, servername: API, path: '/items/untrusted' });
  if (!bad.error) throw new Error('untrusted client unexpectedly connected');
  mark('egressHandshake', await webEvent((e) => e.kind === 'tcp' && e.error?.code === 'tls-handshake-failed' && e.direction === 'egress', 'egress handshake failure'));

  // External egress: the "external" servers live on 127.0.0.1 (private → allowPrivate toggled via the plan).
  const extLeaf = runTls.issue(['api.example.test', 'private.example.test']);
  const extHttp = http.createServer({ keepAlive: true }, answer('http'));
  const extHttps = https.createServer({ cert: extLeaf.certPem, key: extLeaf.keyPem }, answer('https'));
  closers.push(() => new Promise((r) => { extHttp.closeAllConnections(); extHttp.close(() => r()); }));
  closers.push(() => new Promise((r) => { extHttps.closeAllConnections(); extHttps.close(() => r()); }));
  const P_HTTP = await listen(extHttp);
  const P_TLS = await listen(extHttps);
  const proxyHost = (await bindable('::1', P_HTTP)) && (await bindable('::1', P_TLS)) ? '::1' : '127.0.0.2';
  const extPlan = (allowPrivate) => ({
    revision: 1,
    serviceId: WEB,
    egress: [],
    capture: webCapturePlan.capture,
    system: {
      externalEgress: {
        allow: [
          { host: 'api.example.test', ports: [P_HTTP, P_TLS] },
          { host: 'private.example.test', ports: [P_HTTP, P_TLS] },
        ],
        allowPrivate,
      },
    },
  });
  let currentExt = extPlan(true);
  const ext = await startExternalEgress(
    {
      cfg: { serviceId: WEB, runId: RUN_ID },
      ips: { svc: proxyHost },
      plan: () => currentExt,
      capture: createCapture(currentExt, { serviceId: WEB, runId: RUN_ID }),
      ingest: webSink,
      metrics: createMetrics(),
    },
    { lookup: async () => [{ address: '127.0.0.1', family: 4 }] },
  );
  closers.push(() => ext.close());
  const extHttpCall = (host, path) => call(http, { host: proxyHost, port: P_HTTP, path, headers: { host } });
  const extTlsCall = (servername, path) =>
    call(https, { host: proxyHost, port: P_TLS, servername, ca: caPem, path, headers: { host: `${servername}:${P_TLS}` } });

  const okHttp = await extHttpCall(`api.example.test:${P_HTTP}`, '/orders');
  if (okHttp.status !== 200) throw new Error(`external http: ${JSON.stringify(okHttp)}`);
  mark('externalHttp', await webEvent((e) => e.kind === 'http' && e.request?.path === '/orders', 'external http event'));
  const okTls = await extTlsCall('api.example.test', '/secure');
  if (okTls.status !== 200) throw new Error(`external tls: ${JSON.stringify(okTls)}`);
  mark('externalTls', await webEvent((e) => e.kind === 'tcp' && e.phase === 'closed' && e.tls?.sni === 'api.example.test' && e.peer?.to === 'external:api.example.test', 'external tls event'));
  await extHttpCall('evil.example.org', '/spoof');
  mark('externalBlocked', await webEvent((e) => e.kind === 'http' && e.request?.path === '/spoof' && e.error?.code === EGRESS_BLOCKED, 'blocked event'));
  currentExt = extPlan(false);
  const priv = await extHttpCall(`private.example.test:${P_HTTP}`, '/private');
  if (priv.status !== 502) throw new Error(`private egress: ${JSON.stringify(priv)}`);
  mark('externalPrivate', await webEvent((e) => e.kind === 'http' && e.request?.path === '/private' && e.error?.code === EGRESS_PRIVATE_BLOCKED, 'private-blocked event'));
  await sleep(100);

  // Server: test database, real ingest module, real events router.
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const store = createStore(client.db(dbName));
  await store.ensureIndexes();
  const owner = { id: 'u-owner', email: 'owner@example.com', name: 'Owner', role: 'member' };
  await store.runs.create({ _id: RUN_ID, status: 'running', name: 'logs-m4c-recording', owner: { kind: 'user', id: owner.id, email: owner.email } });
  for (const id of [API, WEB]) await store.services.upsert(RUN_ID, id, { image: `aircode/${id}:1` });
  await store.plans.save(apiPlan);
  const ctx = { store, config: { ingestHost: '127.0.0.1' }, hub: null, log: null };
  const ingest = createIngest(ctx);
  const ndjson = (list) => `${list.map((e) => JSON.stringify(e)).join('\n')}\n`;
  for (const [serviceId, sink] of [[API, apiSink], [WEB, webSink]]) {
    const r = await ingest.ingestEvents({ runId: RUN_ID, serviceId }, ndjson(sink.events));
    log('ingest', serviceId, sink.events.length, JSON.stringify(r));
    if (r.rejected.length) throw new Error(`ingest rejected events: ${JSON.stringify(r.rejected)}`);
  }

  const app = express();
  app.use((req, res, next) => {
    req.user = owner;
    next();
  });
  app.use('/api/sim/runs', createEventsRouter(ctx));
  app.use('/api/sim/runs', createRunsRouter(ctx));
  app.use(errorMiddleware);
  await new Promise((r) => {
    server = app.listen(0, '127.0.0.1', r);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const responses = {};
  const get = async (path) => {
    const res = await fetch(`${base}${path}`);
    const body = await res.json();
    if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status} ${JSON.stringify(body)}`);
    responses[path] = body;
    return body;
  };
  const ev = (suffix) => `/api/sim/runs/${enc(RUN_ID)}/events${suffix}`;

  const list = await get(ev('?limit=100'));
  await get(ev('?kind=http&limit=100'));
  await get(ev('?kind=tcp&limit=100'));
  for (const e of list.items) await get(ev(`/${enc(e._id)}`));
  for (const [name, id] of Object.entries(marks)) {
    if (!list.items.some((e) => e._id === id)) throw new Error(`marked event ${name} (${id}) is missing from the list`);
  }
  // The fields the badges render must have survived ingest + query.
  const one = (name) => responses[ev(`/${enc(marks[name])}`)];
  const checks = {
    h2c: one('h2c').http?.version === '2',
    tls: one('tls').tls?.mode === 'terminate' && one('tls').tls.sni === 'localhost',
    replica: Number.isInteger(one('replica1').target?.replica),
    load: one('load').load?.reportId === LOAD_REPORT,
    egressTls: one('egressTls').tls?.mode === 'terminate',
    ingressHandshake: one('ingressHandshake').error?.message === 'ERR_SSL_HTTP_REQUEST',
    externalHttp: one('externalHttp').peer?.to === 'external:api.example.test',
    externalTls: one('externalTls').tls?.mode === 'passthrough',
    externalPrivate: one('externalPrivate').error?.code === EGRESS_PRIVATE_BLOCKED,
  };
  for (const [k, ok] of Object.entries(checks)) if (!ok) throw new Error(`recorded event check failed: ${k}`);

  const doc = {
    _recorded: {
      at: new Date().toISOString(),
      by: 'packages/protocol-server/test/client/record-logs-m4c.mjs',
      runId: RUN_ID,
      loadReportId: LOAD_REPORT,
      events: marks,
    },
    responses,
  };
  writeFileSync(OUT, `${JSON.stringify(doc, null, 2)}\n`);
  log('wrote', OUT, Object.keys(responses).length, 'responses', JSON.stringify(marks));
} catch (err) {
  console.error('[record-logs-m4c] failed:', err?.stack || err);
  exitCode = 1;
} finally {
  for (const c of closers.reverse()) {
    try {
      await c();
    } catch {
      // ignore
    }
  }
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  runTls?.dispose();
  if (server) await new Promise((r) => server.close(r));
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}
process.exit(exitCode);
