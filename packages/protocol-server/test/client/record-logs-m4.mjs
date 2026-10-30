#!/usr/bin/env node
// Records real tcp-message events, a tcp connection and an event replay for the LogsPage render tests
// (docs/m4-contracts.md §G: Replay button, tcp-message rows, "메시지" tab).
//
// Usage (needs the test MongoDB only - no Docker images, no external network):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-logs-m4.mjs
//
// 1. Real tcp relay (packages/proxy/src/tcp.js, plan from the real compiler) with the mongodb / redis decoder in
//    front of a fake server that replays packages/proxy/test/fixtures/tcp/*.json byte for byte.
// 2. Real ingress (packages/proxy/src/ingress.js) in front of an in-process Target for Online Store API
//    S=1.1.0 -> T=2.0.0; the real 'replay' control handler (packages/proxy/src/main.js) sends the replay through it.
// 3. The events the proxy enqueued are ingested (NDJSON) through the real server ingest module into a throwaway test
//    database; the real events router and the real replay router (server/replay) answer the requests.
// 4. Output fixtures/logs-m4.json: { _recorded, responses: { "<GET path?query>": body }, replay: { ok, notRunning } }
//    where replay.* are { status, body } of POST .../events/:id/replay.
import http from 'node:http';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { MongoClient } from 'mongodb';
import { compilePlan } from '../../server/compiler/index.js';
import { createStore } from '../../server/store/index.js';
import { createIngest } from '../../server/ingest/index.js';
import { createEventsRouter } from '../../server/routes/events.js';
import { createRunsRouter } from '../../server/routes/runs.js';
import { createReplayRouter } from '../../server/routes/replay.js';
import { createReplay } from '../../server/replay/index.js';
import { errorMiddleware } from '../../server/errors.js';
import { startIngress } from '../../../proxy/src/ingress.js';
import { startTcpRelay } from '../../../proxy/src/tcp.js';
import { createCapture } from '../../../proxy/src/capture.js';
import { createMetrics } from '../../../proxy/src/metrics.js';
import { createControlHandlers, createPlanValidators } from '../../../proxy/src/main.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/logs-m4.json');
const RUN_ID = 'r-20261030-logsm4';
const STORE_API = 'store-api';
const STORE_DB = 'store-db';
const CACHE = 'cache';
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[record-logs-m4]', ...a);

const designer = (name) => JSON.parse(readFileSync(resolve(here, `../fixtures/designer/${name}.json`), 'utf8'));
const tcpFixture = (name) => JSON.parse(readFileSync(resolve(here, `../../../proxy/test/fixtures/tcp/${name}.json`), 'utf8'));
const connectionsOf = (fx) => (fx.connections || [fx]).map((c) => c.chunks.map((ch) => ({ dir: ch.dir, buf: Buffer.from(ch.data, 'base64') })));

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

/** Event collector standing in for the proxy's ingest client (enqueue order kept, serialized like NDJSON). */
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

// ── HTTP: Online Store API ingress + Target ─────────────────────────────────────────────────

function startTarget() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const buf = Buffer.from(JSON.stringify({ ok: true, method: req.method, url: req.url, echo: text || null }));
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': buf.length });
      res.end(buf);
    });
  });
  closers.push(() => new Promise((r) => { server.closeAllConnections(); server.close(r); }));
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
}

function httpCall(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolveP, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const h = { ...headers };
    if (payload) {
      h['content-type'] = 'application/json';
      h['content-length'] = payload.length;
    }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolveP({ status: res.statusCode, trace: res.headers['x-air-trace-id'], text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

// ── TCP: relay + fake server replaying the recorded wire sessions ───────────────────────────

function waitBytes(sock, received, n) {
  return new Promise((resolveP) => {
    const check = () => {
      if (received() >= n || sock.destroyed) {
        sock.off('data', onData);
        sock.off('close', check);
        resolveP();
      }
    };
    const onData = () => setImmediate(check);
    sock.on('data', onData);
    sock.on('close', check);
    check();
  });
}

async function startReplayServer() {
  const scripts = [];
  const server = net.createServer((sock) => {
    const script = scripts.shift() || [];
    let got = 0;
    sock.on('data', (d) => { got += d.length; });
    sock.on('error', () => {});
    (async () => {
      let needIn = 0;
      for (const ch of script) {
        if (ch.dir === 'in') {
          needIn += ch.buf.length;
          continue;
        }
        await waitBytes(sock, () => got, needIn);
        if (sock.destroyed) return;
        sock.write(ch.buf);
      }
    })();
  });
  // The relay dials target:<listener port>: the fake Target listens on [::1]:P, the relay binds 127.0.0.1:P.
  await new Promise((r) => server.listen(0, '::1', r));
  closers.push(() => new Promise((r) => server.close(() => r())));
  return { port: server.address().port, scripts };
}

async function playClient(port, script) {
  const c = net.connect(port, '127.0.0.1');
  c.on('error', () => {});
  await new Promise((r) => c.once('connect', r));
  let got = 0;
  c.on('data', (d) => { got += d.length; });
  let needOut = 0;
  for (const ch of script) {
    if (ch.dir === 'out') {
      needOut += ch.buf.length;
      continue;
    }
    await waitBytes(c, () => got, needOut);
    c.write(ch.buf);
  }
  await waitBytes(c, () => got, needOut);
  c.end();
  if (!c.destroyed) await new Promise((r) => c.once('close', r));
}

async function startTcpService(serviceId, decoder, redact, sink) {
  const fake = await startReplayServer();
  const plan = await compilePlan({
    runId: RUN_ID,
    serviceId,
    revision: 1,
    simulation: {},
    serves: [],
    capture: { maxBodyBytes: 65536, redact, redactDefaults: true, bodySampleRate: 1, fullBody: false, fullBodyMaxBytes: 10485760, loadSampleRate: 0.01 },
    topology: { ingress: [{ port: fake.port, mode: 'tcp' }], egress: [], peers: { '127.0.0.1': 'client-app' }, ctlGateway: null },
    tcpServes: [{ protocol: 'tcp', port: fake.port, capture: { decoder } }],
  });
  const bodyDir = mkdtempSync(join(tmpdir(), 'airsim-logs-m4-'));
  tmpDirs.push(bodyDir);
  const relay = await startTcpRelay({
    cfg: { serviceId },
    ips: {},
    plan,
    capture: createCapture(plan, { serviceId, runId: RUN_ID, bodyDir }),
    ingest: sink,
    metrics: { record() {} },
    targetHost: '::1',
    bindHosts: { ingress: ['127.0.0.1'] },
  });
  closers.unshift(() => relay.close());
  return { plan, fake, port: relay.listeners[0].port, sink };
}

async function play(svc, script) {
  const before = svc.sink.events.filter((e) => e.kind === 'tcp' && e.phase === 'closed').length;
  svc.fake.scripts.push(script);
  await playClient(svc.port, script);
  await waitFor(() => svc.sink.events.filter((e) => e.kind === 'tcp' && e.phase === 'closed').length > before);
}

// ── main ────────────────────────────────────────────────────────────────────────────────────

let client = null;
let server = null;
let exitCode = 0;
try {
  // HTTP service with a real ingress and the proxy's control handlers (replay).
  const S = designer('online-store-api@1.1.0');
  const T = designer('online-store-api@2.0.0');
  const targetPort = await startTarget();
  const httpPlan = await compilePlan({
    runId: RUN_ID,
    serviceId: STORE_API,
    revision: 1,
    simulation: { overrides: [], stubs: [] },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol', targetPort }], egress: [], peers: { '127.0.0.1': 'client-app' }, ctlGateway: null },
    serves: [{ protocolId: T.protocolId, name: T.name, type: T.type, supported: S, target: T }],
  });
  httpPlan.ingress = [{ port: 0, mode: 'protocol', targetPort }];
  const httpSink = collector();
  const ingress = await startIngress({
    cfg: { serviceId: STORE_API, runId: RUN_ID },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => httpPlan,
    matcher: () => null,
    validator: () => createPlanValidators(httpPlan),
    capture: () => createCapture(httpPlan, { serviceId: STORE_API, runId: RUN_ID }),
    ingest: httpSink,
    metrics: createMetrics(),
  });
  closers.push(() => ingress.close());
  const handlers = createControlHandlers({
    cfg: { serviceId: STORE_API, runId: RUN_ID },
    ips: { sim: '127.0.0.1' },
    state: { plan: httpPlan, ingressListeners: ingress.listeners },
    planClient: { get: async () => httpPlan },
    ingest: { flush: async () => {}, queueLength: () => 0, dropped: () => 0 },
    metrics: createMetrics(),
    shutdown: () => {},
  });

  const sent = await httpCall(ingress.listeners[0].port, 'POST', '/v2/products/p1/reviews?lang=en', {
    headers: { authorization: 'Bearer secret-token-1234', 'x-request-tag': 'orig' },
    body: { rating: 5, comment: 'great' },
  });
  log('http ->', sent.status, sent.text.slice(0, 100));
  const original = await waitFor(() => httpSink.events.find((e) => e.traceId === sent.trace && e.kind === 'http'));

  // TCP services: mongodb (two connections) and redis (one).
  const mongoSink = collector();
  const redisSink = collector();
  const mongo = await startTcpService(STORE_DB, 'mongodb', ['$..name', '$.filter.name'], mongoSink);
  const redis = await startTcpService(CACHE, 'redis', ['$.f1'], redisSink);
  for (const script of connectionsOf(tcpFixture('mongodb'))) await play(mongo, script);
  for (const script of connectionsOf(tcpFixture('redis'))) await play(redis, script);
  log('tcp events: mongodb', mongoSink.events.length, 'redis', redisSink.events.length);

  // Server: test database, real ingest module, real routers.
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const store = createStore(client.db(dbName));
  await store.ensureIndexes();
  const owner = { id: 'u-owner', email: 'owner@example.com', name: 'Owner', role: 'member' };
  await store.runs.create({ _id: RUN_ID, status: 'running', name: 'logs-m4-recording', owner: { kind: 'user', id: owner.id, email: owner.email } });
  for (const id of [STORE_API, STORE_DB, CACHE]) await store.services.upsert(RUN_ID, id, { image: `aircode/${id}:1` });
  await store.plans.save(httpPlan);
  const ctx = { store, config: { ingestHost: '127.0.0.1' }, hub: null, log: null };
  const ingest = createIngest(ctx);
  const ndjson = (list) => `${list.map((e) => JSON.stringify(e)).join('\n')}\n`;
  const ingested = new Map();
  async function ingestNew(serviceId, sink) {
    const from = ingested.get(serviceId) || 0;
    const list = sink.events.slice(from);
    if (!list.length) return;
    const r = await ingest.ingestEvents({ runId: RUN_ID, serviceId }, ndjson(list));
    ingested.set(serviceId, sink.events.length);
    log('ingest', serviceId, JSON.stringify(r));
    if (r.rejected.length) throw new Error(`ingest rejected events: ${JSON.stringify(r.rejected)}`);
  }
  await ingestNew(STORE_API, httpSink);
  await ingestNew(STORE_DB, mongoSink);
  await ingestNew(CACHE, redisSink);

  // Replay service: the control channel forwards to the proxy's real 'replay' handler (ack errors are thrown like
  // server/ingest/index.js does for { ok: false } acks).
  const replayService = createReplay({
    store,
    ingest: {
      control: {
        async send(runId, serviceId, command) {
          if (serviceId !== STORE_API) throw new Error(`control channel not connected: ${runId}/${serviceId}`);
          try {
            return await handlers[command.type]({ ...command, requestId: 'rq-1' });
          } catch (err) {
            throw new Error(err.message);
          }
        },
      },
    },
    auth: { audit: async () => {} },
  });
  const app = express();
  app.use((req, res, next) => {
    req.user = owner;
    next();
  });
  app.use('/api/sim/runs', createReplayRouter({ replay: replayService }));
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
  const post = async (path) => {
    const res = await fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    return { status: res.status, body: await res.json() };
  };
  const ev = (suffix) => `/api/sim/runs/${enc(RUN_ID)}/events${suffix}`;

  // Replay the recorded request (running run) and ingest the event the ingress recorded for it.
  const replay = {};
  replay.ok = await post(ev(`/${enc(original._id)}/replay`));
  if (replay.ok.status !== 200) throw new Error(`replay: ${JSON.stringify(replay.ok)}`);
  const replayedId = replay.ok.body.eventId;
  await waitFor(() => httpSink.events.some((e) => e._id === replayedId));
  await ingestNew(STORE_API, httpSink);
  // The same replay on a stopped run: the real 409 answer.
  await store.runs.setStatus(RUN_ID, 'stopped');
  replay.notRunning = await post(ev(`/${enc(original._id)}/replay`));
  await store.runs.setStatus(RUN_ID, 'running');
  if (replay.notRunning.status !== 409) throw new Error(`replay on stopped run: ${JSON.stringify(replay.notRunning)}`);
  log('replay ->', JSON.stringify(replay.ok.body), JSON.stringify(replay.notRunning.body).slice(0, 100));

  // Event list, details and the tcp message queries.
  const list = await get(ev('?limit=100'));
  await get(ev(`/${enc(original._id)}`));
  await get(ev(`/${enc(replayedId)}`));
  const conns = list.items.filter((e) => e.kind === 'tcp' && e.phase === 'closed');
  if (conns.length !== 3) throw new Error(`expected 3 closed tcp connections, got ${conns.length}`);
  const connMessages = {};
  for (const c of conns) {
    await get(ev(`/${enc(c._id)}`));
    const msgs = await get(ev(`?kind=tcp-message&trace=${enc(c.traceId)}&limit=500`));
    connMessages[c._id] = msgs.items.length;
    for (const m of msgs.items) await get(ev(`/${enc(m._id)}`));
  }
  await get(ev('?kind=http&limit=100'));
  await get(ev('?kind=tcp-message&limit=100'));
  await get(ev('?kind=tcp&limit=100'));

  const mongoConns = conns.filter((c) => c.serviceId === STORE_DB);
  const redisConn = conns.find((c) => c.serviceId === CACHE);
  const doc = {
    _recorded: {
      at: new Date().toISOString(),
      by: 'packages/protocol-server/test/client/record-logs-m4.mjs',
      runId: RUN_ID,
      httpEventId: original._id,
      replayedEventId: replayedId,
      mongoConnectionIds: mongoConns.map((c) => c._id),
      redisConnectionId: redisConn._id,
      messageCounts: connMessages,
    },
    responses,
    replay,
  };
  writeFileSync(OUT, `${JSON.stringify(doc, null, 2)}\n`);
  log('wrote', OUT, Object.keys(responses).length, 'responses');
} catch (err) {
  console.error('[record-logs-m4] failed:', err?.stack || err);
  exitCode = 1;
} finally {
  for (const c of closers) {
    try {
      await c();
    } catch {
      // ignore
    }
  }
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
  if (server) await new Promise((r) => server.close(r));
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}
process.exit(exitCode);
