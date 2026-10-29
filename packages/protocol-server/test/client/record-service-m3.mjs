#!/usr/bin/env node
// Records the real API responses rendered by the Service page additions (FR-7.8, FR-8.9):
// container logs tab and WebSocket message injection on open connections.
//
// Usage (needs the test MongoDB only - no Docker, no external network):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-service-m3.mjs
//
// In-process: the real Plan Compiler (Fleet Dispatch Realtime API S 1.0.0 -> T 2.0.0), the real proxy ingress
// with a WebSocket Target, the real ingest module, the real container log collector (fake Docker adapter that
// returns demuxed text) and the real admin app (local mode = local admin, the run owner). The control channel is
// wired straight to the proxy's own injectMessage (what the proxy's 'ws.inject' command handler calls).
// Output: fixtures/service-m3.json =
//   { _recorded: { at, runId, serviceId, openConnection: {...}, ... },
//     responses: { "<METHOD path?query>": { status, body } },
//     logsLater: { "<path?query>": { status, body } },       (the same logs request after more output)
//     injects: [ { name, connectionId, request, status, body } ] }
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { WebSocket, WebSocketServer } from 'ws';
import { compilePlan } from '../../server/compiler/index.js';
import { createStore } from '../../server/store/index.js';
import { createIngest } from '../../server/ingest/index.js';
import { createRunController } from '../../server/runs/controller.js';
import { createAdminApp } from '../../server/app.js';
import { createLogs } from '../../server/logs/index.js';
import { LOCAL_USER } from '../../server/auth/index.js';
import { startIngress } from '../../../proxy/src/ingress.js';
import { injectMessage } from '../../../proxy/src/ws.js';
import { createMetrics } from '../../../proxy/src/metrics.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/service-m3.json');
const RUN_ID = 'r-20261029-svcm3';
const SERVICE = 'fleet-gw';
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[record-service-m3]', ...a);
const designer = (name) => JSON.parse(readFileSync(resolve(here, `../fixtures/designer/${name}.json`), 'utf8'));

async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

const closers = [];
let client = null;
let server = null;
let controller = null;
let exitCode = 0;
try {
  const S = designer('fleet-dispatch-realtime-api@1.0.0');
  const T = designer('fleet-dispatch-realtime-api@2.0.0');
  const plan = await compilePlan({
    runId: RUN_ID,
    serviceId: SERVICE,
    revision: 1,
    simulation: { enumMap: { status: { waiting: 'driver_arrived' } } },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol' }], egress: [], peers: { '127.0.0.1': 'client-app' }, ctlGateway: null },
    serves: [{ protocolId: T.protocolId, name: T.name, type: T.type, supported: S, target: T }],
  });

  // WebSocket Target (S 1.0.0): replies to goOnline.
  const targetConns = [];
  const tserver = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (offers) => (offers.has('fleet.v1') ? 'fleet.v1' : false) });
  tserver.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => targetConns.push(ws)));
  closers.push(() => new Promise((r) => { for (const c of targetConns) c.terminate(); tserver.closeAllConnections?.(); tserver.close(r); }));
  const targetPort = await new Promise((r) => tserver.listen(0, '127.0.0.1', () => r(tserver.address().port)));

  const events = [];
  const ingestSink = { enqueue(e) { events.push(JSON.parse(JSON.stringify(e))); return true; } };
  plan.ingress = [{ port: 0, mode: 'protocol', targetPort }];
  const ing = await startIngress({
    cfg: { serviceId: SERVICE, runId: RUN_ID },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest: ingestSink,
    metrics: createMetrics(),
  });
  closers.push(() => ing.close());
  const wsPort = ing.listeners[0].port;

  const connect = (path, protocols) => new Promise((resolveP, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${wsPort}${path}`, protocols);
    ws.on('message', () => {});
    ws.once('open', () => resolveP(ws));
    ws.once('error', reject);
    closers.push(() => ws.terminate());
  });
  // A short-lived connection (closed) and one that stays open on the /driver channel.
  const short = await connect('/v1/notifications', ['fleet.v2', 'fleet.v1']);
  await sleep(50);
  await new Promise((r) => { short.once('close', r); short.close(1000, 'done'); });
  const driver = await connect('/v1/driver', ['fleet.v1']);
  driver.send(JSON.stringify({ type: 'goOnline', data: { requestId: 'r-1', vehicleId: 'v-1' } }));
  await waitFor(() => events.some((e) => e.kind === 'ws-connection' && e.operationKey === '/driver' && e.phase === 'open'));
  await waitFor(() => events.some((e) => e.kind === 'ws-connection' && e.phase === 'closed'));
  await sleep(100);

  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const db = client.db(dbName);
  const store = createStore(db);
  await store.ensureIndexes();
  const owner = { kind: 'user', id: LOCAL_USER.id, email: LOCAL_USER.email };
  await store.runs.create({ _id: RUN_ID, name: 'service-m3', status: 'running', owner, swaps: [] });
  await store.services.upsert(RUN_ID, SERVICE, {
    role: 'service', status: 'healthy', planRevision: 1, image: { ref: 'aircode/fleet-gw:1.0.0' },
    docker: { targetId: 'T-fleet', proxyId: 'P-fleet' },
  });
  await store.plans.save(plan);

  // Container logs: the real collector over a fake Docker adapter.
  const out = new Map([
    ['T-fleet', ['fleet-gw 1.0.0 listening on :8080', 'GET /health 200 1ms', 'ws connect /v1/driver', 'ws message goOnline'].join('\n') + '\n'],
    ['P-fleet', ['[proxy] plan revision 1 loaded', '[proxy] ingress listening :18080', '[proxy] control channel connected'].join('\n') + '\n'],
  ]);
  const docker = { logs: async (id) => { if (!out.has(id)) throw new Error('no such container'); return out.get(id); } };
  const logs = createLogs({ db, docker, config: { retentionDays: 1 }, log: { warn() {} } });
  await logs.pollOnce();

  const ctx = {
    config: { ingestHost: '127.0.0.1', subnetPool: '10.232.0.0/16' },
    store,
    hub: { publish() {} },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    clientDist: '/nonexistent',
    logs,
  };
  ctx.ingest = createIngest(ctx);
  const ndjson = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
  const ir = await ctx.ingest.ingestEvents({ runId: RUN_ID, serviceId: SERVICE }, ndjson);
  if (ir.rejected.length) throw new Error(`ingest rejected events: ${JSON.stringify(ir.rejected)}`);
  // The control channel reaches the proxy's own ws.inject handler; errors carry the code as the message.
  ctx.ingest.control.send = async (runId, serviceId, command) => {
    if (command.type !== 'ws.inject') throw new Error(`unexpected command ${command.type}`);
    const { eventId } = injectMessage({ connectionId: command.connectionId, message: command.message, payload: command.payload });
    return { ok: true, eventId };
  };

  controller = createRunController(ctx);
  ctx.controller = controller;
  const app = createAdminApp(ctx);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    log(res.status, method, path, body === undefined ? '' : JSON.stringify(body));
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };

  const runPath = `/api/sim/runs/${enc(RUN_ID)}`;
  const svcPath = `${runPath}/services/${enc(SERVICE)}`;
  const responses = {};
  const get = async (path, into = responses) => {
    into[`GET ${path}`] = await call('GET', path);
    if (into[`GET ${path}`].status !== 200) throw new Error(`GET ${path}: ${JSON.stringify(into[`GET ${path}`])}`);
    return into[`GET ${path}`].body;
  };
  await get(runPath);
  await get(`${runPath}/coverage`);
  await get(`${svcPath}/plan`);
  const openQuery = `${runPath}/events?serviceId=${enc(SERVICE)}&phase=open&limit=200`;
  const open = await get(openQuery);
  const conn = open.items.find((e) => e.kind === 'ws-connection' && e.operationKey === '/driver');
  if (!conn) throw new Error('no open /driver connection recorded');

  const logsPath = (q) => `${svcPath}/logs?${q}`;
  await get(logsPath('tail=200&container=target'));
  await get(logsPath('tail=200&container=proxy'));
  await get(logsPath('tail=100&container=target'));
  // More output arrives: the same request answers more lines on the next poll.
  out.set('T-fleet', `${out.get('T-fleet')}ws inject driverStatusChanged\nGET /health 200 1ms\n`);
  await logs.pollOnce();
  const logsLater = {};
  await get(logsPath('tail=200&container=target'), logsLater);

  // Injection: success, with a payload, and the three error answers.
  const injectPath = (id) => `${svcPath}/ws/${enc(id)}/inject`;
  const injects = [];
  const inject = async (name, id, request, expected) => {
    const r = await call('POST', injectPath(id), request);
    if (r.status !== expected) throw new Error(`${name}: expected ${expected}, got ${r.status} ${JSON.stringify(r.body)}`);
    injects.push({ name, connectionId: id, request, ...r });
  };
  await inject('ok', conn.connectionId, { message: '/driver › driverStatusChanged' }, 200);
  await inject('payload', conn.connectionId, { message: '/driver › driverStatusChanged', payload: { requestId: 'r-1', status: 'busy' } }, 200);
  await inject('connection-not-found', 'no-such-connection', { message: '/driver › driverStatusChanged' }, 404);
  await inject('message-not-found', conn.connectionId, { message: '/driver › noSuchMessage' }, 404);
  await inject('message-not-server-direction', conn.connectionId, { message: '/driver › goOnline' }, 400);

  const doc = {
    _recorded: {
      at: new Date().toISOString(),
      by: 'packages/protocol-server/test/client/record-service-m3.mjs',
      runId: RUN_ID,
      serviceId: SERVICE,
      connectionId: conn.connectionId,
      openQuery,
    },
    responses,
    logsLater,
    injects,
  };
  writeFileSync(OUT, `${JSON.stringify(doc)}\n`);
  log('wrote', OUT);
} catch (err) {
  console.error('[record-service-m3] failed:', err?.stack || err);
  exitCode = 1;
} finally {
  for (const c of closers.reverse()) {
    try { await c(); } catch { /* ignore */ }
  }
  try { await controller?.close?.(); } catch { /* ignore */ }
  if (server) { server.close(); server.closeAllConnections?.(); }
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}
process.exit(exitCode);
