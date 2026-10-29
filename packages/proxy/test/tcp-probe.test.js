import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { startTcpRelay } from '../src/tcp.js';
import { createProber } from '../src/probe.js';
import { createCapture } from '../src/capture.js';

const listenOn = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const freePort = async () => {
  const s = net.createServer();
  const p = await listenOn(s);
  await new Promise((r) => s.close(r));
  return p;
};
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout waiting for condition');
};

function echoServer() {
  const s = net.createServer((c) => c.pipe(c));
  return s;
}

test('tcp relay: echo roundtrip, counts, events share _id', async () => {
  const echo = echoServer();
  const echoPort = await listenOn(echo);
  const events = [];
  // egress relay: listens on port 0 is not allowed by plan port, so pick a free port.
  const relayPort = await freePort();
  const plan = { ingress: [], egress: [{ port: relayPort, mode: 'tcp', destinations: [{ serviceId: 'b', simIp: '127.0.0.1', port: echoPort }] }] };
  const relay = await startTcpRelay({
    cfg: { serviceId: 'a' },
    ips: {},
    plan,
    capture: createCapture(plan, { serviceId: 'a', runId: 'r1' }),
    ingest: { enqueue: (e) => events.push(e) },
    bindHosts: { egress: ['127.0.0.1'] },
  });
  const c = net.connect(relay.listeners[0].port, '127.0.0.1');
  const got = [];
  c.on('data', (d) => got.push(d));
  c.write('hello');
  c.write(Buffer.alloc(1000, 1));
  await until(() => Buffer.concat(got).length >= 1005);
  c.end();
  await until(() => events.some((e) => e.phase === 'closed'));
  const open = events.find((e) => e.phase === 'open');
  const closed = events.find((e) => e.phase === 'closed');
  assert.equal(open.kind, 'tcp');
  assert.equal(open.decision, 'passthrough');
  assert.equal(open.peer.from, 'a');
  assert.equal(open.peer.to, 'b');
  assert.equal(closed._id, open._id);
  assert.equal(closed.tcp.bytesIn, 1005);
  assert.equal(closed.tcp.bytesOut, 1005);
  assert.equal(closed.tcp.closeReason, 'end');
  assert.ok(closed.timing.totalMs >= 0);
  await relay.close();
  await new Promise((r) => echo.close(r));
});

test('tcp relay: refused upstream closes client and records upstream-refused', async () => {
  const dead = await freePort();
  const relayPort = await freePort();
  const events = [];
  const plan = { ingress: [], egress: [{ port: relayPort, mode: 'tcp', destinations: [{ serviceId: 'b', simIp: '127.0.0.1', port: dead }] }] };
  const relay = await startTcpRelay({
    cfg: { serviceId: 'a' },
    ips: {},
    plan,
    capture: createCapture(plan, { serviceId: 'a', runId: 'r1' }),
    ingest: { enqueue: (e) => events.push(e) },
    bindHosts: { egress: ['127.0.0.1'] },
  });
  const c = net.connect(relay.listeners[0].port, '127.0.0.1');
  const closedClient = new Promise((r) => c.on('close', r));
  c.on('error', () => {});
  await closedClient;
  await until(() => events.some((e) => e.phase === 'closed'));
  const closed = events.find((e) => e.phase === 'closed');
  assert.equal(closed.tcp.closeReason, 'upstream-refused');
  assert.equal(closed.error.code, 'upstream-refused');
  await relay.close();
});

function httpServer(handler) {
  const s = http.createServer(handler);
  return s;
}

test('prober: starting -> healthy -> unhealthy after retries', async () => {
  let ok = true;
  const srv = httpServer((req, res) => {
    res.statusCode = ok ? 200 : 503;
    res.end('x');
  });
  const port = await listenOn(srv);
  const plan = { system: { health: { http: { port, path: '/health' }, interval: 20, timeout: 500, retries: 2 } } };
  const events = [];
  const capture = createCapture(plan, { serviceId: 'a', runId: 'r1' });
  const prober = createProber({ plan, capture, ingest: { enqueue: (e) => events.push(e) }, targetHost: '127.0.0.1' });
  assert.equal(prober.current().status, 'starting');
  prober.start();
  await until(() => prober.current().status === 'healthy');
  assert.ok(prober.current().lastCheckedAt);
  ok = false;
  await until(() => prober.current().status === 'unhealthy');
  prober.stop();
  assert.ok(events.length > 0);
  assert.ok(events.every((e) => e.system === true));
  await new Promise((r) => srv.close(r));
});

test('prober: tcp health and starting stays until success', async () => {
  const port = await freePort();
  const plan = { system: { health: { tcp: { port }, interval: 20, timeout: 200, retries: 5 } } };
  const prober = createProber({ plan, targetHost: '127.0.0.1' });
  await prober.tick?.();
  prober.start();
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(prober.current().status, 'starting');
  const srv = net.createServer((c) => c.end());
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  await until(() => prober.current().status === 'healthy');
  prober.stop();
  await new Promise((r) => srv.close(r));
});

test('probeMeta retries then posts JSON', async () => {
  let n = 0;
  const srv = httpServer((req, res) => {
    n += 1;
    if (n < 3) {
      res.statusCode = 500;
      return res.end('no');
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ serverName: 'x', releaseVersion: '1.2.3' }));
  });
  const port = await listenOn(srv);
  const posted = [];
  const prober = createProber({
    plan: { system: { metaEndpoint: `:${port}/meta` } },
    targetHost: '127.0.0.1',
    postMeta: async (r) => posted.push(r),
    metaDelayMs: 10,
  });
  const result = await prober.probeMeta();
  assert.equal(n, 3);
  assert.equal(result.ok, true);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].metadata.releaseVersion, '1.2.3');
  await new Promise((r) => srv.close(r));
});

test('probeMeta gives up after 5 attempts', async () => {
  let n = 0;
  const srv = httpServer((req, res) => {
    n += 1;
    res.statusCode = 404;
    res.end();
  });
  const port = await listenOn(srv);
  const posted = [];
  const prober = createProber({
    plan: { system: { metaEndpoint: `:${port}/meta` } },
    targetHost: '127.0.0.1',
    postMeta: async (r) => posted.push(r),
    metaDelayMs: 5,
  });
  const result = await prober.probeMeta();
  assert.equal(n, 5);
  assert.equal(result.ok, false);
  assert.equal(posted.length, 1);
  await new Promise((r) => srv.close(r));
});
