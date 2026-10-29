import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { startIngress, rewriteLocation } from '../src/ingress.js';
import { startEgress, chooseDestination } from '../src/egress.js';
import { createCapture } from '../src/capture.js';
import { createValidator } from '../src/validate.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const S = fixture('online-store-api@1.0.0');
const T = fixture('online-store-api@2.0.0');
const endpoint = (snap, method, path) => snap.spec.endpoints.find((e) => e.method === method && e.path === path) || null;

function op(method, path, decision, classification) {
  const pattern = `^${path.replace(/\{[^}]+\}/g, '([^/]+)')}$`;
  const target = endpoint(T, method, path);
  const supported = endpoint(S, method, path);
  return {
    key: `${method} ${path}`,
    classification,
    decision,
    decidedBy: 'classification',
    match: { method, pattern, literalSegments: path.split('/').filter((s) => s && !s.startsWith('{')).length },
    target,
    supported,
    stubs: [],
    validateAgainst: decision === 'bypass' && supported ? 'supported' : 'target',
  };
}

// ── fake upstreams ──────────────────────────────────────────────────────────

function startServer(handler, onUpgrade) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    if (onUpgrade) server.on('upgrade', onUpgrade);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const seen = []; // requests received by the module upstream
let upstream;
let upstreamB;
let upstreamC;
let deadPort;
const seenB = [];
const seenC = [];

function moduleHandler(req, res) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() });
    if (req.url.startsWith('/v1/products/slow')) {
      const t = setTimeout(() => res.end('{}'), 1500);
      res.on('close', () => clearTimeout(t));
      return;
    }
    if (req.method === 'POST' && req.url === '/v1/orders') {
      res.writeHead(201, { 'content-type': 'application/json', location: '/v1/orders/o1' });
      res.end(JSON.stringify({ id: 'o1' }));
      return;
    }
    if (req.url.startsWith('/v1/categories')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify([{ id: 'c1', name: 'Books' }]));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain', 'x-upstream': 'module' });
    res.end(`echo ${req.method} ${req.url}`);
  });
}

const upgraded = new Set();
function moduleUpgrade(req, socket) {
  upgraded.add(socket);
  socket.on('close', () => upgraded.delete(socket));
  socket.on('end', () => socket.end());
  seen.push({ method: req.method, url: req.url, headers: req.headers, upgrade: true });
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
  socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
}

const peerHandler = (name, log) => (req, res) => {
  log.push({ method: req.method, url: req.url, headers: req.headers });
  res.writeHead(200, { 'content-type': 'application/json', 'x-air-decision': 'bypass' });
  res.end(JSON.stringify({ from: name }));
};

// ── plan and deps ───────────────────────────────────────────────────────────

let plan;
let ingress;
let egress;
const ports = {};
const ingest = { events: [], enqueue(e) { this.events.push(e); return true; } };
const metrics = { recorded: [], gauges: {}, record(e) { this.recorded.push(e); return true; }, adjust(n, d) { this.gauges[n] = (this.gauges[n] || 0) + d; } };

const vT = createValidator(T.spec.models);
const vS = createValidator(S.spec.models);
const validator = {
  forProtocol: (_id, against) => (against === 'supported' ? vS : vT),
  validateRequest: (operation, request) => vT.validateRequest(operation, request),
  validateResponse: (operation, status, ct, body, opts = {}) =>
    (opts.against === 'target' ? vT : vS).validateResponse(operation, status, ct, body, opts),
};

before(async () => {
  upstream = await startServer(moduleHandler, moduleUpgrade);
  upstreamB = await startServer(peerHandler('b', seenB));
  upstreamC = await startServer(peerHandler('c', seenC));
  const tmp = await startServer(() => {});
  deadPort = tmp.address().port;
  await new Promise((r) => tmp.close(r));

  const up = upstream.address().port;
  plan = {
    runId: 'run1',
    serviceId: 'store-api',
    revision: 7,
    ingress: [
      { port: 0, mode: 'protocol', targetPort: up },
      { port: 0, mode: 'protocol', targetPort: deadPort },
      { port: 0, mode: 'http', targetPort: up },
    ],
    egress: [
      {
        port: 0,
        mode: 'http',
        destinations: [
          { serviceId: 'b', simIp: '127.0.0.1', port: upstreamB.address().port },
          { serviceId: 'c', simIp: '127.0.0.1', port: upstreamC.address().port },
        ],
      },
    ],
    peers: { '127.0.0.1': 'store-web' },
    system: { healthPaths: ['/health'] },
    protocols: [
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
          op('GET', '/products/{productId}', 'bypass', 'unchanged'),
          op('POST', '/orders', 'bypass', 'unchanged'),
          op('DELETE', '/products/{productId}', 'reject', 'removed'),
          op('POST', '/orders/{orderId}/payments', 'simulate', 'added'),
        ],
      },
    ],
    policies: {
      unknownPolicy: 'bypass',
      legacyPathPolicy: 'bypass',
      validateRequests: 'log',
      decisionHeader: true,
      upstreamTimeout: 400,
      rejectResponse: { rest: { status: 410 }, jsonrpc: { code: -32601 }, wsHandshake: { status: 404 } },
    },
    capture: { maxBodyBytes: 65536, redact: ['$.password'] },
  };
  const ingressCapture = createCapture(plan, { serviceId: 'store-api', runId: 'run1' });
  ingress = await startIngress({
    cfg: { serviceId: 'store-api', runId: 'run1' },
    ips: { sim: '127.0.0.1', ctl: '127.0.0.1', svc: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null, // falls back to createMatcher(plan)
    validator: () => validator,
    capture: () => ingressCapture,
    ingest,
    metrics,
  });
  [ports.main, ports.dead, ports.http] = ingress.listeners.map((l) => l.port);

  const egressCapture = createCapture(plan, { serviceId: 'store-web', runId: 'run1' });
  egress = await startEgress({
    cfg: { serviceId: 'store-web', runId: 'run1' },
    ips: { sim: '127.0.0.1', ctl: '127.0.0.1', svc: '127.0.0.1' },
    plan: () => plan,
    capture: () => egressCapture,
    ingest,
    metrics,
  });
  ports.egress = egress.listeners[0].port;
});

after(async () => {
  await ingress?.close();
  await egress?.close();
  for (const s of upgraded) s.destroy();
  for (const s of [upstream, upstreamB, upstreamC]) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

// ── helpers ─────────────────────────────────────────────────────────────────

function request(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function eventFor(traceId, direction = 'ingress', timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const e = ingest.events.find((x) => x.traceId === traceId && x.direction === direction);
    if (e) return e;
    if (Date.now() > end) throw new Error(`no ${direction} event for trace ${traceId}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ── tests ───────────────────────────────────────────────────────────────────

test('helpers: Location rewrite and destination choice', () => {
  assert.equal(rewriteLocation('/v1/orders/o1', '/v1', '/v2'), '/v2/orders/o1');
  assert.equal(rewriteLocation('http://h:1/v1/orders?x=1', '/v1', '/v2'), 'http://h:1/v2/orders?x=1');
  assert.equal(rewriteLocation('/other', '/v1', '/v2'), '/other');
  const entry = { destinations: [{ serviceId: 'b' }, { serviceId: 'c' }] };
  assert.equal(chooseDestination(entry, 'c:8080').serviceId, 'c');
  assert.equal(chooseDestination(entry, 'zzz'), null);
  assert.equal(chooseDestination({ destinations: [{ serviceId: 'b' }] }, 'zzz').serviceId, 'b');
});

test('bypass rewrites /v2/categories to /v1/categories', async () => {
  const before = seen.length;
  const r = await request(ports.main, { path: '/v2/categories?x=1', headers: { 'x-air-decision': 'forged' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'bypass');
  assert.ok(r.headers['x-air-trace-id']);
  const got = seen.slice(before).find((s) => s.url.startsWith('/v1/categories'));
  assert.ok(got, 'upstream received the rewritten path');
  assert.equal(got.url, '/v1/categories?x=1');
  assert.equal(got.headers['x-air-trace-id'], r.headers['x-air-trace-id']);
  assert.equal(got.headers['x-air-decision'], undefined);
  const e = await eventFor(r.headers['x-air-trace-id']);
  assert.equal(e.decision, 'bypass');
  assert.equal(e.operationKey, 'GET /categories');
  assert.deepEqual(e.peer, { from: 'store-web', to: 'store-api' });
  assert.equal(e.rewrite.to, '/v1/categories?x=1');
  assert.equal(e.response.status, 200);
  assert.ok(metrics.recorded.includes(e));
});

test('bypass rewrites Location headers back from S to T', async () => {
  const r = await request(ports.main, {
    method: 'POST',
    path: '/v2/orders',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ items: [] }),
  });
  assert.equal(r.status, 201);
  assert.equal(r.headers.location, '/v2/orders/o1');
  const e = await eventFor(r.headers['x-air-trace-id']);
  assert.ok(Array.isArray(e.validation), 'request validated against T');
  assert.ok(e.validation.some((v) => v.where === 'request' && v.against === 'target'));
});

test('simulate returns 201 for POST /v2/orders/{id}/payments without calling upstream; events are masked', async () => {
  const before = seen.length;
  const r = await request(ports.main, {
    method: 'POST',
    path: '/v2/orders/o1/payments',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer secret-token-1234',
      'idempotency-key': '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7',
    },
    body: JSON.stringify({ password: 'hunter2', method: 'card', token: 'tok_1' }),
  });
  assert.equal(r.status, 201, r.body);
  assert.equal(r.headers['x-air-decision'], 'simulate');
  assert.equal(r.headers['content-type'], 'application/json');
  assert.ok(JSON.parse(r.body));
  assert.equal(seen.length, before, 'upstream not called');
  const e = await eventFor(r.headers['x-air-trace-id']);
  assert.equal(e.decision, 'simulate');
  assert.equal(e.classification, 'added');
  assert.equal(e.request.headers.authorization, 'Bearer ****1234');
  assert.equal(JSON.parse(e.request.body).password, '****');
  assert.equal(JSON.parse(e.request.body).method, 'card');
  assert.equal(e.response.status, 201);
  assert.equal(e.planRevision, 7);
  assert.ok(ingest.events.includes(e));
});

test('simulate answers 400 when the request fails T validation, without calling upstream', async () => {
  const before = seen.length;
  const r = await request(ports.main, {
    method: 'POST',
    path: '/v2/orders/o1/payments',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'card' }),
  });
  assert.equal(r.status, 400, r.body);
  assert.equal(r.headers['x-air-decision'], 'simulate');
  const body = JSON.parse(r.body);
  assert.equal(body.code, 'request-invalid');
  const paths = body.violations.map((v) => v.path).join(' ');
  assert.match(paths, /Idempotency-Key/);
  assert.match(paths, /token/);
  assert.equal(seen.length, before, 'upstream not called');
  const e = await eventFor(r.headers['x-air-trace-id']);
  assert.equal(e.decision, 'simulate');
  assert.equal(e.response.status, 400);
  assert.ok(e.validation.some((v) => v.where === 'request' && !v.skipped));
});

test('OPTIONS without a bypass operation is synthesized as 204 + Allow', async () => {
  const r = await request(ports.main, { method: 'OPTIONS', path: '/v2/orders/o1/payments' });
  assert.equal(r.status, 204);
  assert.match(r.headers.allow, /POST/);
});

test('DELETE on a removed operation is rejected with 410', async () => {
  const before = seen.length;
  const r = await request(ports.main, { method: 'DELETE', path: '/v2/products/p1' });
  assert.equal(r.status, 410);
  assert.equal(r.headers['x-air-decision'], 'reject');
  assert.equal(seen.length, before);
  const e = await eventFor(r.headers['x-air-trace-id']);
  assert.equal(e.decision, 'reject');
  assert.equal(e.classification, 'removed');
});

test('PATCH /v2/categories is 405 with Allow', async () => {
  const r = await request(ports.main, { method: 'PATCH', path: '/v2/categories', body: '{}' });
  assert.equal(r.status, 405);
  assert.match(r.headers.allow, /GET/);
  assert.equal(r.headers['x-air-decision'], 'reject');
  const e = await eventFor(r.headers['x-air-trace-id']);
  assert.equal(e.decisionReason, 'method-not-allowed');
});

test('unknown operation with unknownPolicy bypass is forwarded unchanged', async () => {
  const before = seen.length;
  const r = await request(ports.main, { path: '/somewhere/else' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'bypass');
  assert.equal(seen.slice(before)[0].url, '/somewhere/else');
});

test('upstream down -> 502 upstream-refused', async () => {
  const r = await request(ports.dead, { path: '/v2/categories' });
  assert.equal(r.status, 502);
  assert.equal(JSON.parse(r.body).error, 'upstream-refused');
  assert.ok(r.headers['x-air-trace-id']);
  const e = await eventFor(r.headers['x-air-trace-id']);
  assert.equal(e.error.code, 'upstream-refused');
  assert.equal(e.response.status, 502);
});

test('upstream timeout -> 504 upstream-timeout', async () => {
  const t0 = Date.now();
  const r = await request(ports.main, { path: '/v2/products/slow' });
  assert.equal(r.status, 504);
  assert.equal(JSON.parse(r.body).error, 'upstream-timeout');
  assert.ok(Date.now() - t0 < 1400, 'answered before the upstream');
  const e = await eventFor(r.headers['x-air-trace-id']);
  assert.equal(e.error.code, 'upstream-timeout');
});

test('http mode passes everything through', async () => {
  const before = seen.length;
  const r = await request(ports.http, { path: '/v2/categories' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'passthrough');
  assert.equal(seen.slice(before)[0].url, '/v2/categories');
  const e = await eventFor(r.headers['x-air-trace-id']);
  assert.equal(e.decision, 'passthrough');
});

test('http mode pipes WebSocket upgrades raw', async () => {
  const sock = net.connect(ports.http, '127.0.0.1');
  await new Promise((r) => sock.once('connect', r));
  sock.write('GET /ws HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n');
  let buf = '';
  await new Promise((resolve) => {
    sock.on('data', (d) => {
      buf += d.toString();
      if (buf.includes('\r\n\r\n') && !buf.includes('echo:')) sock.write('ping');
      if (buf.includes('echo:ping')) resolve();
    });
  });
  assert.match(buf, /^HTTP\/1\.1 101/);
  assert.match(buf, /x-air-decision: passthrough/i);
  const trace = /x-air-trace-id: (\S+)/i.exec(buf)[1];
  sock.end();
  const e = await eventFor(trace);
  assert.equal(e.decision, 'passthrough');
  assert.equal(e.response.status, 101);
  assert.ok(e.ws && e.ws.raw);
});

test('egress routes by Host when a port has two destinations', async () => {
  const rb = await request(ports.egress, { path: '/v2/categories', headers: { host: 'b:8080', 'x-air-trace-id': 'trace-egress-1' } });
  assert.equal(rb.status, 200);
  assert.deepEqual(JSON.parse(rb.body), { from: 'b' });
  assert.equal(rb.headers['x-air-decision'], 'bypass', "peer's decision header is kept");
  assert.equal(rb.headers['x-air-trace-id'], 'trace-egress-1');
  const gotB = seenB.at(-1);
  assert.equal(gotB.headers.host, 'b:8080');
  assert.equal(gotB.headers['x-air-trace-id'], 'trace-egress-1');
  assert.ok(gotB.headers['x-air-span-id']);

  const rc = await request(ports.egress, { path: '/x', headers: { host: 'c' } });
  assert.deepEqual(JSON.parse(rc.body), { from: 'c' });
  assert.equal(seenC.at(-1).headers.host, 'c');

  const e = await eventFor('trace-egress-1', 'egress');
  assert.equal(e.decision, 'passthrough');
  assert.deepEqual(e.peer, { from: 'store-web', to: 'b' });
  assert.equal(e.spanId, gotB.headers['x-air-span-id']);

  const ru = await request(ports.egress, { path: '/x', headers: { host: 'nobody:8080' } });
  assert.equal(ru.status, 502);
  assert.equal(JSON.parse(ru.body).error, 'unknown-destination');
  const eu = await eventFor(ru.headers['x-air-trace-id'], 'egress');
  assert.equal(eu.error.code, 'unknown-destination');
});
