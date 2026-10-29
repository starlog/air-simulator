// Unit/integration tests for the air-proxy runtime core: config, netif, ingest client, metrics, control, plan client.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { gunzipSync } from 'node:zlib';
import { loadProxyConfig, ingestEndpoint } from '../src/config.js';
import { discoverInterfaces, inSubnet } from '../src/netif.js';
import { createIngestClient } from '../src/ingest-client.js';
import { createMetrics } from '../src/metrics.js';
import { connectControl, createSseParser } from '../src/control.js';
import { createPlanClient } from '../src/plan-client.js';
import { liveRef, listenerKinds } from '../src/main.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 3000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(stepMs);
  }
}

const servers = [];
async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const { port } = server.address();
  return { server, url: `http://127.0.0.1:${port}` };
}
after(async () => {
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(() => r()));
  }
});

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/** Fake ingest /events endpoint recording decoded batches. */
async function fakeEvents({ fail = () => false } = {}) {
  const batches = [];
  const requests = [];
  const { url } = await startServer(async (req, res) => {
    const raw = await readBody(req);
    requests.push({ method: req.method, url: req.url, headers: req.headers });
    if (fail(requests.length)) {
      res.writeHead(503).end('down');
      return;
    }
    const text = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
    const events = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    batches.push(events);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: events.length }));
  });
  return { url, batches, requests, all: () => batches.flat() };
}

const ev = (i, extra = {}) => ({
  id: `e${i}`,
  runId: 'r1',
  serviceId: 's1',
  kind: 'http',
  direction: 'ingress',
  request: { method: 'GET', path: `/x/${i}`, headers: {}, body: `req-${i}`, bodySize: 5 },
  response: { status: 200, headers: {}, body: `res-${i}`, bodySize: 5 },
  ...extra,
});

describe('config', () => {
  const base = {
    AIRSIM_RUN_ID: 'r1',
    AIRSIM_SERVICE_ID: 'store-api',
    AIRSIM_TOKEN: 'tok',
    AIRSIM_INGEST_URL: 'http://host.docker.internal:4310/',
    AIRSIM_SUBNETS: JSON.stringify({ ctl: '10.0.0.0/26', sim: '10.0.0.64/26', svc: '10.0.0.128/26' }),
  };

  test('loads required variables with defaults', () => {
    const cfg = loadProxyConfig(base);
    assert.equal(cfg.runId, 'r1');
    assert.equal(cfg.serviceId, 'store-api');
    assert.equal(cfg.mode, 'proxy');
    assert.equal(cfg.ingestUrl, 'http://host.docker.internal:4310');
    assert.deepEqual(cfg.subnets, { ctl: '10.0.0.0/26', sim: '10.0.0.64/26', svc: '10.0.0.128/26' });
    assert.equal(cfg.planUrl, 'http://host.docker.internal:4310/ingest/v1/plans/store-api');
    assert.equal(ingestEndpoint(cfg, '/events'), 'http://host.docker.internal:4310/ingest/v1/events');
    assert.equal(loadProxyConfig({ ...base, AIRSIM_MODE: 'driver' }).mode, 'driver');
  });

  test('missing required variable throws with its name', () => {
    for (const name of ['AIRSIM_RUN_ID', 'AIRSIM_SERVICE_ID', 'AIRSIM_TOKEN', 'AIRSIM_INGEST_URL', 'AIRSIM_SUBNETS']) {
      const env = { ...base };
      delete env[name];
      assert.throws(() => loadProxyConfig(env), new RegExp(name));
    }
    assert.throws(() => loadProxyConfig({ ...base, AIRSIM_SUBNETS: '{bad' }), /AIRSIM_SUBNETS/);
    assert.throws(() => loadProxyConfig({ ...base, AIRSIM_MODE: 'nope' }), /AIRSIM_MODE/);
  });
});

describe('netif', () => {
  // eth0 is deliberately the sim network: names must not be trusted.
  const ifaces = {
    lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    eth0: [
      { address: '10.231.0.70', family: 'IPv4', internal: false },
      { address: 'fe80::1', family: 'IPv6', internal: false },
    ],
    eth1: [{ address: '10.231.0.10', family: 'IPv4', internal: false }],
    eth2: [{ address: '10.231.0.130', family: 4, internal: false }],
  };

  test('maps subnets to addresses regardless of interface names', () => {
    const ips = discoverInterfaces({ ctl: '10.231.0.0/26', sim: '10.231.0.64/26', svc: '10.231.0.128/26' }, ifaces);
    assert.deepEqual(ips, { ctl: '10.231.0.10', sim: '10.231.0.70', svc: '10.231.0.130' });
  });

  test('svc is optional; bare IPs act as /32', () => {
    const ips = discoverInterfaces({ ctl: '10.231.0.10', sim: '10.231.0.70' }, ifaces);
    assert.deepEqual(ips, { ctl: '10.231.0.10', sim: '10.231.0.70', svc: undefined });
  });

  test('throws when a configured subnet has no local address', () => {
    assert.throws(
      () => discoverInterfaces({ ctl: '10.231.0.0/26', sim: '10.231.0.64/26', svc: '10.231.0.192/26' }, ifaces),
      /svc subnet 10\.231\.0\.192\/26/,
    );
    assert.throws(() => discoverInterfaces({ ctl: '10.9.0.0/24', sim: '10.231.0.64/26' }, ifaces), /ctl/);
  });

  test('array form and inSubnet', () => {
    const list = discoverInterfaces(['10.231.0.64/26'], ifaces);
    assert.deepEqual(list, [{ name: 'eth0', address: '10.231.0.70', subnet: '10.231.0.64/26' }]);
    assert.equal(inSubnet('::ffff:10.231.0.70', '10.231.0.64/26'), true);
    assert.equal(inSubnet('10.231.0.128', '10.231.0.64/26'), false);
  });
});

describe('ingest client', () => {
  const cfgFor = (url) => ({ ingestUrl: url, token: 'tok-1', runId: 'r1', serviceId: 's1' });

  test('flushes after the interval as gzip NDJSON with the bearer token', async () => {
    const srv = await fakeEvents();
    const c = createIngestClient(cfgFor(srv.url), { flushIntervalMs: 80 });
    c.enqueue(ev(1));
    c.enqueue(ev(2));
    c.enqueue(ev(3));
    assert.equal(c.queueLength(), 3);
    await sleep(30);
    assert.equal(srv.batches.length, 0, 'not sent before the interval');
    await waitFor(() => srv.batches.length === 1);
    assert.deepEqual(srv.batches[0].map((e) => e.id), ['e1', 'e2', 'e3']);
    const r = srv.requests[0];
    assert.equal(r.method, 'POST');
    assert.equal(r.url, '/ingest/v1/events');
    assert.equal(r.headers.authorization, 'Bearer tok-1');
    assert.equal(r.headers['content-encoding'], 'gzip');
    assert.match(r.headers['content-type'], /ndjson/);
    await waitFor(() => c.queueLength() === 0);
    await c.close();
  });

  test('flushes immediately at the event count threshold and splits batches', async () => {
    const srv = await fakeEvents();
    const c = createIngestClient(cfgFor(srv.url), { flushIntervalMs: 60000, maxBatchEvents: 5 });
    for (let i = 1; i <= 5; i += 1) c.enqueue(ev(i));
    await waitFor(() => srv.batches.length === 1, 1000);
    assert.equal(srv.batches[0].length, 5);
    for (let i = 6; i <= 17; i += 1) c.enqueue(ev(i));
    await c.flush();
    assert.equal(c.queueLength(), 0);
    assert.ok(srv.batches.every((b) => b.length <= 5));
    assert.deepEqual(srv.all().map((e) => e.id), Array.from({ length: 17 }, (_, i) => `e${i + 1}`));
    await c.close();
  });

  test('splits batches by byte size', async () => {
    const srv = await fakeEvents();
    const c = createIngestClient(cfgFor(srv.url), { flushIntervalMs: 60000, maxBatchBytes: 1500 });
    const big = (i) => ev(i, { request: { headers: {}, body: 'x'.repeat(500), bodySize: 500 } });
    for (let i = 1; i <= 6; i += 1) c.enqueue(big(i));
    await c.flush();
    assert.equal(srv.all().length, 6);
    assert.ok(srv.batches.length >= 2, `expected several batches, got ${srv.batches.length}`);
    assert.ok(srv.batches.every((b) => b.length <= 2));
    await c.close();
  });

  test('ring buffer drops bodies first, then the oldest events', async () => {
    let down = true;
    const srv = await fakeEvents({ fail: () => down });
    const c = createIngestClient(cfgFor(srv.url), { flushIntervalMs: 60000, ringSize: 3, minBackoffMs: 20, maxBackoffMs: 40 });
    c.enqueue(ev(1));
    c.enqueue(ev(2));
    c.enqueue(ev(3));
    assert.equal(c.queueLength(), 3);
    assert.equal(c.dropped(), 0);
    c.enqueue(ev(4)); // full: bodies are dropped, then e1
    assert.equal(c.dropped(), 1);
    c.enqueue(ev(5)); // e2
    assert.equal(c.dropped(), 2);
    assert.equal(c.queueLength(), 3);
    assert.ok(c.stats().bodiesDropped >= 3);

    await c.flush(300); // server still down: returns within the timeout, never throws
    assert.ok(srv.requests.length >= 1);
    assert.equal(c.queueLength(), 3);

    down = false;
    await c.flush();
    assert.equal(c.queueLength(), 0);
    const got = srv.all();
    assert.deepEqual(got.map((e) => e.id), ['e3', 'e4', 'e5']);
    for (const e of got) {
      assert.equal(e.bodyDropped, true);
      assert.equal(e.request.body, undefined);
      assert.equal(e.response.body, undefined);
      assert.equal(e.request.bodySize, 5, 'metadata kept');
    }
    assert.equal(c.dropped(), 2);
    await c.close();
  });

  test('retries with backoff until the server recovers', async () => {
    const srv = await fakeEvents({ fail: (n) => n <= 2 });
    const c = createIngestClient(cfgFor(srv.url), { flushIntervalMs: 20, minBackoffMs: 20, maxBackoffMs: 50 });
    c.enqueue(ev(1));
    await waitFor(() => srv.batches.length === 1, 3000);
    assert.equal(srv.requests.length, 3);
    assert.deepEqual(srv.all().map((e) => e.id), ['e1']);
    assert.equal(c.dropped(), 0);
    await c.close();
  });

  test('never throws when the ingest is unreachable', async () => {
    const { server, url } = await startServer(() => {});
    await new Promise((r) => server.close(r));
    const c = createIngestClient(cfgFor(url), { flushIntervalMs: 10, minBackoffMs: 10 });
    assert.doesNotThrow(() => c.enqueue(ev(1)));
    assert.equal(c.enqueue(null), false);
    const t0 = Date.now();
    await c.flush(200);
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(c.queueLength(), 1);
    assert.equal(await c.heartbeat({ epoch: 'x' }), false);
  });
});

describe('metrics', () => {
  const base = (extra = {}) => ({
    kind: 'http',
    direction: 'ingress',
    peer: { from: 'store-web', to: 'store-api' },
    operationKey: 'GET /categories',
    decision: 'bypass',
    request: { bodySize: 10 },
    response: { status: 200, bodySize: 100 },
    timing: { totalMs: 7 },
    ...extra,
  });

  test('cumulative counters by key with latency buckets and violations', () => {
    const m = createMetrics();
    m.record(base());
    m.record(base({ timing: { totalMs: 0.5 } }));
    m.record(base({ response: { status: 503, bodySize: 1 }, timing: { totalMs: 9000 } }));
    m.record(base({ validation: [{ where: 'response', message: 'x' }, { where: 'response', message: 'y' }] }));
    m.record(base({ validation: [{ where: 'request', skipped: true, reason: 'truncated' }] }));
    m.record(base({ system: true }));
    m.record({ ...base(), kind: 'tcp', phase: 'open', tcp: {} });

    const s1 = m.snapshot();
    assert.match(s1.epoch, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.equal(s1.seq, 1);
    const ok = s1.counters.find((c) => c.key.statusClass === '2xx');
    const err = s1.counters.find((c) => c.key.statusClass === '5xx');
    assert.deepEqual(ok.key, {
      direction: 'ingress',
      peer: { from: 'store-web', to: 'store-api' },
      operationKey: 'GET /categories',
      decision: 'bypass',
      statusClass: '2xx',
    });
    assert.equal(ok.count, 4);
    assert.equal(ok.errors, 0);
    assert.equal(ok.bytesIn, 40);
    assert.equal(ok.bytesOut, 400);
    assert.equal(ok.latency.length, 13);
    assert.equal(ok.latency[0], 1); // 0.5 ms -> <= 1
    assert.equal(ok.latency[3], 3); // 7 ms -> <= 10
    assert.deepEqual(ok.violations, { request: 0, response: 1 });
    assert.equal(err.count, 1);
    assert.equal(err.errors, 1);
    assert.equal(err.latency[12], 1); // +Inf
    assert.equal(s1.counters.length, 2, 'system and open-phase events are skipped');

    // Counters are cumulative and snapshots are independent copies.
    ok.count = 999;
    m.record(base());
    const s2 = m.snapshot();
    assert.equal(s2.seq, 2);
    assert.equal(s2.epoch, s1.epoch);
    assert.equal(s2.counters.find((c) => c.key.statusClass === '2xx').count, 5);
  });

  test('tcp bytes, gauges and a new epoch per instance', () => {
    const m = createMetrics();
    m.record({ kind: 'tcp', phase: 'closed', direction: 'egress', peer: { from: 's1', to: 'db' }, decision: 'passthrough', tcp: { bytesIn: 3, bytesOut: 4, durationMs: 15, closeReason: 'end' } });
    m.gauge('wsConnections', 2);
    m.adjust('wsConnections', 1);
    const s = m.snapshot();
    assert.equal(s.counters[0].key.statusClass, 'ok');
    assert.equal(s.counters[0].bytesIn, 3);
    assert.equal(s.counters[0].bytesOut, 4);
    assert.equal(s.counters[0].latency[4], 1);
    assert.deepEqual(s.gauges, { wsConnections: 3 });
    assert.notEqual(createMetrics().epoch, m.epoch);
    assert.deepEqual(createMetrics().snapshot().gauges, { wsConnections: 0 });
  });
});

describe('control channel', () => {
  test('SSE parser handles comments, CRLF, split chunks and multi-line data', () => {
    const got = [];
    const p = createSseParser((m) => got.push(m));
    p.push(': connected\n\nevent: comm');
    p.push('and\r\ndata: {"a":\r');
    p.push('\ndata: 1}\r\n\r\n');
    p.push('data: plain\n\n: keep-alive\n\n');
    p.push('event: command\ndata: incomplete');
    p.end();
    assert.deepEqual(got, [
      { event: 'command', data: '{"a":\n1}', id: undefined },
      { event: 'message', data: 'plain', id: undefined },
    ]);
  });

  test('dispatches commands, acks results and reconnects', async () => {
    const acks = [];
    let connections = 0;
    let firstRes = null;
    const { url } = await startServer(async (req, res) => {
      if (req.url === '/ingest/v1/control/ack') {
        acks.push({ auth: req.headers.authorization, body: JSON.parse((await readBody(req)).toString()) });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
        return;
      }
      if (req.url === '/ingest/v1/control') {
        connections += 1;
        assert.equal(req.headers.authorization, 'Bearer tok-c');
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': connected\n\n');
        if (connections === 1) {
          firstRes = res;
          const cmd = JSON.stringify({ type: 'plan.updated', requestId: 'q1', revision: 7 });
          res.write(`event: command\ndata: ${cmd.slice(0, 10)}`);
          setTimeout(() => {
            res.write(`${cmd.slice(10)}\n\n`);
            res.write(`event: command\ndata: ${JSON.stringify({ type: 'nope', requestId: 'q2' })}\n\n`);
            res.write(`event: command\ndata: ${JSON.stringify({ type: 'boom', requestId: 'q3' })}\n\n`);
          }, 20);
        } else {
          res.write(`event: command\ndata: ${JSON.stringify({ type: 'flush', requestId: 'q4' })}\n\n`);
        }
        return;
      }
      res.writeHead(404).end();
    });

    const seen = [];
    let connects = 0;
    let disconnects = 0;
    const ctl = connectControl(
      { ingestUrl: url, token: 'tok-c' },
      {
        'plan.updated': async (p) => {
          seen.push(p);
          return { revision: p.revision };
        },
        boom: () => {
          throw new Error('kaput');
        },
        flush: () => undefined,
      },
      { minBackoffMs: 20, maxBackoffMs: 50, onConnect: () => (connects += 1), onDisconnect: () => (disconnects += 1) },
    );
    try {
      await waitFor(() => acks.length >= 3);
      assert.equal(ctl.connected(), true);
      assert.deepEqual(seen, [{ type: 'plan.updated', requestId: 'q1', revision: 7 }]);
      const byId = Object.fromEntries(acks.map((a) => [a.body.requestId, a.body]));
      assert.deepEqual(byId.q1, { requestId: 'q1', ok: true, result: { revision: 7 } });
      assert.equal(byId.q2.ok, false);
      assert.match(byId.q2.error, /unknown command: nope/);
      assert.deepEqual(byId.q3, { requestId: 'q3', ok: false, error: 'kaput' });
      assert.equal(acks[0].auth, 'Bearer tok-c');

      // Server closes the stream -> client reconnects with backoff.
      firstRes.end();
      await waitFor(() => acks.some((a) => a.body.requestId === 'q4'));
      assert.equal(connections, 2);
      assert.deepEqual(acks.find((a) => a.body.requestId === 'q4').body, { requestId: 'q4', ok: true, result: null });
      assert.equal(connects, 2);
      assert.equal(disconnects, 1);
    } finally {
      ctl.close();
    }
    await waitFor(() => !ctl.connected());
  });

  test('reports disconnected while the server is unavailable', async () => {
    const { url } = await startServer((req, res) => res.writeHead(503).end());
    const ctl = connectControl({ ingestUrl: url, token: 't' }, {}, { minBackoffMs: 10, maxBackoffMs: 20 });
    await sleep(80);
    assert.equal(ctl.connected(), false);
    ctl.close();
  });
});

describe('plan client', () => {
  test('ETag caching, onUpdate and 404 errors', async () => {
    let revision = 1;
    let exists = false;
    const seenInm = [];
    const { url } = await startServer((req, res) => {
      seenInm.push(req.headers['if-none-match'] ?? null);
      assert.equal(req.url, '/ingest/v1/plans/s1');
      if (!exists) return res.writeHead(404, { 'content-type': 'application/json' }).end('{"error":"no plan"}');
      const etag = `"${revision}"`;
      if (req.headers['if-none-match'] === etag) return res.writeHead(304, { etag }).end();
      res.writeHead(200, { 'content-type': 'application/json', etag }).end(JSON.stringify({ revision }));
    });
    const pc = createPlanClient({ ingestUrl: url, token: 't', serviceId: 's1' });
    const updates = [];
    pc.onUpdate((p) => updates.push(p.revision));
    await assert.rejects(pc.get(), (err) => err.status === 404);
    exists = true;
    assert.deepEqual(await pc.get(), { revision: 1 });
    assert.deepEqual(await pc.get(), { revision: 1 });
    assert.deepEqual(updates, [1]);
    revision = 2;
    const poller = pc.poll(20);
    await waitFor(() => updates.length === 2);
    poller.stop();
    assert.equal(pc.current().revision, 2);
    assert.deepEqual(seenInm.slice(0, 3), [null, null, '"1"']);
    pc.close();
  });

  test('liveRef delegates to the current value', () => {
    let cur = { n: 1, get() { return this.n; } };
    const ref = liveRef(() => cur);
    assert.equal(ref.n, 1);
    assert.equal(ref.get(), 1);
    cur = { n: 2, get() { return this.n; } };
    assert.equal(ref().n, 2);
    assert.equal(ref.get(), 2);
  });
});

test('listenerKinds starts egress for protocol and http hops, relay only for tcp', () => {
  assert.deepEqual(listenerKinds({ ingress: [{ mode: 'protocol' }], egress: [{ mode: 'protocol' }] }), { ingress: true, egress: true, tcp: false });
  assert.deepEqual(listenerKinds({ ingress: [{ mode: 'http' }], egress: [{ mode: 'http' }] }), { ingress: true, egress: true, tcp: false });
  assert.deepEqual(listenerKinds({ ingress: [{ mode: 'tcp' }], egress: [{ mode: 'tcp' }] }), { ingress: false, egress: false, tcp: true });
  assert.deepEqual(listenerKinds({ ingress: [], egress: [] }), { ingress: false, egress: false, tcp: false });
});
