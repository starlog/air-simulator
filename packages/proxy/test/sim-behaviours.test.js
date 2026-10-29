// M3 simulation behaviours (docs/m3-contracts.md §X1-3): conditional stubs, latency/fault helpers,
// the stateful store, serves[].scope matching and the startHttp setTransform hook. Plans are
// compiled with the real Plan Compiler from the Designer fixtures of the protocol server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// Relative import: worktrees resolve workspace packages to the main checkout.
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { createMatcher } from '../src/matcher.js';
import { createCapture } from '../src/capture.js';
import { chooseStub, synthesize, synthesizeRpc, delayFor, faultFor, seededRandom } from '../src/synth.js';
import { createStatefulStore } from '../src/stateful.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const STORE1 = fixture('online-store-api@1.1.0');
const STORE2 = fixture('online-store-api@2.0.0');
const WALLET1 = fixture('wallet-ledger-rpc@1.1.0');
const WALLET2 = fixture('wallet-ledger-rpc@2.0.0');

const serve = (S, T, extra = {}) => ({ protocolId: T.protocolId, name: T.name, type: T.type, port: 8080, supported: S, target: T, ...extra });

function compile(serves, simulation = {}) {
  return compilePlan({
    runId: 'run-sim',
    serviceId: 'svc',
    revision: 1,
    simulation: { overrides: [], stubs: [], ...simulation },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 8080, mode: 'protocol' }], egress: [], peers: {}, ctlGateway: null },
    serves,
  });
}

const opsOf = (plan, i = 0) => new Map(plan.protocols[i].operations.map((o) => [o.key, o]));
const json = (out) => JSON.parse(out.body.toString('utf8'));

/** Matches a REST request against the plan and synthesizes the simulated answer (like ingress). */
function simulate(plan, method, url, { headers = {}, body } = {}) {
  const m = createMatcher(plan).matchRest(method, url, headers);
  assert.ok(m.operation, `${method} ${url} matches an operation`);
  const q = url.includes('?') ? Object.fromEntries(new URLSearchParams(url.slice(url.indexOf('?') + 1))) : {};
  const request = { method, pathParams: m.params || {}, query: q, headers, body };
  const out = synthesize(m.operation, request, { models: m.protocol.targetModels, protocol: m.protocol, policies: plan.policies });
  return { match: m, request, out };
}

// ── §X1 conditional stubs ─────────────────────────────────────────────────────

const ORDER_STUBS = [
  { operation: 'POST /orders', match: { headers: { 'X-Tenant': 'gold' } }, respond: { status: 201, body: { id: 'ord_gold' } } },
  { operation: 'POST /orders', match: { query: { dryRun: 'true' } }, respond: { status: 200, body: { id: 'ord_dry' } } },
  { operation: 'POST /orders', match: { body: { '$.items[0].productId': 'p-out', '$.customerId': 'c1' } }, respond: { status: 422, body: { code: 'out_of_stock' } } },
  { operation: 'POST /orders', respond: { headers: { 'x-stub': 'default' } } },
  { operation: 'GET /orders/{orderId}', match: { headers: { authorization: 'Bearer vip' }, query: { expand: 'items' } }, respond: { body: { status: 'paid' } } },
];

test('stubs: match by header (case-insensitive), query and body JSON path', async () => {
  const plan = await compile([serve(STORE1, STORE2)], { stubs: ORDER_STUBS, overrides: [{ operation: 'POST /orders', decision: 'simulate' }, { operation: 'GET /orders/{orderId}', decision: 'simulate' }] });
  const op = opsOf(plan).get('POST /orders');
  assert.equal(op.stubs.length, 4);

  const byHeader = simulate(plan, 'POST', '/v2/orders', { headers: { 'x-tenant': 'gold' }, body: Buffer.from('{}') });
  assert.equal(byHeader.out.stub, 0);
  assert.equal(byHeader.out.status, 201);
  assert.equal(json(byHeader.out).id, 'ord_gold');

  const byQuery = simulate(plan, 'POST', '/v2/orders?dryRun=true', { body: {} });
  assert.equal(byQuery.out.stub, 1);
  assert.equal(byQuery.out.status, 200);
  assert.equal(json(byQuery.out).id, 'ord_dry');

  const order = { customerId: 'c1', items: [{ productId: 'p-out', quantity: 1 }] };
  const byBody = simulate(plan, 'POST', '/v2/orders', { headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(order)) });
  assert.equal(byBody.out.stub, 2);
  assert.equal(byBody.out.status, 422);
  assert.equal(json(byBody.out).code, 'out_of_stock');

  // All entries of a match must pass: a different customer falls through to the catch-all stub.
  const partial = simulate(plan, 'POST', '/v2/orders', { body: { ...order, customerId: 'c2' } });
  assert.equal(partial.out.stub, 3);
  assert.equal(partial.out.headers['x-stub'], 'default');
  assert.equal(partial.out.status, 201, 'catch-all stub keeps the T status');

  // Header and query only of the GET stub: both must be present.
  const get = (headers, url) => simulate(plan, 'GET', url, { headers }).out;
  const hit = get({ Authorization: 'Bearer vip' }, '/v2/orders/o1?expand=items');
  assert.equal(hit.stub, 0);
  assert.equal(json(hit).status, 'paid');
  assert.equal(json(hit).id, 'o1');
  const miss = get({ authorization: 'Bearer vip' }, '/v2/orders/o1');
  assert.equal(miss.stub, undefined, 'no stub matches: plain synthesized answer');
  assert.equal(miss.status, 200);
  assert.equal(json(miss).id, 'o1');
});

test('stubs: first match wins in configuration order', async () => {
  const plan = await compile([serve(STORE1, STORE2)], { stubs: ORDER_STUBS });
  const op = opsOf(plan).get('POST /orders');
  // Header stub (0) and query stub (1) both match: the first one answers.
  const both = simulate(plan, 'POST', '/v2/orders?dryRun=true', { headers: { 'X-TENANT': 'gold' }, body: {} });
  assert.equal(both.out.stub, 0);
  assert.equal(json(both.out).id, 'ord_gold');

  // chooseStub directly: returns the configured stub object.
  assert.equal(chooseStub(op.stubs, { headers: { 'x-tenant': 'gold' }, query: { dryRun: 'true' } }), op.stubs[0]);
  assert.equal(chooseStub(op.stubs, { query: 'dryRun=true' }), op.stubs[1]);
  assert.equal(chooseStub(op.stubs, { query: new URLSearchParams('dryRun=true') }), op.stubs[1]);
  assert.equal(chooseStub(op.stubs, { body: JSON.stringify({ customerId: 'c1', items: [{ productId: 'p-out' }] }) }), op.stubs[2]);
  assert.equal(chooseStub(op.stubs, {}), op.stubs[3]);
  // Reordered: the catch-all first shadows every conditional stub.
  const reordered = [op.stubs[3], ...op.stubs.slice(0, 3)];
  assert.equal(chooseStub(reordered, { headers: { 'x-tenant': 'gold' } }), op.stubs[3]);
});

test('stubs: no match falls back to the T sample; JSON-RPC stubs match on params', async () => {
  const plan = await compile([serve(STORE1, STORE2)], {
    stubs: [{ operation: 'GET /orders/{orderId}', match: { headers: { 'x-tenant': 'gold' } }, respond: { status: 404, body: { code: 'gone' } } }],
  });
  const plain = simulate(plan, 'GET', '/v2/orders/o9', { headers: { 'x-tenant': 'silver' } }).out;
  assert.equal(plain.stub, undefined);
  assert.equal(plain.status, 200);
  assert.equal(json(plain).id, 'o9');
  assert.equal(chooseStub([], {}), null);
  assert.equal(chooseStub(undefined, {}), null);
  // A body match never passes without a JSON body.
  assert.equal(chooseStub([{ match: { body: { '$.a': 1 } } }], { body: Buffer.from('not json') }), null);

  const rpcPlan = await compile([serve(WALLET1, WALLET2)], {
    stubs: [
      { operation: 'account.get', match: { body: { '$.accountId': 'acc_vip' } }, respond: { body: { status: 'frozen' } } },
      { operation: 'account.get', match: { headers: { 'x-tenant': 'gold' } }, respond: { rpcError: { code: -32010, message: 'gold' } } },
    ],
    overrides: [{ operation: 'account.get', decision: 'simulate' }],
  });
  const rpcOp = opsOf(rpcPlan).get('account.get');
  const models = rpcPlan.protocols[0].targetModels;
  const vip = synthesizeRpc(rpcOp.target, { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'acc_vip' } }, { models, stubs: rpcOp.stubs });
  assert.equal(vip.result.status, 'frozen');
  const gold = synthesizeRpc(rpcOp.target, { jsonrpc: '2.0', id: 2, method: 'account.get', params: { accountId: 'x' } }, { models, stubs: rpcOp.stubs, headers: { 'X-Tenant': 'gold' } });
  assert.deepEqual(gold.error, { code: -32010, message: 'gold' });
  const none = synthesizeRpc(rpcOp.target, { jsonrpc: '2.0', id: 3, method: 'account.get', params: { accountId: 'x' } }, { models, stubs: rpcOp.stubs });
  assert.ok(none.result && none.result.status !== 'frozen' && !none.error, 'no stub: T result sample');
});

// ── §X2 latency / faults ──────────────────────────────────────────────────────

test('delayFor: fixed and uniform latency with a seeded random source', async () => {
  const plan = await compile([serve(STORE1, STORE2)], {
    latency: { minMs: 10, maxMs: 20 },
    operationSettings: [{ operation: 'GET /orders', latency: { fixedMs: 5 } }],
  });
  const ops = opsOf(plan);
  assert.equal(delayFor(ops.get('GET /orders')), 5);
  const ranged = ops.get('GET /products');
  assert.deepEqual(ranged.latency, { minMs: 10, maxMs: 20 });

  const sample = (seed, n) => {
    const rnd = seededRandom(seed);
    return Array.from({ length: n }, () => delayFor(ranged, rnd));
  };
  const a = sample(42, 2000);
  assert.deepEqual(a, sample(42, 2000), 'same seed, same delays');
  assert.notDeepEqual(a.slice(0, 50), sample(7, 50), 'another seed, other delays');
  assert.ok(a.every((d) => Number.isInteger(d) && d >= 10 && d <= 20));
  const counts = new Map();
  for (const d of a) counts.set(d, (counts.get(d) || 0) + 1);
  assert.equal(counts.size, 11, 'every value of [minMs, maxMs] occurs');
  for (const c of counts.values()) assert.ok(c > 2000 / 11 * 0.6 && c < 2000 / 11 * 1.4, `uniform bucket ${c}`);
  const mean = a.reduce((s, d) => s + d, 0) / a.length;
  assert.ok(Math.abs(mean - 15) < 0.5, `mean ${mean}`);

  // Bounds of the random source map to the ends of the range.
  assert.equal(delayFor(ranged, () => 0), 10);
  assert.equal(delayFor(ranged, () => 0.999999), 20);
  // No latency configured.
  const bare = await compile([serve(STORE1, STORE2)]);
  assert.equal(delayFor(opsOf(bare).get('GET /orders')), 0);
  assert.equal(delayFor(undefined), 0);
});

test('faultFor: rate distribution, REST status body and JSON-RPC error', async () => {
  const plan = await compile([serve(STORE1, STORE2)], {
    faults: { rate: 0.25 },
    operationSettings: [
      { operation: 'GET /orders', faults: { rate: 1, status: 500 } },
      { operation: 'GET /categories', faults: { rate: 0 } },
    ],
  });
  const ops = opsOf(plan);
  const op = ops.get('GET /products');
  const rnd = seededRandom(1234);
  const n = 4000;
  let hits = 0;
  for (let i = 0; i < n; i += 1) {
    const f = faultFor(op, 'rest', rnd);
    if (!f) continue;
    hits += 1;
    assert.equal(f.status, 503, 'default fault status');
  }
  assert.ok(Math.abs(hits / n - 0.25) < 0.03, `fault ratio ${hits / n}`);
  // Deterministic with the same seed.
  const run = (seed) => { const r = seededRandom(seed); return Array.from({ length: 200 }, () => !!faultFor(op, 'rest', r)); };
  assert.deepEqual(run(99), run(99));

  const always = faultFor(ops.get('GET /orders'), 'rest', () => 0.99);
  assert.equal(always.status, 500);
  assert.equal(json(always).code, 'injected-fault');
  assert.equal(always.headers['content-type'], 'application/json');
  assert.deepEqual(always.error.code, 'injected-fault');
  for (let i = 0; i < 50; i += 1) assert.equal(faultFor(ops.get('GET /categories'), 'rest', Math.random), null);
  assert.equal(faultFor(opsOf(await compile([serve(STORE1, STORE2)])).get('GET /orders'), 'rest'), null, 'no faults configured');

  const rpcPlan = await compile([serve(WALLET1, WALLET2)], {
    faults: { rate: 0.5 },
    operationSettings: [{ operation: 'account.get', faults: { rate: 1, rpcError: { code: -32099, message: 'down' } } }],
  });
  const rops = opsOf(rpcPlan);
  const custom = faultFor(rops.get('account.get'), 'jsonrpc');
  assert.deepEqual(custom.rpcError, { code: -32099, message: 'down' });
  assert.equal(custom.error.code, 'injected-fault');
  assert.equal(custom.status, undefined);
  const dflt = faultFor(rops.get('account.list'), 'jsonrpc', () => 0.1);
  assert.deepEqual(dflt.rpcError, { code: -32000, message: 'injected fault' });
  assert.equal(faultFor(rops.get('account.list'), 'jsonrpc', () => 0.6), null);
  assert.equal(faultFor({ faults: { rate: 1 } }, 'websocket'), null, 'WebSocket operations never fault');
});

// ── §X3 stateful store ────────────────────────────────────────────────────────

// Online Store API 2.0.0 has no PATCH / DELETE on orders: a T snapshot derived from it adds them.
function storeWithOrderMutations() {
  const T = structuredClone(STORE2);
  const getOrder = T.spec.endpoints.find((e) => e.method === 'GET' && e.path === '/orders/{orderId}');
  T.spec.endpoints.push(
    {
      ...structuredClone(getOrder),
      id: 'test-patch-order',
      method: 'PATCH',
      operationId: 'updateOrder',
      requestBody: { contentType: 'application/json', required: true, description: '', schema: { type: 'object', properties: [] } },
    },
    {
      ...structuredClone(getOrder),
      id: 'test-delete-order',
      method: 'DELETE',
      operationId: 'deleteOrder',
      responses: [{ id: 'r204', status: '204', description: 'Deleted', contentType: 'application/json' }],
    },
  );
  T.version = '2.1.0';
  return T;
}

test('stateful: POST -> GET -> list -> PATCH -> DELETE on /orders', async () => {
  const plan = await compile([serve(null, storeWithOrderMutations())], { stateful: true });
  assert.equal(plan.policies.stateful, true);
  const proto = plan.protocols[0];
  for (const k of ['POST /orders', 'GET /orders', 'GET /orders/{orderId}', 'PATCH /orders/{orderId}', 'DELETE /orders/{orderId}']) {
    assert.equal(opsOf(plan).get(k)?.decision, 'simulate', k);
  }
  const store = createStatefulStore();
  const call = (method, url, body) => {
    const { match, request, out } = simulate(plan, method, url, { body });
    return store.apply(match.operation, request, out, { protocol: proto });
  };

  // Empty store: GET item / list answer the synthesized sample.
  const sampleGet = call('GET', '/v2/orders/o-x');
  assert.equal(sampleGet.status, 200);
  assert.equal(json(sampleGet).id, 'o-x');
  assert.equal(sampleGet.stateful, undefined);
  const sampleList = json(call('GET', '/v2/orders'));
  assert.ok(Array.isArray(sampleList.items));

  // POST stores the synthesized body under its id; a second POST gets a fresh id.
  const created = call('POST', '/v2/orders', { customerId: 'c1', items: [{ productId: 'p1', quantity: 2 }] });
  assert.equal(created.status, 201);
  const first = json(created);
  assert.equal(first.customerId, 'c1');
  assert.equal(created.stateful.action, 'stored');
  const second = json(call('POST', '/v2/orders', { customerId: 'c2' }));
  assert.notEqual(second.id, first.id);
  assert.equal(second.customerId, 'c2');
  assert.equal(store.items(proto.protocolId, '/orders').length, 2);

  // GET item returns the stored item.
  const got = call('GET', `/v2/orders/${first.id}`);
  assert.equal(got.status, 200);
  assert.deepEqual(json(got), first);
  assert.equal(got.headers['content-type'], 'application/json');

  // GET collection: stored items in the synthesized list shape.
  const list = json(call('GET', '/v2/orders'));
  assert.deepEqual(list.items.map((o) => o.id).sort(), [first.id, second.id].sort());
  assert.ok('nextCursor' in list, 'other list fields are kept');

  // PATCH merges known fields; unknown fields and the id are not taken over.
  const patched = call('PATCH', `/v2/orders/${first.id}`, Buffer.from(JSON.stringify({ status: 'paid', bogus: 1, id: 'other' })));
  assert.equal(patched.status, 200);
  const p = json(patched);
  assert.equal(p.status, 'paid');
  assert.equal(p.id, first.id);
  assert.equal(p.bogus, undefined);
  assert.equal(p.customerId, 'c1');
  assert.equal(json(call('GET', `/v2/orders/${first.id}`)).status, 'paid');

  // DELETE removes the item; the collection still has items, so the deleted id is 404.
  const del = call('DELETE', `/v2/orders/${first.id}`);
  assert.equal(del.status, 204);
  assert.equal(del.body, undefined);
  const gone = call('GET', `/v2/orders/${first.id}`);
  assert.equal(gone.status, 404);
  assert.equal(json(gone).code, 'not-found');
  assert.equal(call('PATCH', `/v2/orders/${first.id}`, { status: 'paid' }).status, 404);
  assert.deepEqual(json(call('GET', '/v2/orders')).items.map((o) => o.id), [second.id]);

  // Removing the last item: the collection is empty again, GET item falls back to the sample.
  call('DELETE', `/v2/orders/${second.id}`);
  assert.deepEqual(json(call('GET', '/v2/orders')).items, []);
  assert.equal(call('GET', `/v2/orders/${second.id}`).status, 200);
  assert.equal(store.size(), 0);
});

test('stateful: sub-collections are kept per parent; non-2xx answers are untouched', async () => {
  const plan = await compile([serve(null, STORE2)], {
    stateful: true,
    stubs: [{ operation: 'POST /orders', match: { headers: { 'x-fail': '1' } }, respond: { status: 409, body: { code: 'conflict' } } }],
  });
  const proto = plan.protocols[0];
  const store = createStatefulStore();
  const call = (method, url, body, headers) => {
    const { match, request, out } = simulate(plan, method, url, { body, headers });
    return store.apply(match.operation, request, out, { protocol: proto });
  };
  const pay1 = json(call('POST', '/v2/orders/o1/payments', { method: 'card' }));
  json(call('POST', '/v2/orders/o2/payments', { method: 'wallet' }));
  const list1 = json(call('GET', '/v2/orders/o1/payments'));
  assert.deepEqual(list1.map((x) => x.id), [pay1.id]);
  assert.equal(list1[0].method, 'card');
  assert.equal(json(call('GET', '/v2/orders/o2/payments'))[0].method, 'wallet');
  assert.equal(store.items(proto.protocolId, '/orders/o1/payments').length, 1);

  const failed = call('POST', '/v2/orders', {}, { 'x-fail': '1' });
  assert.equal(failed.status, 409);
  assert.equal(store.items(proto.protocolId, '/orders').length, 0);
  store.clear();
  assert.equal(store.size(), 0);
});

// ── Scope (§P2 in the matcher) ────────────────────────────────────────────────

test('scope: out-of-scope REST operations answer per scopePolicy', async () => {
  const plan = await compile([serve(STORE1, STORE2, { scope: { include: ['tag:Orders'] } })]);
  const proto = plan.protocols[0];
  assert.ok(proto.scope.outOfScope.includes('GET /products'));
  assert.ok(proto.scope.outOfScope.includes('DELETE /products/{productId}'), 'S-only operations can be out of scope');
  const m = createMatcher(plan);

  const out = m.matchRest('GET', '/v2/products?limit=1', {});
  assert.equal(out.decision, 'reject');
  assert.equal(out.classification, 'unknown');
  assert.equal(out.reason, 'out-of-scope');
  assert.equal(out.status, 404);
  assert.equal(out.outOfScope, true);
  assert.equal(out.key, 'GET /products');
  assert.equal(out.operation, null);
  assert.equal(out.protocol, proto);

  const item = m.matchRest('DELETE', '/v2/products/p1', {});
  assert.equal(item.reason, 'out-of-scope');
  assert.equal(item.key, 'DELETE /products/{productId}');
  assert.deepEqual(item.params, { productId: 'p1' });
  // Legacy (S) base path and HEAD map to the same out-of-scope operation.
  assert.equal(m.matchRest('GET', '/v1/products', {}).reason, 'out-of-scope');
  const head = m.matchRest('HEAD', '/v2/customers/c1', {});
  assert.equal(head.reason, 'out-of-scope');
  assert.equal(head.headOnly, true);
  // A path only out-of-scope operations own answers out-of-scope for any method.
  assert.equal(m.matchRest('PATCH', '/v2/categories', {}).reason, 'out-of-scope');

  // In-scope operations are unchanged; wrong methods still get 405 with in-scope methods only.
  const order = m.matchRest('GET', '/v2/orders/o1', {});
  assert.equal(order.operation.key, 'GET /orders/{orderId}');
  assert.equal(order.reason, undefined);
  const notAllowed = m.matchRest('PUT', '/v2/orders', {});
  assert.equal(notAllowed.reason, 'method-not-allowed');
  assert.deepEqual(new Set(notAllowed.allow), new Set(['GET', 'HEAD', 'POST', 'OPTIONS']));
  // Unknown paths stay unknown.
  assert.equal(m.matchRest('GET', '/v2/nowhere', {}).reason, 'unknown-operation');

  // scopePolicy 'unknown': treated as an unknown operation (unknownPolicy).
  const asUnknown = createMatcher(await compile([serve(STORE1, STORE2, { scope: { include: ['tag:Orders'] } })], { scopePolicy: 'unknown', unknownPolicy: 'bypass' }));
  const u = asUnknown.matchRest('GET', '/v2/products', {});
  assert.equal(u.decision, 'bypass');
  assert.equal(u.reason, 'out-of-scope');
  assert.equal(u.classification, 'unknown');
  assert.equal(u.status, 404);
  const asReject = createMatcher(await compile([serve(STORE1, STORE2, { scope: { include: ['tag:Orders'] } })], { scopePolicy: 'unknown', unknownPolicy: 'reject' }));
  assert.equal(asReject.matchRest('GET', '/v2/products', {}).decision, 'reject');

  // Without scope nothing is out of scope.
  const full = createMatcher(await compile([serve(STORE1, STORE2)]));
  assert.equal(full.matchRest('GET', '/v2/products', {}).operation.key, 'GET /products');
});

test('scope: out-of-scope JSON-RPC methods answer per scopePolicy', async () => {
  const plan = await compile([serve(WALLET1, WALLET2, { scope: { include: ['ns:account'] } })]);
  const proto = plan.protocols[0];
  assert.ok(proto.scope.outOfScope.includes('transfer.create'));
  const m = createMatcher(plan);
  const r = m.matchRpc(proto, 'transfer.create');
  assert.equal(r.decision, 'reject');
  assert.equal(r.reason, 'out-of-scope');
  assert.equal(r.classification, 'unknown');
  assert.equal(r.status, 404);
  assert.equal(r.rpcCode, -32601);
  assert.equal(r.operation, null);
  assert.equal(r.key, 'transfer.create');
  assert.equal(r.protocol, proto);
  assert.ok(m.matchRpc(proto, 'account.get').operation, 'in-scope method');
  assert.equal(m.matchRpc(proto, 'nope.nothing').reason, 'unknown-operation');

  const u = createMatcher(await compile([serve(WALLET1, WALLET2, { scope: { include: ['ns:account'] } })], { scopePolicy: 'unknown', unknownPolicy: 'bypass' }));
  const ur = u.matchRpc(proto.protocolId, 'transfer.create');
  assert.equal(ur.decision, 'bypass');
  assert.equal(ur.reason, 'out-of-scope');
});

// ── capture: startHttp setTransform ──────────────────────────────────────────

test('capture: startHttp records carry setTransform', async () => {
  const capture = createCapture({ revision: 1, capture: { maxBodyBytes: 1024 } }, { runId: 'r', serviceId: 's' });
  const rec = capture.startHttp({ method: 'GET', path: '/v2/orders', headers: {} });
  assert.equal(typeof rec.setTransform, 'function');
  rec.setTransform([{ path: '', action: 'failed', reason: 'encoding' }]);
  let ev = await rec.finish();
  assert.deepEqual(ev.transform, [{ path: '', action: 'failed', reason: 'encoding' }]);
  rec.setTransform([]);
  ev = await rec.finish();
  assert.equal(ev.transform, undefined);
});
