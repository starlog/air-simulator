// M3 REST path of the ingress (docs/m3-contracts.md §X2-§X7): adapt (AC-P1-3), validateRequests
// 'enforce', enforceAuth, latency/faults, stateful simulation, serves[].scope and swapping.
// Plans are compiled by the real Plan Compiler from the Designer fixtures (Online Store API
// 1.1.0 = S, 2.0.0 = T); an in-process HTTP server plays the Target implementing S.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { sampleValue } from 'protocol-designer/wire';
// Relative import: worktrees resolve workspace packages to the main checkout.
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { startIngress } from '../src/ingress.js';
import { createCapture } from '../src/capture.js';
import { createPlanValidators, liveRef } from '../src/main.js';
import { delayFor, faultFor, seededRandom } from '../src/synth.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const S = fixture('online-store-api@1.1.0');
const T = fixture('online-store-api@2.0.0');

const serve = (extra = {}) => ({ protocolId: T.protocolId, name: T.name, type: T.type, port: 8080, supported: S, target: T, ...extra });
const sample = (models, name) => sampleValue({ type: 'ref', ref: name }, models);

// ── in-process Target (implements S 1.1.0 under /v1) ──────────────────────────

const seen = [];
let target;

const S_PRODUCT = {
  id: 'p1',
  sku: 'SKU-1001',
  name: 'Trail Running Shoe',
  price: 129.9,
  currency: 'USD',
  categoryId: 'cat_shoes',
  stock: 42,
  createdAt: '2026-10-28T09:30:00Z',
};

function targetHandler(req, res) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    seen.push({ method: req.method, url: req.url, headers: req.headers, body: text });
    const json = (status, body, headers = {}) => {
      const buf = Buffer.from(JSON.stringify(body));
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': buf.length, ...headers });
      res.end(buf);
    };
    const m = /^\/v1\/products\/([^/?]+)(?:\?.*)?$/.exec(req.url);
    if (req.method === 'GET' && m) return json(200, { ...S_PRODUCT, id: decodeURIComponent(m[1]) });
    if (req.method === 'POST' && req.url === '/v1/products') {
      const input = JSON.parse(text || '{}');
      return json(201, { ...S_PRODUCT, ...input, id: 'p-new' }, { location: '/v1/products/p-new' });
    }
    if (req.method === 'GET' && req.url.startsWith('/v1/categories')) return json(200, [{ id: 'cat_shoes', name: 'Shoes' }]);
    return json(200, { ok: true, url: req.url });
  });
}

before(async () => {
  target = http.createServer(targetHandler);
  await new Promise((resolve) => target.listen(0, '127.0.0.1', resolve));
});

const stacks = [];
after(async () => {
  for (const s of stacks) await s.close();
  target.closeAllConnections?.();
  await new Promise((resolve) => target.close(resolve));
});

/** Compiles a plan for the Online Store API and starts an ingress in front of the Target. */
async function startStack(simulation = {}, { serveExtra = {}, deps = {} } = {}) {
  const plan = await compilePlan({
    runId: 'run-rest-m3',
    serviceId: 'store-api',
    revision: 1,
    simulation: { overrides: [], stubs: [], ...simulation },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 8080, mode: 'protocol' }], egress: [], peers: {}, ctlGateway: null },
    serves: [serve(serveExtra)],
  });
  plan.ingress = [{ port: 0, mode: 'protocol', targetPort: target.address().port }];
  const events = [];
  const capture = createCapture(plan, { serviceId: 'store-api', runId: 'run-rest-m3' });
  const validators = createPlanValidators(plan);
  const ingress = await startIngress({
    cfg: { serviceId: 'store-api', runId: 'run-rest-m3' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => validators,
    capture: () => capture,
    ingest: { enqueue: (e) => events.push(e) },
    metrics: { record() {}, adjust() {} },
    ...deps,
  });
  stacks.push(ingress);
  const port = ingress.listeners[0].port;
  const ops = new Map(plan.protocols[0].operations.map((o) => [o.key, o]));
  return { plan, ops, events, port, protocol: plan.protocols[0] };
}

/** One HTTP exchange against the ingress; resolves with status, headers, raw text and parsed JSON. */
function call(port, method, path, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const h = { ...headers };
    if (payload) {
      h['content-type'] ??= 'application/json';
      h['content-length'] = payload.length;
    }
    const req = http.request({ host: '127.0.0.1', port, method, path, headers: h, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = text ? JSON.parse(text) : undefined;
        } catch {
          json = undefined;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json, raw: Buffer.concat(chunks) });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function eventAt(events, i) {
  for (let n = 0; n < 200 && events.length <= i; n += 1) await new Promise((r) => setTimeout(r, 5));
  assert.ok(events.length > i, `event #${i} was enqueued`);
  return events[i];
}

const seenSince = (mark) => seen.slice(mark);

// ── §X4 adapt (AC-P1-3) ────────────────────────────────────────────────────────

test('adapt: GET /v2/products/{id} reaches the Target on /v1 and answers price as Money (AC-P1-3)', async () => {
  const st = await startStack({ changedPolicy: 'adapt' });
  assert.equal(st.ops.get('GET /products/{productId}').decision, 'adapt');
  const mark = seen.length;

  const r = await call(st.port, 'GET', '/v2/products/p1?view=full');
  assert.equal(r.status, 200);
  const up = seenSince(mark);
  assert.equal(up.length, 1);
  assert.equal(up[0].url, '/v1/products/p1?view=full', 'Target receives the S path');
  assert.ok(up[0].headers['x-air-trace-id']);

  assert.equal(r.headers['x-air-decision'], 'adapt');
  assert.equal(Number(r.headers['content-length']), r.raw.length, 'content-length is recomputed');
  assert.deepEqual(r.json.price, { amount: '129.9', currency: 'USD' }, 'price number -> Money');
  assert.equal(r.json.currency, undefined, 'S-only field removed');
  assert.equal(r.json.status, 'active', 'required T field filled from the sample');
  assert.equal(r.json.id, 'p1');

  const e = await eventAt(st.events, 0);
  assert.equal(e.decision, 'adapt');
  assert.equal(e.operationKey, 'GET /products/{productId}');
  assert.equal(e.response.status, 200);
  assert.deepEqual(e.rewrite, { from: '/v2/products/p1', to: '/v1/products/p1?view=full' });
  assert.ok(Array.isArray(e.transform));
  const byPath = new Map(e.transform.map((t) => [t.path, t]));
  assert.equal(byPath.get('price').action, 'coerced');
  assert.equal(byPath.get('price').from, 129.9);
  assert.equal(byPath.get('price').where, 'response');
  assert.equal(byPath.get('currency').action, 'removed');
  assert.equal(byPath.get('status').action, 'filled');
  // The converted answer conforms to T: no response violation is recorded.
  assert.ok(!(e.validation || []).some((v) => v.where === 'response' && !v.skipped), JSON.stringify(e.validation));
});

test('adapt: request body is converted T -> S and Location is rewritten to the T base path', async () => {
  const st = await startStack({ changedPolicy: 'adapt' });
  assert.equal(st.ops.get('POST /products').decision, 'adapt');
  const mark = seen.length;
  const input = sample(st.protocol.targetModels, 'ProductInput');
  input.price = { amount: '59.50', currency: 'USD' };

  const r = await call(st.port, 'POST', '/v2/products', { body: input, headers: { authorization: 'Bearer t' } });
  assert.equal(r.status, 201);
  const up = seenSince(mark);
  assert.equal(up.length, 1);
  assert.equal(up[0].url, '/v1/products');
  const sent = JSON.parse(up[0].body);
  assert.equal(sent.price, 59.5, 'Money -> S number');
  assert.equal(typeof sent.currency, 'string', 'required S field present');
  assert.equal(sent.compareAtPrice, undefined, 'T-only field removed');
  assert.equal(Number(up[0].headers['content-length']), Buffer.byteLength(up[0].body));

  assert.equal(r.headers.location, '/v2/products/p-new');
  assert.deepEqual(r.json.price, { amount: '59.5', currency: 'USD' });

  const e = await eventAt(st.events, 0);
  assert.ok(e.transform.some((t) => t.where === 'request' && t.path === 'price' && t.action === 'coerced'));
  assert.ok(e.transform.some((t) => t.where === 'response' && t.path === 'price' && t.action === 'coerced'));
});

test('adapt: encoded Target responses fall back to plain bypass with a failed transform entry', async () => {
  const st = await startStack({ changedPolicy: 'adapt' });
  const gz = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'br', 'content-length': 3 });
      res.end('abc');
    });
  });
  await new Promise((resolve) => gz.listen(0, '127.0.0.1', resolve));
  try {
    const plan = st.plan;
    plan.ingress = [{ port: 0, mode: 'protocol', targetPort: gz.address().port }];
    const events = [];
    const ing = await startIngress({
      cfg: { serviceId: 'store-api', runId: 'run-rest-m3' },
      ips: { sim: '127.0.0.1' },
      targetHost: '127.0.0.1',
      plan: () => plan,
      matcher: () => null,
      validator: () => null,
      capture: () => createCapture(plan, { serviceId: 'store-api' }),
      ingest: { enqueue: (e) => events.push(e) },
    });
    stacks.push(ing);
    const r = await call(ing.listeners[0].port, 'GET', '/v2/products/p1');
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-encoding'], 'br');
    assert.equal(r.text, 'abc', 'body passed through unchanged');
    const e = await eventAt(events, 0);
    assert.equal(e.decision, 'adapt');
    assert.deepEqual(e.transform, [{ where: 'response', path: '', action: 'failed', reason: 'encoded' }]);
  } finally {
    gz.closeAllConnections?.();
    await new Promise((resolve) => gz.close(resolve));
  }
});

// ── §X5 enforce ────────────────────────────────────────────────────────────────

test("enforce: invalid requests get 400 with the T Error shape; bypass is not forwarded", async () => {
  const st = await startStack({ validateRequests: 'enforce' });
  assert.equal(st.plan.policies.validateRequests, 'enforce');
  assert.equal(st.ops.get('POST /products/{productId}/reviews').decision, 'bypass');
  const mark = seen.length;

  const bad = await call(st.port, 'POST', '/v2/products/p1/reviews', { body: { title: 7 } });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.code, 'request-invalid');
  assert.ok(Array.isArray(bad.json.violations) && bad.json.violations.length > 0);
  assert.equal(typeof bad.json.message, 'string');
  assert.ok('details' in bad.json, 'merged over the T Error model sample');
  assert.equal(bad.headers['x-air-decision'], 'bypass');
  assert.equal(seenSince(mark).length, 0, 'invalid bypass request is not forwarded');
  const e = await eventAt(st.events, 0);
  assert.equal(e.response.status, 400);
  assert.ok(e.validation.some((v) => v.where === 'request' && !v.skipped));

  // A valid request is forwarded with its body.
  const review = sample(st.protocol.targetModels, 'ReviewInput');
  review.rating = 5;
  const ok = await call(st.port, 'POST', '/v2/products/p1/reviews', { body: review });
  assert.equal(ok.status, 200);
  const up = seenSince(mark);
  assert.equal(up.length, 1);
  assert.equal(up[0].url, '/v1/products/p1/reviews');
  assert.deepEqual(JSON.parse(up[0].body), review);

  // Simulated operations answer the same 400.
  assert.equal(st.ops.get('POST /orders/{orderId}/payments').decision, 'simulate');
  const sim = await call(st.port, 'POST', '/v2/orders/o1/payments', { body: {} });
  assert.equal(sim.status, 400);
  assert.equal(sim.json.code, 'request-invalid');
  assert.ok(sim.json.violations.length > 0);
  assert.ok('details' in sim.json);
});

// ── §X6 enforceAuth ────────────────────────────────────────────────────────────

test('enforceAuth: auth-required operations without Authorization get 401', async () => {
  const st = await startStack({ enforceAuth: true });
  assert.equal(st.plan.policies.enforceAuth, true);
  assert.equal(st.ops.get('GET /orders/{orderId}').target.auth, true);
  assert.equal(st.ops.get('GET /categories').target.auth, false);
  const mark = seen.length;

  const denied = await call(st.port, 'GET', '/v2/orders/o1');
  assert.equal(denied.status, 401);
  assert.equal(denied.json.code, 'unauthenticated');
  assert.equal(seenSince(mark).length, 0);
  const e = await eventAt(st.events, 0);
  assert.equal(e.response.status, 401);
  assert.equal(e.error.code, 'unauthenticated');

  const simDenied = await call(st.port, 'POST', '/v2/orders/o1/payments', { body: sample(st.protocol.targetModels, 'PaymentCreate') });
  assert.equal(simDenied.status, 401);

  const allowedSim = await call(st.port, 'GET', '/v2/orders/o1', { headers: { authorization: 'Bearer abc' } });
  assert.equal(allowedSim.status, 200);

  // Bypassed auth-required operation: denied without the header, forwarded with it.
  assert.equal(st.ops.get('POST /products/{productId}/reviews').decision, 'bypass');
  assert.equal(st.ops.get('POST /products/{productId}/reviews').target.auth, true);
  const review = { ...sample(st.protocol.targetModels, 'ReviewInput'), rating: 4 };
  assert.equal((await call(st.port, 'POST', '/v2/products/p1/reviews', { body: review })).status, 401);
  assert.equal(seenSince(mark).length, 0);
  const allowed = await call(st.port, 'POST', '/v2/products/p1/reviews', { body: review, headers: { authorization: 'Bearer abc' } });
  assert.equal(allowed.status, 200);
  assert.equal(seenSince(mark).length, 1);

  const open = await call(st.port, 'GET', '/v2/categories');
  assert.equal(open.status, 200, 'auth false: no header needed');

  // Without enforceAuth nothing changes.
  const plain = await startStack({});
  assert.equal((await call(plain.port, 'GET', '/v2/orders/o1')).status, 200);
});

// ── §X2 latency / faults ───────────────────────────────────────────────────────

test('latency/faults: delays and injected faults follow the seeded random source', async () => {
  const SEED = 7;
  const st = await startStack(
    {
      latency: { minMs: 15, maxMs: 30 },
      operationSettings: [
        { operation: 'GET /categories', faults: { rate: 0.5, status: 502 } },
        { operation: 'POST /orders/{orderId}/payments', latency: { fixedMs: 25 }, faults: { rate: 0.5 } },
      ],
    },
    { deps: { random: seededRandom(SEED) } },
  );
  const mirror = seededRandom(SEED);
  const bypassOp = st.ops.get('GET /categories');
  const simOp = st.ops.get('POST /orders/{orderId}/payments');
  assert.deepEqual(bypassOp.faults, { rate: 0.5, status: 502, rpcError: { code: -32000, message: 'injected fault' } });
  assert.equal(bypassOp.decision, 'bypass');
  assert.equal(simOp.decision, 'simulate');

  const outcomes = new Set();
  let n = 0;
  const payment = sample(st.protocol.targetModels, 'PaymentCreate');
  for (const [op, method, path, body] of [
    ...Array.from({ length: 6 }, () => [bypassOp, 'GET', '/v2/categories']),
    ...Array.from({ length: 4 }, () => [simOp, 'POST', '/v2/orders/o1/payments', payment]),
  ]) {
    const delay = delayFor(op, mirror);
    const fault = faultFor(op, 'rest', mirror);
    const mark = seen.length;
    const t0 = Date.now();
    const r = await call(st.port, method, path, { body, headers: body ? { 'idempotency-key': randomUUID() } : {} });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= delay - 2, `request waited ${elapsed} ms for a ${delay} ms delay`);
    const e = await eventAt(st.events, n);
    n += 1;
    assert.equal(e.timing.simulatedDelayMs, delay);
    if (fault) {
      outcomes.add(`${op.decision}:fault`);
      assert.equal(r.status, fault.status);
      assert.equal(r.json.code, 'injected-fault');
      assert.equal(e.error.code, 'injected-fault');
      assert.equal(seenSince(mark).length, 0, 'a faulted request is not forwarded');
    } else {
      outcomes.add(`${op.decision}:ok`);
      assert.ok(r.status < 300, `status ${r.status}`);
      assert.equal(e.error, undefined);
      assert.equal(seenSince(mark).length, op.decision === 'bypass' ? 1 : 0);
    }
  }
  assert.equal(outcomes.size, 4, `seed ${SEED} covers faulted and normal answers for both decisions: ${[...outcomes]}`);
  assert.ok(st.events.some((e) => e.response.status === 502), 'configured fault status');
});

// ── §X3 stateful ───────────────────────────────────────────────────────────────

test('stateful: simulated order create -> get returns the stored order; unknown id -> 404', async () => {
  const st = await startStack({
    stateful: true,
    overrides: [
      { operation: 'POST /orders', decision: 'simulate' },
      { operation: 'GET /orders/{orderId}', decision: 'simulate' },
      { operation: 'GET /orders', decision: 'simulate' },
    ],
  });
  assert.equal(st.plan.policies.stateful, true);
  const mark = seen.length;
  const auth = { authorization: 'Bearer t', 'idempotency-key': randomUUID() };
  const order = sample(st.protocol.targetModels, 'OrderCreate');

  const created = await call(st.port, 'POST', '/v2/orders', { body: order, headers: auth });
  assert.equal(created.status, 201, created.text);
  const id = created.json.id;
  assert.ok(id);
  const second = await call(st.port, 'POST', '/v2/orders', { body: order, headers: auth });
  assert.notEqual(second.json.id, id, 'a second create gets a fresh id');

  const got = await call(st.port, 'GET', `/v2/orders/${encodeURIComponent(id)}`, { headers: auth });
  assert.equal(got.status, 200);
  assert.deepEqual(got.json, created.json);

  const missing = await call(st.port, 'GET', '/v2/orders/nope', { headers: auth });
  assert.equal(missing.status, 404);
  assert.equal(missing.json.code, 'not-found');

  const list = await call(st.port, 'GET', '/v2/orders', { headers: auth });
  assert.equal(list.status, 200);
  const items = Array.isArray(list.json) ? list.json : list.json.items || Object.values(list.json).find(Array.isArray);
  assert.deepEqual(items.map((o) => o.id).sort(), [id, second.json.id].sort());

  assert.equal(seenSince(mark).length, 0, 'everything was simulated');
  const ev = await eventAt(st.events, 2);
  assert.equal(ev.stateful.action, 'found');
  assert.equal(ev.stateful.collection, '/orders');

  // Without policies.stateful every GET is the synthesized sample.
  const plain = await startStack({ overrides: [{ operation: 'GET /orders/{orderId}', decision: 'simulate' }] });
  const sampleGet = await call(plain.port, 'GET', '/v2/orders/nope', { headers: auth });
  assert.equal(sampleGet.status, 200);
  assert.equal(sampleGet.json.id, 'nope');
});

// ── scope (§P2 / §X1-3 matcher) ───────────────────────────────────────────────

test('scope: out-of-scope operations answer 404 out-of-scope; scopePolicy unknown follows unknownPolicy', async () => {
  const scope = { include: ['tag:Catalog'] };
  const st = await startStack({}, { serveExtra: { scope } });
  assert.ok(st.protocol.scope.outOfScope.includes('GET /orders/{orderId}'));
  const mark = seen.length;

  const r = await call(st.port, 'GET', '/v2/orders/o1');
  assert.equal(r.status, 404);
  assert.equal(r.json.code, 'out-of-scope');
  assert.equal(seenSince(mark).length, 0);
  const e = await eventAt(st.events, 0);
  assert.equal(e.decision, 'reject');
  assert.equal(e.decisionReason, 'out-of-scope');
  assert.equal(e.response.status, 404);

  // In-scope operations keep working.
  const inScope = await call(st.port, 'GET', '/v2/categories');
  assert.equal(inScope.status, 200);

  // scopePolicy 'unknown' + unknownPolicy bypass: forwarded like an unknown operation.
  const unk = await startStack({ scopePolicy: 'unknown', unknownPolicy: 'bypass' }, { serveExtra: { scope } });
  const m2 = seen.length;
  const fwd = await call(unk.port, 'GET', '/v2/orders/o1');
  assert.equal(fwd.status, 200);
  assert.equal(seenSince(m2).length, 1);
  assert.equal(seenSince(m2)[0].url, '/v2/orders/o1');
});

// ── §X7 swapping ───────────────────────────────────────────────────────────────

test('swapping: bypass/adapt requests get 503 + Retry-After while simulate keeps working', async () => {
  const state = { swapping: true };
  const st = await startStack({ changedPolicy: 'adapt' }, { deps: { swapping: liveRef(() => state.swapping === true) } });
  const mark = seen.length;

  const bypass = await call(st.port, 'GET', '/v2/categories');
  assert.equal(bypass.status, 503);
  assert.equal(bypass.headers['retry-after'], '2');
  assert.equal(bypass.json.code, 'swapping');
  const adapted = await call(st.port, 'GET', '/v2/products/p1');
  assert.equal(adapted.status, 503);
  assert.equal(adapted.headers['retry-after'], '2');
  assert.equal(seenSince(mark).length, 0, 'nothing reaches the Target while swapping');
  const e = await eventAt(st.events, 0);
  assert.equal(e.response.status, 503);
  assert.equal(e.error.code, 'swapping');

  const sim = await call(st.port, 'POST', '/v2/orders/o1/payments', {
    body: sample(st.protocol.targetModels, 'PaymentCreate'),
    headers: { 'idempotency-key': randomUUID() },
  });
  assert.ok(sim.status >= 200 && sim.status < 300, `simulate keeps answering (${sim.status})`);

  // The listener helpers handed to the JSON-RPC handler expose the same flag (§X7, -32050 there).
  const ing = stacks[stacks.length - 1];
  assert.equal(typeof ing.helpers[0].swapping, 'function');
  assert.equal(ing.helpers[0].swapping(), true);

  state.swapping = false;
  assert.equal(ing.helpers[0].swapping(), false);
  const after = await call(st.port, 'GET', '/v2/categories');
  assert.equal(after.status, 200);
  assert.equal(seenSince(mark).length, 1);

  // No deps.swapping: never swapping.
  const plain = await startStack({});
  assert.equal((await call(plain.port, 'GET', '/v2/categories')).status, 200);
  assert.equal(stacks[stacks.length - 1].helpers[0].swapping(), false);
});
