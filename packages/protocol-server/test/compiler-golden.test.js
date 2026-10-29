// Golden tests for the Plan Compiler on the real Designer sample protocols
// (test/fixtures/designer). Golden JSON snapshots live in test/fixtures/golden.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diffProtocols } from 'protocol-designer/versioning';
import { classifyOperations, compilePlan } from '../server/compiler/index.js';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const INDEX = readJson('./fixtures/designer/index.json');

/** Loads a Designer snapshot by protocol name and version (as listed in index.json). */
function load(name, version) {
  const entry = INDEX.find((e) => e.name === name && e.version === version);
  assert.ok(entry, `fixture ${name}@${version} is listed in index.json`);
  const doc = readJson(`./fixtures/designer/${entry.file}`);
  return {
    ...doc,
    versionDocId: `vd-${doc.protocolId}-${doc.version}`,
    specHash: `hash-${doc.protocolId}-${doc.version}`,
  };
}

const STORE = 'Online Store API';
const FLEET = 'Fleet Dispatch Realtime API';
const WALLET = 'Wallet Ledger RPC';
const CLASSIFICATIONS = ['unchanged', 'cosmetic', 'added', 'changed', 'removed'];

const input = (serves, simulation = {}) => ({
  runId: 'run-golden',
  serviceId: 'svc',
  revision: 1,
  designerVersion: '0.1.0',
  simulation: {
    changeSensitivity: 'any',
    addedPolicy: 'simulate',
    changedPolicy: 'simulate',
    removedPolicy: 'reject',
    unknownPolicy: 'bypass',
    legacyPathPolicy: 'bypass',
    pendingPolicy: 'simulate',
    validateRequests: 'log',
    overrides: [],
    stubs: [],
    ...simulation,
  },
  capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
  proxy: { decisionHeader: true, upstreamTimeout: 30000 },
  healthcheck: { http: { port: 8080, path: '/health' }, interval: 2000, timeout: 1000, retries: 3 },
  systemPaths: ['/health'],
  topology: { ingress: [{ port: 8080, mode: 'protocol', protocols: [serves[0].protocolId] }], egress: [], peers: {}, ctlGateway: null },
  serves,
});

const serve = (S, T, extra = {}) => ({
  protocolId: T.protocolId,
  name: T.name,
  type: T.type,
  port: 8080,
  supported: S,
  target: T,
  ...extra,
});

const opsOf = (plan, i = 0) => new Map(plan.protocols[i].operations.map((o) => [o.key, o]));
const codes = (warnings) => warnings.map((w) => w.code);

/** Every operation key of a snapshot (REST "METHOD /path", JSON-RPC name, WS "channel › message"). */
function operationKeys(snapshot) {
  const s = snapshot.spec;
  if (snapshot.type === 'rest') return s.endpoints.map((e) => `${String(e.method).toUpperCase()} ${e.path}`);
  if (snapshot.type === 'jsonrpc') return s.methods.map((m) => m.name);
  return s.channels.flatMap((c) => c.messages.map((m) => `${c.address} › ${m.name}`));
}

function countsOf(operations) {
  const counts = Object.fromEntries(CLASSIFICATIONS.map((c) => [c, 0]));
  for (const o of operations) counts[o.classification]++;
  return counts;
}

const STORE_EXPECTED = {
  'unchanged/bypass': ['GET /categories', 'GET /products/{productId}/reviews', 'POST /products/{productId}/reviews'],
  'changed/simulate': [
    'GET /products', 'POST /products', 'GET /products/{productId}', 'PUT /products/{productId}',
    'POST /customers', 'GET /customers/{customerId}', 'PATCH /customers/{customerId}',
    'GET /orders', 'POST /orders', 'GET /orders/{orderId}', 'POST /orders/{orderId}/cancel',
  ],
  'added/simulate': ['POST /products/{productId}/archive', 'POST /orders/{orderId}/payments', 'GET /orders/{orderId}/payments'],
  'removed/reject': ['DELETE /products/{productId}'],
};

// ── 1. Online Store API 1.1.0 -> 2.0.0, default policies ─────────────────────

test('Online Store API 1.1.0 -> 2.0.0: golden classification/decision table', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const plan = await compilePlan(input([serve(S, T)]));
  const p = plan.protocols[0];
  assert.equal(p.relation, 'upgrade');
  assert.equal(p.operations.length, 18);
  assert.equal(new Set(p.operations.map((o) => o.key)).size, 18);

  const actual = {};
  for (const o of p.operations) (actual[`${o.classification}/${o.decision}`] ??= []).push(o.key);
  const sorted = (table) => Object.fromEntries(Object.entries(table).map(([k, v]) => [k, [...v].sort()]).sort(([a], [b]) => a.localeCompare(b)));
  assert.deepEqual(sorted(actual), sorted(STORE_EXPECTED));

  const ops = opsOf(plan);
  for (const key of STORE_EXPECTED['unchanged/bypass']) assert.equal(ops.get(key).validateAgainst, 'supported', key);
  for (const key of [...STORE_EXPECTED['changed/simulate'], ...STORE_EXPECTED['added/simulate']]) {
    assert.equal(ops.get(key).decidedBy, 'classification', key);
    assert.equal(ops.get(key).validateAgainst, 'target', key);
  }
  for (const key of STORE_EXPECTED['added/simulate']) assert.equal(ops.get(key).supported, null, key);
  const removed = ops.get('DELETE /products/{productId}');
  assert.equal(removed.target, null);
  assert.ok(removed.supported);

  // Model-attributed cause on GET /products/{productId}.
  const getProduct = ops.get('GET /products/{productId}');
  assert.ok(
    getProduct.causes.some((c) => c.section === 'Models' && c.via === 'Product' && c.location === 'Product.price'),
    'GET /products/{productId} has a Models cause via Product at Product.price',
  );

  // Endpoint-attributed causes on POST /orders.
  const postOrders = ops.get('POST /orders');
  assert.ok(
    postOrders.causes.some((c) => c.section === 'Endpoints' && c.location === 'POST /orders › header param Idempotency-Key'),
    'POST /orders has a cause for the Idempotency-Key header param',
  );
  assert.ok(
    postOrders.causes.some((c) => c.section === 'Endpoints' && c.location === 'POST /orders › request body'),
    'POST /orders has a cause for the request body',
  );

  assert.equal(p.supported.basePath, '/v1');
  assert.equal(p.target.basePath, '/v2');
  assert.ok(!codes(plan.warnings).includes('server-ahead-major'));
});

// ── 2. Feature declarations ───────────────────────────────────────────────────

test('Online Store API: extra declaration of the payments operations as of 2.0.0', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const declared = {
    kind: 'extra',
    selectors: ['POST /orders/*/payments', 'GET /orders/*/payments'],
    featuresVersion: '2.0.0',
    source: 'label',
  };
  const plan = await compilePlan(input([serve(S, T, { declared })]));
  const ops = opsOf(plan);

  for (const [key, selector] of [
    ['POST /orders/{orderId}/payments', 'POST /orders/*/payments'],
    ['GET /orders/{orderId}/payments', 'GET /orders/*/payments'],
  ]) {
    const op = ops.get(key);
    assert.equal(op.classification, 'added', key);
    assert.equal(op.decision, 'bypass', key);
    assert.equal(op.decidedBy, 'declared', key);
    assert.equal(op.validateAgainst, 'target', key);
    assert.equal(op.declared.kind, 'extra', key);
    assert.equal(op.declared.selector, selector, key);
    assert.equal(op.declared.featuresVersion, '2.0.0', key);
  }
  // The remaining operations keep their classification-based decisions.
  const archive = ops.get('POST /products/{productId}/archive');
  assert.deepEqual([archive.decision, archive.decidedBy], ['simulate', 'classification']);
  assert.equal(ops.get('DELETE /products/{productId}').decision, 'reject');
  const w = codes(plan.warnings);
  for (const c of ['selector-unmatched', 'selector-invalid', 'declared-stale', 'declared-ahead']) assert.ok(!w.includes(c), c);
});

test('Online Store API: pending declaration of archive at 2.0.0', async () => {
  const S = load(STORE, '2.0.0');
  const T = load(STORE, '2.0.0');
  const declared = { kind: 'pending', selectors: ['POST /products/*/archive'], source: 'config' };
  const plan = await compilePlan(input([serve(S, T, { declared })]));
  const p = plan.protocols[0];
  assert.equal(p.relation, 'equal');
  assert.equal(p.operations.length, 17);

  const archive = opsOf(plan).get('POST /products/{productId}/archive');
  assert.equal(archive.decision, 'simulate');
  assert.equal(archive.decidedBy, 'declared');
  assert.equal(archive.validateAgainst, 'target');
  assert.deepEqual(archive.declared, { kind: 'pending', selector: 'POST /products/*/archive', source: 'config' });

  const others = p.operations.filter((o) => o.key !== 'POST /products/{productId}/archive');
  assert.equal(others.length, 16);
  for (const o of others) {
    assert.equal(o.decision, 'bypass', o.key);
    assert.equal(o.declared, undefined, o.key);
  }
  assert.ok(!codes(plan.warnings).includes('selector-unmatched'));
});

// ── 3. Fleet Dispatch Realtime API 1.0.0 -> 2.0.0 ────────────────────────────

test('Fleet Dispatch Realtime API 1.0.0 -> 2.0.0: message classifications', async () => {
  const S = load(FLEET, '1.0.0');
  const T = load(FLEET, '2.0.0');
  const r = classifyOperations(S, T);
  assert.equal(r.relation, 'upgrade');
  const cls = new Map(r.operations.map((o) => [o.key, o.classification]));

  assert.equal(cls.get('/driver › locationUpdate'), 'changed');
  assert.equal(cls.get('/trips/{tripId} › etaUpdated'), 'added');
  const notifications = r.operations.filter((o) => o.channel === '/notifications' || o.key.startsWith('/notifications › '));
  assert.deepEqual(notifications.map((o) => o.key).sort(), [
    '/notifications › ackNotice', '/notifications › noticeAcked', '/notifications › noticePublished',
  ]);
  for (const o of notifications) assert.equal(o.classification, 'added', o.key);
  assert.equal(cls.get('/ops/zones/{zoneId} › surgeChanged'), 'removed');
  assert.equal(cls.get('/ops/zones/{zoneId} › pricingUpdated'), 'added');

  const plan = await compilePlan(input([serve(S, T)]));
  const p = plan.protocols[0];
  assert.equal(p.supported.basePath, '/v1');
  assert.equal(p.target.basePath, '/v1');
  const ops = opsOf(plan);
  assert.equal(ops.get('/driver › locationUpdate').decision, 'simulate');
  assert.equal(ops.get('/trips/{tripId} › etaUpdated').decision, 'simulate');
  assert.equal(ops.get('/ops/zones/{zoneId} › surgeChanged').decision, 'reject');
  // Every T message appears exactly once.
  const tKeys = operationKeys(T);
  for (const key of tKeys) assert.equal(p.operations.filter((o) => o.key === key).length, 1, key);
});

// ── 4. Wallet Ledger RPC golden counts ───────────────────────────────────────

test('Wallet Ledger RPC 1.0.0/1.1.0 -> 2.0.0: golden classification counts', async () => {
  const golden = readJson('./fixtures/golden/wallet.json');
  const T = load(WALLET, '2.0.0');
  const tKeys = operationKeys(T);
  for (const from of ['1.0.0', '1.1.0']) {
    const S = load(WALLET, from);
    const expected = golden[`${from} -> 2.0.0`];
    assert.ok(expected, `golden entry for ${from}`);
    const r = classifyOperations(S, T);
    assert.equal(r.relation, expected.relation);

    // Every T operation appears exactly once; S-only operations are the removed ones.
    for (const key of tKeys) assert.equal(r.operations.filter((o) => o.key === key).length, 1, `${from}: ${key}`);
    assert.equal(new Set(r.operations.map((o) => o.key)).size, r.operations.length);
    for (const o of r.operations) assert.equal(o.inT, tKeys.includes(o.key), `${from}: ${o.key}`);

    assert.deepEqual(countsOf(r.operations), expected.counts, `${from}: counts`);
    assert.deepEqual(Object.fromEntries(r.operations.map((o) => [o.key, o.classification])), expected.operations, `${from}: table`);

    // Plausibility against the raw Designer diff: method-level added/removed entries agree.
    const diff = diffProtocols(S, T).filter((c) => c.section === 'Methods' && !c.location.includes(' › '));
    const byKind = (kind) => diff.filter((c) => c.kind === kind).map((c) => c.location).sort();
    const classified = (c) => r.operations.filter((o) => o.classification === c).map((o) => o.key).sort();
    assert.deepEqual(classified('added'), byKind('added'), `${from}: added vs diff`);
    assert.deepEqual(classified('removed'), byKind('removed'), `${from}: removed vs diff`);

    const plan = await compilePlan(input([serve(S, T)]));
    const p = plan.protocols[0];
    assert.equal(p.operations.length, r.operations.length);
    for (const o of p.operations) {
      const want = { unchanged: 'bypass', cosmetic: 'bypass', added: 'simulate', changed: 'simulate', removed: 'reject' }[o.classification];
      assert.equal(o.decision, want, `${from}: ${o.key}`);
      if (o.kind === 'method' || o.match?.rpcMethod) assert.deepEqual(o.match, { rpcMethod: o.key });
    }
  }
});

// ── 5. Server-ahead ───────────────────────────────────────────────────────────

test('Online Store API server-ahead: S 2.0.0, T 1.1.0', async () => {
  const S = load(STORE, '2.0.0');
  const T = load(STORE, '1.1.0');
  const plan = await compilePlan(input([serve(S, T)]));
  const p = plan.protocols[0];
  assert.equal(p.relation, 'server-ahead');
  const ops = opsOf(plan);
  const del = ops.get('DELETE /products/{productId}');
  assert.ok(del, 'DELETE /products/{productId} (only in T) is planned');
  assert.equal(del.decision, 'simulate');
  assert.equal(ops.get('GET /categories').decision, 'bypass');
  assert.equal(codes(plan.warnings).filter((c) => c === 'server-ahead-major').length, 1);
  // Only T operations are planned when the server is ahead.
  const tKeys = operationKeys(T);
  assert.deepEqual(p.operations.map((o) => o.key).sort(), [...tKeys].sort());

  const r = classifyOperations(S, T);
  assert.equal(r.relation, 'server-ahead');
  assert.ok(codes(r.warnings).includes('server-ahead-major'));
});

// ── 6. changeSensitivity 'impact' ─────────────────────────────────────────────

test("Online Store API 1.1.0 -> 2.0.0: changeSensitivity 'impact' narrows the changed set", async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const any = classifyOperations(S, T, { changeSensitivity: 'any' });
  const impact = classifyOperations(S, T, { changeSensitivity: 'impact' });
  const anyCls = new Map(any.operations.map((o) => [o.key, o.classification]));
  const impactCls = new Map(impact.operations.map((o) => [o.key, o.classification]));
  assert.deepEqual([...impactCls.keys()].sort(), [...anyCls.keys()].sort());

  const anyChanged = new Set([...anyCls].filter(([, c]) => c === 'changed').map(([k]) => k));
  for (const [key, c] of impactCls) {
    if (anyCls.get(key) === 'unchanged') assert.equal(c, 'unchanged', `${key} stays unchanged`);
    if (c === 'changed') assert.ok(anyChanged.has(key), `${key} changed under impact is changed under any`);
    if (anyCls.get(key) === 'added' || anyCls.get(key) === 'removed') assert.equal(c, anyCls.get(key), key);
  }
  // Every impact-changed operation carries at least one serverImpact cause.
  for (const o of impact.operations.filter((x) => x.classification === 'changed')) {
    assert.ok(o.causes.some((c) => c.serverImpact), `${o.key} has a serverImpact cause`);
  }

  const golden = readJson('./fixtures/golden/store-impact.json');
  assert.equal(golden.changeSensitivity, 'impact');
  assert.equal(impact.relation, golden.relation);
  assert.deepEqual(countsOf(impact.operations), golden.counts);
  assert.deepEqual(Object.fromEntries(impactCls), golden.operations);

  const plan = await compilePlan(input([serve(S, T)], { changeSensitivity: 'impact' }));
  assert.equal(plan.policies.changeSensitivity, 'impact');
  for (const o of plan.protocols[0].operations) assert.equal(o.classification, impactCls.get(o.key), o.key);
});
