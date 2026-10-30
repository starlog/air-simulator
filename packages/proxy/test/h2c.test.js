// §X6 h2c: HTTP/1.1 and HTTP/2 prior knowledge on the same ingress port, same decisions, http.version '2',
// h2c upstream when the listener http2 is true, WebSocket upgrade over HTTP/1.1 through the sniffer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { WebSocket, WebSocketServer } from 'ws';
import { startIngress, h2RequestHeaders, upstreamRequestHeaders, H2_PREFACE } from '../src/ingress.js';
import { createCapture, httpField } from '../src/capture.js';
import { createValidator } from '../src/validate.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const S = fixture('online-store-api@1.0.0');
const T = fixture('online-store-api@2.0.0');
const endpoint = (snap, method, path) => snap.spec.endpoints.find((e) => e.method === method && e.path === path) || null;
const sha = (b) => createHash('sha256').update(b).digest('hex');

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

// ── fake Targets ────────────────────────────────────────────────────────────

const seenH1 = []; // requests received by the HTTP/1.1 Target
const seenH2 = []; // requests received by the h2c-only Target

function targetHandler(log) {
  return (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      log.push({ method: req.method, url: req.url, httpVersion: req.httpVersion, headers: { ...req.headers }, bodyLen: body.length, bodySha: sha(body) });
      if (req.url.startsWith('/v1/categories')) {
        res.writeHead(200, { 'content-type': 'application/json', 'x-target': req.httpVersion });
        res.end(JSON.stringify([{ id: 'c1', name: 'Books' }]));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'x-target': req.httpVersion });
      res.end(JSON.stringify({ method: req.method, url: req.url, httpVersion: req.httpVersion, bodyLen: body.length, bodySha: sha(body) }));
    });
  };
}

let h1Target;
let h2Target;
let wss;
const h2TargetSessions = new Set();
let deadPort;
let plan;
let ingress;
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
  h1Target = http.createServer(targetHandler(seenH1));
  wss = new WebSocketServer({ noServer: true });
  wss.on('connection', (ws) => ws.on('message', (data, isBinary) => ws.send(isBinary ? data : `echo:${data}`)));
  h1Target.on('upgrade', (req, socket, head) => wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req)));
  await new Promise((r) => h1Target.listen(0, '127.0.0.1', r));

  // h2c only: an HTTP/1.1 request to this server fails, so a 200 proves the proxy spoke HTTP/2.
  h2Target = http2.createServer({}, targetHandler(seenH2));
  h2Target.on('session', (s) => {
    h2TargetSessions.add(s);
    s.on('close', () => h2TargetSessions.delete(s));
  });
  await new Promise((r) => h2Target.listen(0, '127.0.0.1', r));

  const tmp = net.createServer();
  await new Promise((r) => tmp.listen(0, '127.0.0.1', r));
  deadPort = tmp.address().port;
  await new Promise((r) => tmp.close(r));

  plan = {
    runId: 'run1',
    serviceId: 'store-api',
    revision: 3,
    ingress: [
      { port: 0, mode: 'protocol', targetPort: h1Target.address().port, http2: false, tls: null },
      { port: 0, mode: 'protocol', targetPort: h2Target.address().port, http2: true, tls: null },
      { port: 0, mode: 'http', targetPort: h2Target.address().port, http2: true, tls: null },
      { port: 0, mode: 'protocol', targetPort: deadPort, http2: true, tls: null },
    ],
    egress: [],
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
      upstreamTimeout: 2000,
      rejectResponse: { rest: { status: 410 }, jsonrpc: { code: -32601 }, wsHandshake: { status: 404 } },
    },
    capture: { maxBodyBytes: 65536, redact: ['$.password'], loadSampleRate: 1 },
  };
  const capture = createCapture(plan, { serviceId: 'store-api', runId: 'run1' });
  ingress = await startIngress({
    cfg: { serviceId: 'store-api', runId: 'run1' },
    ips: { sim: '127.0.0.1', ctl: '127.0.0.1', svc: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => validator,
    capture: () => capture,
    ingest,
    metrics,
  });
  [ports.h1Up, ports.h2Up, ports.h2UpHttpMode, ports.dead] = ingress.listeners.map((l) => l.port);
});

after(async () => {
  await ingress?.close();
  for (const c of wss?.clients || []) c.terminate();
  for (const s of h2TargetSessions) s.destroy();
  h1Target.closeAllConnections();
  await new Promise((r) => h1Target.close(r));
  await new Promise((r) => h2Target.close(r));
});

// ── helpers ─────────────────────────────────────────────────────────────────

function h1(port, { method = 'GET', path = '/', headers = {}, body } = {}) {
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

function h2Session(port) {
  const session = http2.connect(`http://127.0.0.1:${port}`);
  session.on('error', () => {});
  return session;
}

function h2(session, { method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':method': method, ':path': path, ...headers }, { endStream: body === undefined });
    let head = null;
    const chunks = [];
    stream.on('response', (h) => {
      head = h;
    });
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => {
      const out = {};
      for (const [k, v] of Object.entries(head || {})) if (!k.startsWith(':')) out[k] = v;
      resolve({ status: head?.[':status'], headers: out, body: Buffer.concat(chunks).toString() });
    });
    stream.on('error', reject);
    if (body !== undefined) stream.end(body);
  });
}

async function eventFor(traceId, timeoutMs = 4000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const e = ingest.events.find((x) => x.traceId === traceId && x.direction === 'ingress');
    if (e) return e;
    if (Date.now() > end) throw new Error(`no ingress event for trace ${traceId}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const closeSession = (s) => new Promise((r) => s.close(r));

// ── tests ───────────────────────────────────────────────────────────────────

test('helpers: h2c request headers drop hop-by-hop / pseudo headers; event http field', () => {
  const up = upstreamRequestHeaders(
    { ':method': 'GET', ':path': '/x', ':authority': 'store-api:8080', ':scheme': 'http', accept: 'a', connection: 'keep-alive, x-hop', 'x-hop': '1' },
    { 'x-air-trace-id': 't1' },
  );
  assert.deepEqual(up, { accept: 'a', host: 'store-api:8080', 'x-air-trace-id': 't1' });
  const h = h2RequestHeaders(
    { host: 'store-api:8080', connection: 'keep-alive', 'keep-alive': 'timeout=5', 'transfer-encoding': 'chunked', te: 'gzip', upgrade: 'x', 'http2-settings': 'x', 'proxy-connection': 'x', accept: 'a' },
    { method: 'POST', path: '/v1/orders', fallbackAuthority: '10.0.0.3:80' },
  );
  assert.deepEqual(h, { accept: 'a', ':method': 'POST', ':path': '/v1/orders', ':scheme': 'http', ':authority': 'store-api:8080' });
  assert.equal(h2RequestHeaders({}, { method: 'GET', path: '/', fallbackAuthority: '10.0.0.3:80' })[':authority'], '10.0.0.3:80');
  assert.equal(H2_PREFACE.length, 24);
  assert.deepEqual(httpField('2.0'), { version: '2' });
  assert.equal(httpField('1.1'), null);
  assert.equal(httpField(undefined), null);
});

test('prior-knowledge h2c and HTTP/1.1 clients on the same port get the same decisions', async () => {
  const cases = [
    { method: 'GET', path: '/v2/categories?x=1', decision: 'bypass', status: 200, operationKey: 'GET /categories' },
    { method: 'DELETE', path: '/v2/products/p1', decision: 'reject', status: 410, operationKey: 'DELETE /products/{productId}' },
    { method: 'POST', path: '/v2/orders/o1/payments', decision: 'simulate', operationKey: 'POST /orders/{orderId}/payments', body: '{"amount":5}', headers: { 'content-type': 'application/json' } },
    { method: 'GET', path: '/v2/unknown-thing', decision: 'bypass', status: 200, operationKey: null },
  ];
  const session = h2Session(ports.h1Up);
  try {
    for (const c of cases) {
      const r1 = await h1(ports.h1Up, { method: c.method, path: c.path, headers: c.headers, body: c.body });
      const r2 = await h2(session, { method: c.method, path: c.path, headers: c.headers, body: c.body });
      assert.equal(r1.status, r2.status, `${c.method} ${c.path}: same status`);
      if (c.status) assert.equal(r2.status, c.status, `${c.method} ${c.path}`);
      assert.equal(r1.headers['x-air-decision'], c.decision);
      assert.equal(r2.headers['x-air-decision'], c.decision, `${c.method} ${c.path}: h2 decision header`);
      assert.ok(r2.headers['x-air-trace-id']);
      const e1 = await eventFor(r1.headers['x-air-trace-id']);
      const e2 = await eventFor(r2.headers['x-air-trace-id']);
      for (const k of ['decision', 'decidedBy', 'classification', 'operationKey', 'protocolId', 'kind']) {
        assert.deepEqual(e2[k], e1[k], `${c.method} ${c.path}: ${k}`);
      }
      assert.equal(e1.decision, c.decision);
      assert.equal(e1.operationKey, c.operationKey);
      assert.equal(e1.response.status, e2.response.status);
      assert.equal(e2.request.method, c.method);
      assert.equal(e2.request.path, c.path.split('?')[0]);
      assert.deepEqual(e2.peer, e1.peer);
      // §V: http.version '2' only on HTTP/2 requests; absent for 1.1 (M3 shape).
      assert.deepEqual(e2.http, { version: '2' });
      assert.equal('http' in e1, false);
      // §K2 C: no pseudo-headers recorded; :authority shown as host.
      assert.equal(Object.keys(e2.request.headers).some((k) => k.startsWith(':')), false);
      assert.equal(e2.request.headers.host, `127.0.0.1:${ports.h1Up}`);
    }
    // The HTTP/1.1 Target received the h2 request as plain HTTP/1.1 with a host header and no pseudo-headers.
    const last = seenH1.filter((s) => s.url === '/v2/unknown-thing').at(-1);
    assert.equal(last.httpVersion, '1.1');
    assert.equal(last.headers.host, `127.0.0.1:${ports.h1Up}`);
    assert.equal(Object.keys(last.headers).some((k) => k.startsWith(':')), false);
  } finally {
    await closeSession(session);
  }
});

test('10 concurrent streams on one h2c session produce 10 events', async () => {
  const session = h2Session(ports.h1Up);
  const before = seenH1.length;
  try {
    const bodies = Array.from({ length: 10 }, (_, i) => Buffer.alloc(1024 + i * 4096, String.fromCharCode(97 + i)));
    const results = await Promise.all(
      bodies.map((body, i) =>
        h2(session, { method: 'POST', path: `/v2/stream-${i}`, headers: { 'content-type': 'application/octet-stream' }, body }),
      ),
    );
    const traces = new Set();
    for (const [i, r] of results.entries()) {
      assert.equal(r.status, 200);
      assert.equal(r.headers['x-air-decision'], 'bypass');
      const echoed = JSON.parse(r.body);
      assert.equal(echoed.url, `/v2/stream-${i}`);
      assert.equal(echoed.bodySha, sha(bodies[i]));
      traces.add(r.headers['x-air-trace-id']);
    }
    assert.equal(traces.size, 10);
    const events = await Promise.all([...traces].map((t) => eventFor(t)));
    assert.equal(events.length, 10);
    for (const e of events) {
      assert.deepEqual(e.http, { version: '2' });
      assert.equal(e.kind, 'http');
      assert.equal(e.response.status, 200);
      assert.match(e.request.path, /^\/v2\/stream-\d$/);
    }
    assert.equal(new Set(events.map((e) => e._id)).size, 10);
    assert.equal(seenH1.length - before, 10);
  } finally {
    await closeSession(session);
  }
});

test('h2c upstream: an http2 listener forwards HTTP/1.1 and HTTP/2 clients to the Target over h2c', async () => {
  const before = seenH2.length;
  // HTTP/1.1 client → h2c Target (path rewritten /v2 → /v1 by the bypass decision).
  const r1 = await h1(ports.h2Up, { path: '/v2/categories?x=1', headers: { 'x-air-decision': 'forged', 'keep-alive': 'timeout=5', connection: 'keep-alive' } });
  assert.equal(r1.status, 200);
  assert.equal(r1.headers['x-air-decision'], 'bypass');
  assert.equal(r1.headers['x-target'], '2.0');
  assert.deepEqual(JSON.parse(r1.body), [{ id: 'c1', name: 'Books' }]);
  const got1 = seenH2.slice(before).find((s) => s.url === '/v1/categories?x=1');
  assert.ok(got1, 'the h2c Target received the rewritten path');
  assert.equal(got1.httpVersion, '2.0');
  assert.equal(got1.headers[':authority'], `127.0.0.1:${ports.h2Up}`);
  assert.equal(got1.headers['x-air-trace-id'], r1.headers['x-air-trace-id']);
  assert.equal(got1.headers['x-air-decision'], undefined);
  const e1 = await eventFor(r1.headers['x-air-trace-id']);
  assert.equal(e1.decision, 'bypass');
  assert.equal('http' in e1, false);
  assert.equal(e1.response.status, 200);
  assert.equal(Object.keys(e1.response.headers).some((k) => k.startsWith(':')), false);

  // HTTP/1.1 client with a 256 KiB body → h2c Target: bodies stream through intact.
  const big = Buffer.alloc(256 * 1024, 'z');
  const r2 = await h1(ports.h2Up, { method: 'POST', path: '/v2/orders', headers: { 'content-type': 'application/octet-stream' }, body: big });
  assert.equal(r2.status, 200);
  assert.equal(JSON.parse(r2.body).bodySha, sha(big));
  assert.equal(JSON.parse(r2.body).httpVersion, '2.0');

  // h2c client → h2c Target, several streams on one session.
  const session = h2Session(ports.h2Up);
  try {
    const rs = await Promise.all([1, 2, 3].map((i) => h2(session, { path: `/v2/h2-${i}` })));
    for (const [i, r] of rs.entries()) {
      assert.equal(r.status, 200);
      assert.equal(JSON.parse(r.body).url, `/v2/h2-${i + 1}`);
      assert.equal(r.headers['x-target'], '2.0');
      const e = await eventFor(r.headers['x-air-trace-id']);
      assert.deepEqual(e.http, { version: '2' });
      assert.equal(e.decision, 'bypass');
    }
  } finally {
    await closeSession(session);
  }

  // 'http' mode listener with http2: passthrough over h2c.
  const r3 = await h1(ports.h2UpHttpMode, { path: '/anything' });
  assert.equal(r3.status, 200);
  assert.equal(JSON.parse(r3.body).httpVersion, '2.0');
  const e3 = await eventFor(r3.headers['x-air-trace-id']);
  assert.equal(e3.decision, 'passthrough');
});

test('h2c upstream refused: 502 upstream-refused for both client protocols', async () => {
  const r1 = await h1(ports.dead, { path: '/v2/categories' });
  assert.equal(r1.status, 502);
  assert.equal(JSON.parse(r1.body).error, 'upstream-refused');
  const e1 = await eventFor(r1.headers['x-air-trace-id']);
  assert.equal(e1.error.code, 'upstream-refused');
  const session = h2Session(ports.dead);
  try {
    const r2 = await h2(session, { path: '/v2/categories' });
    assert.equal(r2.status, 502);
    const e2 = await eventFor(r2.headers['x-air-trace-id']);
    assert.equal(e2.error.code, 'upstream-refused');
    assert.deepEqual(e2.http, { version: '2' });
  } finally {
    await closeSession(session);
  }
});

test('sniffing: byte-wise HTTP/1.1, a split h2 preface, and garbage on the same port', async () => {
  // "POST" starts like "PRI": the sniffer waits, then hands the socket to HTTP/1.1.
  const sock = net.connect(ports.h1Up, '127.0.0.1');
  await new Promise((r) => sock.once('connect', r));
  sock.setNoDelay(true);
  const raw = 'POST /v2/orders HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}';
  let answer = '';
  sock.on('data', (d) => {
    answer += d.toString();
  });
  const closed = new Promise((r) => sock.once('close', r));
  for (const ch of raw.slice(0, 4)) {
    sock.write(ch);
    await new Promise((r) => setTimeout(r, 15));
  }
  sock.write(raw.slice(4));
  await closed;
  assert.match(answer, /^HTTP\/1\.1 200/);
  assert.match(answer, /x-air-decision: bypass/i);

  // h2 preface split across three TCP writes.
  const before = ingest.events.length;
  const session = http2.connect(`http://127.0.0.1:${ports.h1Up}`, {
    createConnection: () => {
      const s = net.connect(ports.h1Up, '127.0.0.1');
      s.setNoDelay(true);
      const write = s.write.bind(s);
      let pending = Buffer.alloc(0);
      let sent = 0;
      s.write = (chunk, enc, cb) => {
        if (sent >= H2_PREFACE.length) return write(chunk, enc, cb);
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc);
        pending = Buffer.concat([pending, b]);
        sent += b.length;
        if (typeof enc === 'function') enc();
        else if (typeof cb === 'function') cb();
        if (pending.length >= H2_PREFACE.length) {
          const all = pending;
          pending = Buffer.alloc(0);
          write(all.subarray(0, 5));
          setTimeout(() => write(all.subarray(5, 14)), 30);
          setTimeout(() => write(all.subarray(14)), 60);
        }
        return true;
      };
      return s;
    },
  });
  session.on('error', () => {});
  try {
    const r = await h2(session, { path: '/v2/categories' });
    assert.equal(r.status, 200);
    const e = await eventFor(r.headers['x-air-trace-id']);
    assert.deepEqual(e.http, { version: '2' });
  } finally {
    await closeSession(session);
  }
  assert.ok(ingest.events.length > before);

  // TLS-looking garbage → 400 from node:http; the listener keeps working.
  const g = net.connect(ports.h1Up, '127.0.0.1');
  await new Promise((r) => g.once('connect', r));
  let gAnswer = '';
  g.on('data', (d) => {
    gAnswer += d.toString('latin1');
  });
  g.on('error', () => {});
  const gClosed = new Promise((r) => g.once('close', r));
  g.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x01, 0x00, 0x00, 0x01, 0x00, 0x0d, 0x0a, 0x0d, 0x0a]));
  await gClosed;
  assert.match(gAnswer, /^HTTP\/1\.1 400/);
  const ok = await h1(ports.h1Up, { path: '/v2/categories' });
  assert.equal(ok.status, 200);
});

test('WebSocket upgrade over HTTP/1.1 still works on a sniffed port', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${ports.h1Up}/ws`);
  let trace = null;
  ws.on('upgrade', (res) => {
    trace = res.headers['x-air-trace-id'];
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const reply = await new Promise((resolve) => {
    ws.once('message', (d) => resolve(String(d)));
    ws.send('ping');
  });
  assert.equal(reply, 'echo:ping');
  const closed = new Promise((r) => ws.once('close', r));
  ws.close();
  await closed;
  assert.ok(trace);
  const e = await eventFor(trace);
  assert.equal(e.decision, 'passthrough');
  assert.equal(e.response.status, 101);
  assert.ok(e.ws && e.ws.raw);
  assert.equal('http' in e, false);
});

test('close() ends open HTTP/1.1 keep-alive and h2c sessions', async () => {
  const capture = createCapture(plan, { serviceId: 'store-api', runId: 'run1' });
  const local = await startIngress({
    cfg: { serviceId: 'store-api', runId: 'run1' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => ({ ...plan, ingress: [plan.ingress[1]] }),
    matcher: () => null,
    validator: () => validator,
    capture: () => capture,
    ingest,
    metrics,
  });
  const port = local.listeners[0].port;
  assert.equal(local.listeners[0].http2, true);
  const agent = new http.Agent({ keepAlive: true });
  const kept = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/v2/categories', agent }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    }).on('error', reject);
  });
  assert.equal(kept, 200);
  const session = h2Session(port);
  const r = await h2(session, { path: '/v2/categories' });
  assert.equal(r.status, 200);
  const sessionClosed = new Promise((res) => session.once('close', res));
  const t0 = Date.now();
  await local.close();
  await sessionClosed;
  assert.ok(Date.now() - t0 < 2000, 'close() does not wait for idle connections');
  agent.destroy();
});
