// Target replicas (docs/m4-contracts.md §X5/§X9): round-robin over replicas, connect-error failover with a 5 s
// skip, event `target` only with more than one replica. In-process Targets on 127.0.0.1 with distinct ports
// (pool entries `host:port`).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { startIngress } from '../src/ingress.js';
import { startTcpRelay } from '../src/tcp.js';
import { createCapture } from '../src/capture.js';
import { loadProxyConfig, parseTargetHosts } from '../src/config.js';
import {
  createTargetPool,
  parseTargetEntry,
  isConnectError,
  targetPoolOf,
  withTargetFailover,
  DEFAULT_DOWN_MS,
} from '../src/targets.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(10);
  }
}

function makeIngest() {
  return { events: [], enqueue(e) { this.events.push(e); return true; } };
}
const metrics = { record() { return true; }, adjust() {} };

/** Fake clock shared by the pools of this file (markDown windows). */
let clock = 1_800_000_000_000;
const now = () => clock;

const closers = [];
after(async () => {
  for (const c of closers.reverse()) await c().catch(() => {});
});

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server.address().port);
    });
  });
}

async function closeHttp(server) {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(() => r()));
}

function request(port, { method = 'GET', path = '/', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json;
        try {
          json = text ? JSON.parse(text) : undefined;
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

// ── pool unit ────────────────────────────────────────────────────────────────

test('createTargetPool: round-robin, markDown skips a replica for 5 s, all down falls back to round-robin', () => {
  let t = 1000;
  const pool = createTargetPool(['10.0.0.3', '10.0.0.4', '10.0.0.5'], { now: () => t });
  assert.equal(pool.size, 3);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(() => pool.pick()), [
    { host: '10.0.0.3', replica: 0 },
    { host: '10.0.0.4', replica: 1 },
    { host: '10.0.0.5', replica: 2 },
    { host: '10.0.0.3', replica: 0 },
    { host: '10.0.0.4', replica: 1 },
    { host: '10.0.0.5', replica: 2 },
  ]);
  pool.markDown(1);
  assert.equal(DEFAULT_DOWN_MS, 5000);
  assert.deepEqual([0, 1, 2, 3].map(() => pool.pick().replica), [0, 2, 0, 2]);
  t += 4999;
  assert.equal(pool.isDown(1), true);
  t += 2;
  assert.equal(pool.isDown(1), false);
  assert.deepEqual([0, 1, 2].map(() => pool.pick().replica).sort(), [0, 1, 2]);
  // first(): health probes keep using the first healthy replica.
  pool.markDown(0);
  assert.equal(pool.first().replica, 1);
  pool.markDown(1);
  pool.markDown(2);
  assert.equal(pool.first().replica, 0);
  assert.deepEqual([0, 1, 2].map(() => pool.pick().replica).sort(), [0, 1, 2]);

  assert.deepEqual(parseTargetEntry('127.0.0.1:8080'), { host: '127.0.0.1', port: 8080 });
  assert.deepEqual(parseTargetEntry('[::1]:81'), { host: '::1', port: 81 });
  assert.deepEqual(parseTargetEntry('10.1.2.3'), { host: '10.1.2.3' });
  assert.deepEqual(createTargetPool(['127.0.0.1:9']).pick(), { host: '127.0.0.1', port: 9, replica: 0 });
  assert.equal(createTargetPool([]).size, 1);

  assert.equal(isConnectError(Object.assign(new Error('x'), { code: 'ECONNREFUSED' })), true);
  assert.equal(isConnectError(Object.assign(new Error('x'), { code: 'EHOSTUNREACH' })), true);
  assert.equal(isConnectError(Object.assign(new Error('x'), { code: 'ECONNRESET' })), false);
});

test('withTargetFailover: one retry on the next replica after a connect error; single host = one attempt, no pick', async () => {
  const pool = createTargetPool(['a:1', 'b:2', 'c:3'], { now });
  const seen = [];
  const picks = [];
  const r = await withTargetFailover(pool, { host: 'target', port: 80 }, async (t) => {
    seen.push(t.replica);
    return t.replica === 0 ? { connectError: true } : { ok: t.replica };
  }, (t) => picks.push(t));
  assert.deepEqual(seen, [0, 1]);
  assert.deepEqual(r, { ok: 1 });
  assert.equal(pool.isDown(0), true);
  assert.deepEqual(picks.map((p) => [p.host, p.port]), [['a', 1], ['b', 2]]);
  // Retried only once: two refusals in a row answer the second result.
  const twice = await withTargetFailover(pool, { host: 'target', port: 80 }, async () => ({ connectError: true, n: 1 }));
  assert.deepEqual(twice, { connectError: true, n: 1 });

  const single = [];
  const one = createTargetPool(['only']);
  await withTargetFailover(one, { host: 'target', port: 80 }, async (t) => {
    single.push(t);
    return { connectError: true };
  }, () => assert.fail('no pick recorded with a single host'));
  assert.deepEqual(single, [{ host: 'target', port: 80, replica: 0 }]);
});

test('§X9 config: AIRSIM_TARGET_HOSTS JSON array, absent → [targetHost], invalid → error; one pool per cfg', () => {
  const base = {
    AIRSIM_RUN_ID: 'r1',
    AIRSIM_SERVICE_ID: 'svc',
    AIRSIM_TOKEN: 't',
    AIRSIM_INGEST_URL: 'http://server:8080',
    AIRSIM_SUBNETS: JSON.stringify({ ctl: '10.0.0.0/24', sim: '10.1.0.0/24' }),
  };
  const off = loadProxyConfig(base);
  assert.equal(off.targetHost, 'target');
  assert.deepEqual(off.targetHosts, ['target']);
  const on = loadProxyConfig({ ...base, AIRSIM_TARGET_HOSTS: '["172.30.0.3","172.30.0.4"]' });
  assert.deepEqual(on.targetHosts, ['172.30.0.3', '172.30.0.4']);
  assert.equal(on.targetHost, 'target');
  assert.deepEqual(loadProxyConfig({ ...base, AIRSIM_TARGET_HOSTS: '[]' }).targetHosts, ['target']);
  assert.throws(() => loadProxyConfig({ ...base, AIRSIM_TARGET_HOSTS: 'nope' }), /AIRSIM_TARGET_HOSTS/);
  assert.throws(() => loadProxyConfig({ ...base, AIRSIM_TARGET_HOSTS: '[1,2]' }), /AIRSIM_TARGET_HOSTS/);
  assert.equal(parseTargetHosts(undefined), null);

  // The ingress and the tcp relay of one proxy share the pool of its cfg.
  assert.equal(targetPoolOf({ cfg: on }, 'target'), targetPoolOf({ cfg: on }, 'target'));
  assert.equal(targetPoolOf({ cfg: on }, 'target').size, 2);
  assert.equal(targetPoolOf({ cfg: off }, 'target').size, 1);
});

// ── HTTP ingress ─────────────────────────────────────────────────────────────

const httpTargets = [];

function startHttpTarget(replica, port = 0) {
  const t = httpTargets[replica] || { replica, log: [], upgrades: 0 };
  httpTargets[replica] = t;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      t.log.push({ method: req.method, url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ replica, method: req.method, body }));
    });
  });
  server.on('upgrade', (req, socket) => {
    t.upgrades += 1;
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from(`r${replica}:`), d])));
    socket.on('end', () => socket.end());
  });
  t.server = server;
  return listen(server, port).then((p) => {
    t.port = p;
    return t;
  });
}

function httpPlan(targetPort) {
  return {
    runId: 'run-rep',
    serviceId: 'api',
    revision: 1,
    ingress: [{ port: 0, mode: 'http', targetPort }],
    egress: [],
    peers: { '127.0.0.1': 'client' },
    system: {},
    protocols: [],
    policies: { upstreamTimeout: 2000, decisionHeader: true },
    capture: { maxBodyBytes: 65536, redact: [] },
  };
}

async function startHttpIngress({ targets, cfg = { serviceId: 'api', runId: 'run-rep' }, targetPort }) {
  const plan = httpPlan(targetPort);
  const ingest = makeIngest();
  const capture = createCapture(plan, { serviceId: 'api', runId: 'run-rep' });
  const ing = await startIngress({
    cfg,
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    ...(targets ? { targets } : {}),
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => capture,
    ingest,
    metrics,
  });
  closers.push(() => ing.close());
  return { port: ing.listeners[0].port, ingest };
}

let httpPool;
let httpIngress;

before(async () => {
  for (const i of [0, 1, 2]) await startHttpTarget(i);
  closers.push(async () => {
    for (const t of httpTargets) if (t.server.listening) await closeHttp(t.server);
  });
  httpPool = createTargetPool(httpTargets.map((t) => `127.0.0.1:${t.port}`), { now });
  // The listener targetPort is unused: every pool entry carries its own port.
  httpIngress = await startHttpIngress({ targets: httpPool, targetPort: 1 });
});

const eventOf = (ingest, res) =>
  waitFor(() => ingest.events.find((e) => e.traceId === res.headers['x-air-trace-id'] && e.kind === 'http'));

test('HTTP forward: 30 requests → 10/10/10 round-robin, every event carries target { replica, host }', async () => {
  const before = httpTargets.map((t) => t.log.length);
  const served = [0, 0, 0];
  for (let i = 0; i < 30; i += 1) {
    const r = await request(httpIngress.port, { path: `/items/${i}` });
    assert.equal(r.status, 200);
    served[r.json.replica] += 1;
    const e = await eventOf(httpIngress.ingest, r);
    assert.deepEqual(e.target, { replica: r.json.replica, host: '127.0.0.1' });
    assert.equal(e.response.status, 200);
  }
  assert.deepEqual(served, [10, 10, 10]);
  assert.deepEqual(httpTargets.map((t, i) => t.log.length - before[i]), [10, 10, 10]);
});

test('HTTP forward: a closed Target → no failed request (bodies intact), its replica skipped for 5 s', async () => {
  const dead = httpTargets[1];
  const deadPort = dead.port;
  await closeHttp(dead.server);
  await sleep(100); // keep-alive sockets to the closed Target are gone

  const served = [0, 0, 0];
  for (let i = 0; i < 20; i += 1) {
    const post = i % 2 === 1;
    const body = post ? JSON.stringify({ n: i, pad: 'x'.repeat(2000) }) : undefined;
    const r = await request(httpIngress.port, {
      method: post ? 'POST' : 'GET',
      path: `/after/${i}`,
      body,
      headers: post ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {},
    });
    assert.equal(r.status, 200, `request ${i} failed: ${r.text}`);
    if (post) assert.equal(r.json.body, body);
    served[r.json.replica] += 1;
    const e = await eventOf(httpIngress.ingest, r);
    assert.notEqual(e.target.replica, 1);
    assert.equal(e.error, undefined);
  }
  assert.equal(served[1], 0);
  assert.equal(served[0] + served[2], 20);
  assert.ok(served[0] >= 9 && served[2] >= 9, `remaining replicas share the load: ${served}`);
  assert.equal(httpPool.isDown(1), true);

  // Back on the same port but still inside the 5 s window: not used.
  await startHttpTarget(1, deadPort);
  const logBefore = dead.log.length;
  for (let i = 0; i < 6; i += 1) assert.equal((await request(httpIngress.port, { path: `/window/${i}` })).status, 200);
  assert.equal(dead.log.length, logBefore);

  // After 5 s the replica is in the rotation again.
  clock += DEFAULT_DOWN_MS + 1;
  const again = [0, 0, 0];
  for (let i = 0; i < 6; i += 1) again[(await request(httpIngress.port, { path: `/again/${i}` })).json.replica] += 1;
  assert.deepEqual(again, [2, 2, 2]);
});

test('WS upgrade passthrough: round-robin over replicas with target on the event', async () => {
  const before = httpTargets.map((t) => t.upgrades);
  const replies = [];
  for (let i = 0; i < 3; i += 1) {
    const sock = net.connect(httpIngress.port, '127.0.0.1');
    let buf = '';
    sock.on('data', (d) => { buf += d.toString('latin1'); });
    sock.write('GET /socket HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    await waitFor(() => buf.includes('\r\n\r\n'));
    sock.write('hi');
    await waitFor(() => /r\d:hi/.test(buf));
    replies.push(Number(/r(\d):hi/.exec(buf)[1]));
    sock.end();
    await new Promise((r) => sock.once('close', r));
  }
  assert.deepEqual(replies.sort(), [0, 1, 2]);
  assert.deepEqual(httpTargets.map((t, i) => t.upgrades - before[i]), [1, 1, 1]);
  const evs = await waitFor(() => {
    const list = httpIngress.ingest.events.filter((e) => e.request?.path === '/socket' && e.ws?.raw);
    return list.length >= 3 ? list : null;
  });
  assert.deepEqual(evs.map((e) => e.target.replica).sort(), [0, 1, 2]);
});

test('single host: no target field on events (M3 shape), also with a one-entry AIRSIM_TARGET_HOSTS', async () => {
  const t0 = httpTargets[0];
  for (const cfg of [
    { serviceId: 'api', runId: 'run-rep' },
    { serviceId: 'api', runId: 'run-rep', targetHost: '127.0.0.1', targetHosts: ['127.0.0.1'] },
  ]) {
    const ing = await startHttpIngress({ cfg, targetPort: t0.port });
    const r = await request(ing.port, { path: '/single' });
    assert.equal(r.status, 200);
    assert.equal(r.json.replica, 0);
    const e = await eventOf(ing.ingest, r);
    assert.equal('target' in e, false);
  }
});

// ── JSON-RPC forward ─────────────────────────────────────────────────────────

test('JSON-RPC forward: round-robin with target on the call / batch events; simulated elements have none', async () => {
  const WALLET_S = fixture('wallet-ledger-rpc@1.1.0');
  const WALLET_T = fixture('wallet-ledger-rpc@2.0.0');
  const targets = [];
  for (const replica of [0, 1, 2]) {
    const t = { replica, calls: 0 };
    t.server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        t.calls += 1;
        const doc = JSON.parse(Buffer.concat(chunks).toString());
        const answer = (call) => ({ jsonrpc: '2.0', id: call.id, result: { replica, echo: call.method } });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(Array.isArray(doc) ? doc.map(answer) : answer(doc)));
      });
    });
    t.port = await listen(t.server);
    targets.push(t);
  }
  closers.push(async () => {
    for (const t of targets) if (t.server.listening) await closeHttp(t.server);
  });
  const plan = await compilePlan({
    runId: 'run-rep',
    serviceId: 'wallet',
    revision: 1,
    simulation: { overrides: [{ operation: 'account.get', decision: 'bypass' }] },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol', targetPort: 1 }], egress: [], peers: {}, ctlGateway: null },
    serves: [{ protocolId: WALLET_T.protocolId, name: WALLET_T.name, type: WALLET_T.type, supported: WALLET_S, target: WALLET_T }],
  });
  const ingest = makeIngest();
  const pool = createTargetPool(targets.map((t) => `127.0.0.1:${t.port}`), { now });
  const ing = await startIngress({
    cfg: { serviceId: 'wallet', runId: 'run-rep' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    targets: pool,
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics,
  });
  closers.push(() => ing.close());
  const port = ing.listeners[0].port;
  const call = (body) =>
    request(port, { method: 'POST', path: '/v2/rpc', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

  const replicas = [];
  for (let i = 0; i < 3; i += 1) {
    const r = await call({ jsonrpc: '2.0', id: i, method: 'account.get', params: { accountId: 'acc_1' } });
    assert.equal(r.status, 200);
    replicas.push(r.json.result.replica);
    const e = await waitFor(() => ingest.events.find((x) => x.traceId === r.headers['x-air-trace-id']));
    assert.equal(e.kind, 'jsonrpc');
    assert.deepEqual(e.target, { replica: r.json.result.replica, host: '127.0.0.1' });
  }
  assert.deepEqual(replicas.sort(), [0, 1, 2]);
  assert.deepEqual(targets.map((t) => t.calls), [1, 1, 1]);

  // Failover: after three picks the round-robin is back at replica 0; close it → the call goes to another replica.
  const next = pool.entries[0];
  await closeHttp(targets[next.replica].server);
  await sleep(100);
  const r = await call({ jsonrpc: '2.0', id: 9, method: 'account.get', params: { accountId: 'acc_1' } });
  assert.equal(r.status, 200);
  assert.notEqual(r.json.result.replica, next.replica);

  const batch = await call([
    { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'acc_1' } },
    { jsonrpc: '2.0', id: 2, method: 'hold.create', params: { accountId: 'acc_1', amount: { amount: '5.00', currency: 'EUR' }, expiresAt: '2026-11-01T00:00:00Z', idempotencyKey: '8f0c1f1e-3d0e-4f0e-9a52-0b7e3c1a2b4d' } },
  ]);
  assert.equal(batch.status, 200);
  const evs = await waitFor(() => {
    const list = ingest.events.filter((x) => x.traceId === batch.headers['x-air-trace-id']);
    return list.length >= 3 ? list : null;
  });
  const container = evs.find((x) => x.kind === 'jsonrpc-batch');
  const fwd = evs.find((x) => x.kind === 'jsonrpc' && x.operationKey === 'account.get');
  const sim = evs.find((x) => x.kind === 'jsonrpc' && x.operationKey === 'hold.create');
  assert.ok(container.target && Number.isInteger(container.target.replica));
  assert.deepEqual(fwd.target, container.target);
  assert.equal(sim.decision, 'simulate');
  assert.equal('target' in sim, false);
});

// ── WebSocket protocol (message-level) ───────────────────────────────────────

test('WS protocol upgrade: connections round-robin, ws-connection / ws-message events carry target, failover', async () => {
  const FLEET1 = fixture('fleet-dispatch-realtime-api@1.0.0');
  const FLEET2 = fixture('fleet-dispatch-realtime-api@2.0.0');
  const targets = [];
  for (const replica of [0, 1, 2]) {
    const t = { replica, conns: 0 };
    t.server = http.createServer((req, res) => {
      res.writeHead(404);
      res.end();
    });
    t.wss = new WebSocketServer({ noServer: true, handleProtocols: (offers) => (offers.has('fleet.v1') ? 'fleet.v1' : false) });
    t.server.on('upgrade', (req, socket, head) => {
      t.wss.handleUpgrade(req, socket, head, () => {
        t.conns += 1;
      });
    });
    t.port = await listen(t.server);
    targets.push(t);
  }
  closers.push(async () => {
    for (const t of targets) {
      for (const c of t.wss.clients) c.terminate();
      if (t.server.listening) await closeHttp(t.server);
    }
  });
  const plan = await compilePlan({
    runId: 'run-rep',
    serviceId: 'fleet-gw',
    revision: 1,
    simulation: {},
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol', targetPort: 1 }], egress: [], peers: {}, ctlGateway: null },
    serves: [{ protocolId: FLEET2.protocolId, name: FLEET2.name, type: FLEET2.type, supported: FLEET1, target: FLEET2 }],
  });
  const ingest = makeIngest();
  const pool = createTargetPool(targets.map((t) => `127.0.0.1:${t.port}`), { now });
  const ing = await startIngress({
    cfg: { serviceId: 'fleet-gw', runId: 'run-rep' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    targets: pool,
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics,
  });
  closers.push(() => ing.close());
  const port = ing.listeners[0].port;
  const open = () =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/driver`);
      ws.once('open', () => resolve(ws));
      ws.once('error', reject);
    });

  const clients = [];
  for (let i = 0; i < 3; i += 1) clients.push(await open());
  await waitFor(() => targets.every((t) => t.conns === 1));
  clients[0].send(JSON.stringify({ type: 'locationUpdate', data: { position: { lat: 1, lng: 2, accuracyM: 3 }, speedKmh: 1, ts: '2026-10-28T09:30:00Z' } }));
  const msg = await waitFor(() => ingest.events.find((e) => e.kind === 'ws-message'));
  const opens = ingest.events.filter((e) => e.kind === 'ws-connection');
  assert.deepEqual(opens.map((e) => e.target.replica).sort(), [0, 1, 2]);
  const conn = opens.find((e) => e.connectionId === msg.connectionId);
  assert.deepEqual(msg.target, conn.target);

  // After three picks the round-robin is back at replica 0; close it: the new connection opens on another replica.
  const next = pool.entries[0].replica;
  for (const c of targets[next].wss.clients) c.terminate();
  await closeHttp(targets[next].server);
  const c4 = await open();
  clients.push(c4);
  const totals = targets.map((t) => t.conns);
  assert.equal(totals.reduce((a, b) => a + b, 0), 4);
  assert.equal(totals[next], 1);
  assert.equal(pool.isDown(next), true);
  for (const c of clients) c.terminate();
});

// ── TCP ingress relay ────────────────────────────────────────────────────────

test('TCP ingress relay: connections round-robin with target on open/closed events, closed replica skipped', async () => {
  const targets = [];
  for (const replica of [0, 1, 2]) {
    const t = { replica, conns: 0, sockets: new Set() };
    t.server = net.createServer((c) => {
      t.conns += 1;
      t.sockets.add(c);
      c.on('close', () => t.sockets.delete(c));
      c.on('data', (d) => c.write(Buffer.concat([Buffer.from(`r${replica}:`), d])));
      c.on('end', () => c.end());
    });
    t.port = await listen(t.server);
    targets.push(t);
  }
  const closeTcp = async (t) => {
    for (const s of t.sockets) s.destroy();
    await new Promise((r) => t.server.close(() => r()));
  };
  closers.push(async () => {
    for (const t of targets) if (t.server.listening) await closeTcp(t);
  });
  const plan = { runId: 'run-rep', serviceId: 'db', ingress: [{ port: 0, mode: 'tcp', capture: { payload: false, maxBytesPerDirection: 65536, decoder: null } }], egress: [] };
  const ingest = makeIngest();
  const pool = createTargetPool(targets.map((t) => `127.0.0.1:${t.port}`), { now });
  const relay = await startTcpRelay({
    cfg: { serviceId: 'db' },
    ips: {},
    plan,
    capture: createCapture(plan, { serviceId: 'db', runId: 'run-rep' }),
    ingest,
    targetHost: '127.0.0.1',
    targets: pool,
    bindHosts: { ingress: ['127.0.0.1'] },
  });
  closers.push(() => relay.close());
  const port = relay.listeners[0].port;
  const roundtrip = async (text) => {
    const c = net.connect(port, '127.0.0.1');
    let got = '';
    c.on('data', (d) => { got += d.toString(); });
    c.write(text);
    await waitFor(() => got.endsWith(text));
    c.end();
    await new Promise((r) => c.once('close', r));
    return Number(/^r(\d):/.exec(got)[1]);
  };

  const replicas = [];
  for (let i = 0; i < 6; i += 1) replicas.push(await roundtrip(`ping${i}`));
  assert.deepEqual([0, 1, 2].map((r) => replicas.filter((x) => x === r).length), [2, 2, 2]);
  const closed = await waitFor(() => {
    const list = ingest.events.filter((e) => e.kind === 'tcp' && e.phase === 'closed');
    return list.length >= 6 ? list : null;
  });
  for (const e of closed) assert.equal(e.target.host, '127.0.0.1');
  const opened = ingest.events.filter((e) => e.kind === 'tcp' && e.phase === 'open');
  assert.deepEqual(opened.map((e) => e.target.replica).sort(), [0, 0, 1, 1, 2, 2]);

  await closeTcp(targets[2]);
  const after = [];
  for (let i = 0; i < 6; i += 1) after.push(await roundtrip(`again${i}`));
  assert.equal(after.includes(2), false);
  assert.equal(pool.isDown(2), true);
  const late = await waitFor(() => {
    const list = ingest.events.filter((e) => e.kind === 'tcp' && e.phase === 'closed');
    return list.length >= 12 ? list.slice(6) : null;
  });
  for (const e of late) {
    assert.notEqual(e.target.replica, 2);
    assert.equal(e.error, undefined);
    assert.equal(e.tcp.closeReason, 'end');
  }
});

test('TCP relay with a single target: no target field', async () => {
  const echo = net.createServer((c) => c.pipe(c));
  const tport = await listen(echo);
  closers.push(() => new Promise((r) => echo.close(() => r())));
  const plan = { runId: 'run-rep', serviceId: 'db', ingress: [{ port: tport, mode: 'tcp', capture: { payload: false, maxBytesPerDirection: 65536, decoder: null } }], egress: [] };
  const ingest = makeIngest();
  // The ingress relay dials targetHost:<listener port>: the relay binds [::1]:P, the Target listens on 127.0.0.1:P.
  const relay = await startTcpRelay({
    cfg: { serviceId: 'db' },
    ips: {},
    plan,
    capture: createCapture(plan, { serviceId: 'db', runId: 'run-rep' }),
    ingest,
    targetHost: '127.0.0.1',
    bindHosts: { ingress: ['::1'] },
  });
  closers.push(() => relay.close());
  const c = net.connect(relay.listeners[0].port, '::1');
  let got = '';
  c.on('data', (d) => { got += d.toString(); });
  c.write('solo');
  await waitFor(() => got === 'solo');
  c.end();
  await new Promise((r) => c.once('close', r));
  const ev = await waitFor(() => ingest.events.find((e) => e.kind === 'tcp' && e.phase === 'closed'));
  assert.equal('target' in ev, false);
  assert.equal(ev.error, undefined);
});
