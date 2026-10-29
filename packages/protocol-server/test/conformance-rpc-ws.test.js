// Contract test for docs/m3-contracts.md §X13 (AC-P1-13): conformance jobs for JSON-RPC and WebSocket
// protocols are built by the server module from a real compiled plan, run by the real driver
// (packages/proxy/src/driver.js) against in-process Targets, and the stored report is asserted.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { WebSocketServer } from 'ws';
import { sampleValue, wrapEnvelope, wireSettings } from 'protocol-designer/wire';
import { createConformance } from '../server/conformance/index.js';
import { compilePlan } from '../server/compiler/index.js';
// Relative imports: worktrees resolve workspace packages to the main checkout.
import { runConformance } from '../../proxy/src/driver.js';
import { main as cliMain } from '../../cli/bin/airsim.js';

const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const WALLET = readJson('./fixtures/designer/wallet-ledger-rpc@1.1.0.json');
const FLEET = readJson('./fixtures/designer/fleet-dispatch-realtime-api@2.0.0.json');

const RPC_TOKEN = 'Bearer ledger-token';
const WS_TOKEN = 'tok-ws';
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ── In-process Targets ────────────────────────────────────────────────────────

/** JSON-RPC server built from wallet-ledger-rpc@1.1.0: valid samples, one invalid result, one error. */
function startRpcTarget() {
  const calls = [];
  const models = WALLET.spec.models;
  const methods = new Map(WALLET.spec.methods.map((m) => [m.name, m]));
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const send = (code, body) => {
        res.writeHead(code, body === undefined ? {} : { 'content-type': 'application/json' });
        res.end(body === undefined ? undefined : JSON.stringify(body));
      };
      let call;
      try { call = JSON.parse(raw); } catch { return send(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
      calls.push({ url: req.url, auth: req.headers.authorization, trace: req.headers['x-air-trace-id'], call });
      if (req.url !== '/rpc') return send(404, { code: 'not_found' });
      if (req.headers.authorization !== RPC_TOKEN) return send(401, { code: 'unauthorized' });
      const spec = methods.get(call.method);
      if (call.id === undefined) return send(204);
      if (!spec) return send(200, { jsonrpc: '2.0', id: call.id, error: { code: -32601, message: 'Method not found' } });
      if (call.method === 'transfer.get') return send(200, { jsonrpc: '2.0', id: call.id, error: { code: 1002, message: 'Transfer not found' } });
      // Invalid result: id must be a string and the other required members are missing.
      if (call.method === 'account.get') return send(200, { jsonrpc: '2.0', id: call.id, result: { id: 42 } });
      send(200, { jsonrpc: '2.0', id: call.id, result: sampleValue(spec.result?.schema, models) });
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, calls, port: server.address().port })));
}

/**
 * WebSocket server like examples/golden-store/fixtures/ws-stub (fleet-dispatch-realtime-api@2.0.0, base /v1),
 * except that every connection must first send `hello` with the right token (`/connection › hello`).
 * goOnline answers an invalid driverStatusChanged; ackNotice is never answered.
 */
function startWsTarget() {
  const models = FLEET.spec.models;
  const wire = wireSettings(FLEET.spec);
  const BASE = '/v1';
  const channels = FLEET.spec.channels.map((c) => {
    const parts = c.address.split('/').map((seg) => (/^\{[^}]+\}$/.test(seg) ? '[^/]+' : seg));
    return { ...c, re: new RegExp(`^${BASE}${parts.join('/')}$`) };
  });
  const connections = [];
  const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url, 'http://x').pathname;
    const channel = channels.find((c) => c.re.test(path));
    if (!channel) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      return socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, channel, req, path));
  });

  function onConnection(ws, channel, req, path) {
    const conn = { channel: channel.address, path, trace: req.headers['x-air-trace-id'], auth: req.headers.authorization, received: [], authed: false };
    connections.push(conn);
    const byName = (name) => channel.messages.find((m) => m.name === name);
    const push = (name, payload) => ws.send(JSON.stringify(wrapEnvelope(name, payload, wire)));
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      const type = msg?.[wire.typeField];
      const data = msg?.[wire.dataField];
      conn.received.push({ type, data });
      if (type === 'hello') {
        if (data?.token !== WS_TOKEN) return ws.close(4401, 'unauthorized');
        conn.authed = true;
      } else if (!conn.authed) {
        return ws.close(4401, 'unauthorized');
      }
      const def = byName(type);
      if (!def || def.direction !== 'client' || !def.reply || type === 'ackNotice') return;
      const payload = sampleValue(byName(def.reply).payload, models);
      if (isObj(payload) && 'requestId' in payload && typeof data?.requestId === 'string') payload.requestId = data.requestId;
      if (type === 'goOnline') payload.status = 'bogus';
      push(def.reply, payload);
    });
  }
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, wss, connections, port: server.address().port })));
}

// ── Server side: plan + conformance service ───────────────────────────────────

let rpc;
let wsT;
let plan;

before(async () => {
  rpc = await startRpcTarget();
  wsT = await startWsTarget();
  // The Run does not specify targets: T = supported version, every operation is bypassed.
  const serve = (snap, port) => ({
    protocolId: snap.protocolId, name: snap.name, type: snap.type, port,
    supported: snap, target: snap, targetSpecified: false,
  });
  plan = await compilePlan({
    runId: 'r1',
    serviceId: 'svc',
    revision: 2,
    simulation: { overrides: [], stubs: [] },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    topology: {
      ingress: [
        { port: rpc.port, mode: 'protocol', protocols: [WALLET.protocolId] },
        { port: wsT.port, mode: 'protocol', protocols: [FLEET.protocolId] },
      ],
      egress: [], peers: {}, ctlGateway: null,
    },
    serves: [serve(WALLET, rpc.port), serve(FLEET, wsT.port)],
  });
});

after(async () => {
  for (const c of wsT?.wss.clients || []) c.terminate();
  wsT?.wss.close();
  wsT?.server.closeAllConnections?.();
  rpc?.server.closeAllConnections?.();
  await Promise.all([rpc, wsT].filter(Boolean).map((t) => new Promise((r) => t.server.close(r))));
});

const conformanceConfig = ({ wsAuth = true } = {}) => ({
  timeout: 400,
  fixtures: [
    { operation: 'transfer.create', request: { path: '/', body: { amount: 99, memo: 'fx' } } },
    { operation: 'channel:/trips/{tripId}', request: { path: '/trips/t-1' } },
    { operation: '/trips/{tripId} › watchTrip', request: { path: '/trips/t-1', wsPayload: { requestId: 'rq-fixed' } } },
  ],
  auth: {
    headers: { authorization: RPC_TOKEN },
    ...(wsAuth && { ws: { message: '/connection › hello', payload: { token: WS_TOKEN } } }),
  },
});

function setup(conformance) {
  const reports = new Map();
  const sentJobs = [];
  const store = {
    runs: { get: async (id) => (id === 'r1' ? { _id: 'r1', status: 'running', config: { conformance } } : null) },
    plans: { latest: async () => plan },
    services: {
      get: async (r, s) => (s === 'driver' ? { _id: 'driver' } : {
        docker: { simIp: '127.0.0.1' }, image: { ref: 'aircode/ledger:1.1.0', id: 'sha256:x' }, metadata: {},
      }),
    },
    reports: {
      save: async (d) => { reports.set(d._id, structuredClone(d)); return d; },
      get: async (id) => reports.get(id) ?? null,
      listByRun: async () => [...reports.values()],
    },
  };
  // The driver's ack result flows back exactly as the ingest layer delivers it (main.js 'conform.run').
  const ingest = {
    control: {
      send: async (runId, to, cmd) => {
        sentJobs.push(structuredClone(cmd.job));
        return runConformance({ reportId: cmd.reportId, ...cmd.job });
      },
    },
  };
  return { svc: createConformance({ store, ingest }), reports, sentJobs };
}

async function runJob(body, conformance = conformanceConfig()) {
  const { svc, reports, sentJobs } = setup(conformance);
  try {
    const { reportId } = await svc.startJob('r1', { service: 'svc', ...body });
    let r;
    for (let i = 0; i < 300 && !(r = await svc.getReport('r1', reportId))?.finishedAt; i++) await new Promise((x) => setTimeout(x, 20));
    assert.ok(r?.finishedAt, 'report finished');
    return { report: r, job: sentJobs[0], stored: reports.get(reportId) };
  } finally {
    svc.close();
  }
}

const statusOf = (report) => Object.fromEntries(report.results.map((x) => [x.operation, [x.status, x.reason]]));

// ── JSON-RPC ──────────────────────────────────────────────────────────────────

test('JSON-RPC: without includeUnsafe every selected method is skipped and nothing is called', async () => {
  rpc.calls.length = 0;
  const { report, job } = await runJob({ protocol: WALLET.protocolId, select: ['ns:transfer'] });
  assert.deepEqual(job.operations.map((o) => o.key).sort(), ['transfer.create', 'transfer.get', 'transfer.list', 'transfer.quote']);
  assert.ok(job.operations.every((o) => o.kind === 'method' && o.safe === false && o.basePath === '/rpc'));
  assert.equal(job.includeUnsafe, false);
  assert.deepEqual(report.summary, { passed: 0, failed: 0, inconclusive: 0, skipped: 4 });
  assert.ok(report.results.every((x) => x.reason === 'unsafe-skipped' && x.protocolId === WALLET.protocolId));
  assert.equal(rpc.calls.length, 0);
});

test('JSON-RPC: includeUnsafe runs the calls and checks result schemas and errors', async () => {
  rpc.calls.length = 0;
  const { report, job, stored } = await runJob({
    protocol: WALLET.name,
    includeUnsafe: true,
    select: ['ns:transfer', 'account.get', 'session.heartbeat'],
  });
  assert.equal(job.destination.port, rpc.port);
  assert.deepEqual(statusOf(report), {
    'transfer.create': ['passed', undefined],
    'transfer.get': ['failed', 'rpc-error'],
    'transfer.quote': ['passed', undefined],
    'transfer.list': ['passed', undefined],
    'account.get': ['failed', 'schema-violation'],
    'session.heartbeat': ['inconclusive', 'notification'],
  });
  assert.deepEqual(report.summary, { passed: 3, failed: 2, inconclusive: 1, skipped: 0 });
  const by = Object.fromEntries(report.results.map((x) => [x.operation, x]));
  assert.ok(by['account.get'].violations.length > 0);
  assert.match(by['transfer.get'].violations[0].message, /1002/);
  assert.ok(report.results.every((x) => x.traceId));
  // Requests: POST basePath, JSON-RPC 2.0 envelope, T param samples + fixture body, auth + trace headers.
  const create = rpc.calls.find((c) => c.call.method === 'transfer.create');
  assert.equal(create.url, '/rpc');
  assert.equal(create.call.jsonrpc, '2.0');
  assert.ok(create.call.id !== undefined);
  assert.equal(create.call.params.amount, 99);
  assert.equal(create.call.params.memo, 'fx');
  assert.equal(typeof create.call.params.fromAccountId, 'string');
  assert.equal(typeof create.call.params.toAccountId, 'string');
  assert.equal(create.auth, RPC_TOKEN);
  assert.equal(create.trace, by['transfer.create'].traceId);
  const heartbeat = rpc.calls.find((c) => c.call.method === 'session.heartbeat');
  assert.equal(heartbeat.call.id, undefined, 'notifications are sent without id');
  assert.equal(JSON.stringify(stored).includes('ledger-token'), false);
});

// ── WebSocket ─────────────────────────────────────────────────────────────────

const WS_EXPECTED = {
  '/connection › hello': ['passed', undefined],
  '/connection › heartbeat': ['passed', undefined],
  '/driver › goOnline': ['failed', 'schema-violation'],
  '/driver › goOffline': ['passed', undefined],
  '/driver › acceptJob': ['passed', undefined],
  '/trips/{tripId} › watchTrip': ['passed', undefined],
  '/trips/{tripId} › cancelTrip': ['passed', undefined],
  '/trips/{tripId} › sendChatMessage': ['passed', undefined],
  '/ops/zones/{zoneId} › watchZone': ['skipped', 'no-fixture'],
  '/notifications › ackNotice': ['failed', 'timeout'],
};

test('WebSocket: auth.ws message first, client messages with replies validated per channel', async () => {
  wsT.connections.length = 0;
  const { report, job, stored } = await runJob({ protocol: FLEET.name });
  // Only client messages with a reply are conformance cases.
  assert.deepEqual(job.operations.map((o) => o.key).sort(), Object.keys(WS_EXPECTED).sort());
  const hello = job.operations.find((o) => o.key === '/connection › hello');
  assert.equal(hello.kind, 'message');
  assert.equal(hello.channel, '/connection');
  assert.equal(hello.basePath, '/v1');
  assert.equal(hello.reply.name, 'welcome');
  assert.equal(hello.auth.ws.message, '/connection › hello');
  assert.equal(job.destination.port, wsT.port);
  assert.deepEqual(statusOf(report), WS_EXPECTED);
  assert.deepEqual(report.summary, { passed: 7, failed: 2, inconclusive: 0, skipped: 1 });
  const by = Object.fromEntries(report.results.map((x) => [x.operation, x]));
  assert.ok(by['/driver › goOnline'].violations.some((v) => /status/.test(v.path)));
  // One connection per testable channel; each starts with the auth hello carrying the configured token.
  assert.deepEqual(wsT.connections.map((c) => c.path).sort(), ['/v1/connection', '/v1/driver', '/v1/notifications', '/v1/trips/t-1']);
  for (const c of wsT.connections) {
    assert.equal(c.received[0].type, 'hello');
    assert.equal(c.received[0].data.token, WS_TOKEN);
    assert.ok(c.trace, 'trace id on the upgrade request');
  }
  const trips = wsT.connections.find((c) => c.path === '/v1/trips/t-1');
  assert.equal(trips.received.find((m) => m.type === 'watchTrip').data.requestId, 'rq-fixed');
  assert.equal(by['/trips/{tripId} › watchTrip'].traceId, trips.trace);
  const conn = wsT.connections.find((c) => c.path === '/v1/connection');
  assert.deepEqual(conn.received.map((m) => m.type), ['hello', 'hello', 'heartbeat']);
  assert.equal(conn.received[1].data.token, WS_TOKEN, 'the auth payload also applies to the auth message case');
  assert.equal(JSON.stringify(stored).includes(WS_TOKEN), false);
});

test('WebSocket: without conformance.auth.ws the Target closes every connection (auth)', async () => {
  const { report } = await runJob({ protocol: FLEET.protocolId }, conformanceConfig({ wsAuth: false }));
  for (const r of report.results) {
    if (r.operation === '/ops/zones/{zoneId} › watchZone') assert.deepEqual([r.status, r.reason], ['skipped', 'no-fixture']);
    else assert.deepEqual([r.status, r.reason], ['failed', 'auth'], r.operation);
  }
  assert.deepEqual(report.summary, { passed: 0, failed: 9, inconclusive: 0, skipped: 1 });
});

test('mixed job: each protocol is driven on its own ingress port', async () => {
  const { report, job } = await runJob({ includeUnsafe: true, select: ['ns:system', 'channel:/connection'] });
  assert.deepEqual(job.operations.map((o) => [o.key, o.port]), [
    ['system.ping', rpc.port],
    ['/connection › hello', wsT.port],
    ['/connection › heartbeat', wsT.port],
  ]);
  assert.deepEqual(report.summary, { passed: 3, failed: 0, inconclusive: 0, skipped: 0 });
});

// ── CLI ───────────────────────────────────────────────────────────────────────

test('cli conform passes --protocol and --select to the server', async () => {
  const bodies = [];
  const fake = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      const json = (code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };
      if (req.method === 'POST' && req.url === '/api/sim/runs/r1/conformance') {
        bodies.push(JSON.parse(data));
        return json(202, { reportId: 'cf-1' });
      }
      if (req.url === '/api/sim/runs/r1/conformance/cf-1') {
        return json(200, { _id: 'cf-1', finishedAt: new Date().toISOString(), summary: { passed: 1, failed: 0, inconclusive: 0, skipped: 0 }, results: [] });
      }
      json(404, { error: 'nf', code: 'not-found' });
    });
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  try {
    let out = '';
    const io = { out: { write: (s) => { out += s; } }, err: { write: () => {} } };
    const code = await cliMain(['conform', 'r1', '--service', 'svc', '--protocol', WALLET.name, '--select', 'ns:transfer', '--include-unsafe',
      '--server', `http://127.0.0.1:${fake.address().port}`], io);
    assert.equal(code, 0);
    assert.deepEqual(bodies[0], { service: 'svc', includeUnsafe: true, all: false, protocol: WALLET.name, select: ['ns:transfer'] });
    assert.match(out, /통과 1/);
  } finally {
    fake.close();
  }
});
