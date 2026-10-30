// M3 Plan Compiler additions (docs/m3-contracts.md §P) on the real Designer sample protocols
// (test/fixtures/designer): adapt, scope, latency/faults, stub match, M3 policies and capture.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compilePlan } from '../server/compiler/index.js';
// Relative import: worktrees resolve workspace packages to the main checkout.
import { parseConfig } from '../../shared/src/config-schema.js';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const INDEX = readJson('./fixtures/designer/index.json');

function load(name, version) {
  const entry = INDEX.find((e) => e.name === name && e.version === version);
  assert.ok(entry, `fixture ${name}@${version} is listed in index.json`);
  const doc = readJson(`./fixtures/designer/${entry.file}`);
  return { ...doc, versionDocId: `vd-${doc.protocolId}-${doc.version}`, specHash: `hash-${doc.protocolId}-${doc.version}` };
}

const STORE = 'Online Store API';
const FLEET = 'Fleet Dispatch Realtime API';
const WALLET = 'Wallet Ledger RPC';

const serve = (S, T, extra = {}) => ({
  protocolId: T.protocolId, name: T.name, type: T.type, port: 8080, supported: S, target: T, ...extra,
});

const input = (serves, simulation = {}, extra = {}) => ({
  runId: 'run-m3',
  serviceId: 'svc',
  revision: 1,
  simulation: { overrides: [], stubs: [], ...simulation },
  capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
  proxy: { decisionHeader: true, upstreamTimeout: 30000 },
  topology: { ingress: [{ port: 8080, mode: 'protocol', protocols: serves.map((s) => s.protocolId) }], egress: [], peers: {}, ctlGateway: null },
  serves,
  ...extra,
});

const opsOf = (plan, i = 0) => new Map(plan.protocols[i].operations.map((o) => [o.key, o]));
const keysWhere = (plan, pred, i = 0) => plan.protocols[i].operations.filter(pred).map((o) => o.key).sort();
const codes = (plan) => plan.warnings.map((w) => w.code);

const STORE_CHANGED = [
  'GET /products', 'POST /products', 'GET /products/{productId}', 'PUT /products/{productId}',
  'POST /customers', 'GET /customers/{customerId}', 'PATCH /customers/{customerId}',
  'GET /orders', 'POST /orders', 'GET /orders/{orderId}', 'POST /orders/{orderId}/cancel',
].sort();

// ── §P1 adapt ─────────────────────────────────────────────────────────────────

test('adapt: Online Store API 1.1.0 -> 2.0.0 adapts changed operations only', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const plan = await compilePlan(input([serve(S, T)], { changedPolicy: 'adapt' }));
  assert.equal(plan.policies.changedPolicy, 'adapt');

  assert.deepEqual(keysWhere(plan, (o) => o.decision === 'adapt'), STORE_CHANGED);
  assert.deepEqual(keysWhere(plan, (o) => o.classification === 'changed'), STORE_CHANGED);
  const ops = opsOf(plan);
  for (const key of STORE_CHANGED) {
    const op = ops.get(key);
    assert.equal(op.decidedBy, 'policy', key);
    assert.equal(op.validateAgainst, 'target', key);
    assert.ok(op.target && op.supported, `${key} has both T and S spec objects`);
  }
  // Other classifications keep their policies.
  assert.equal(ops.get('GET /categories').decision, 'bypass');
  assert.equal(ops.get('POST /orders/{orderId}/payments').decision, 'simulate');
  assert.equal(ops.get('DELETE /products/{productId}').decision, 'reject');
  assert.ok(!codes(plan).includes('adapt-unsupported'));
});

test('adapt: JSON-RPC changed methods adapt; without S nothing adapts', async () => {
  const S = load(WALLET, '1.1.0');
  const T = load(WALLET, '2.0.0');
  const plan = await compilePlan(input([serve(S, T)], { changedPolicy: 'adapt' }));
  const changed = keysWhere(plan, (o) => o.classification === 'changed');
  assert.ok(changed.length > 0, 'wallet 1.1.0 -> 2.0.0 has changed methods');
  assert.deepEqual(keysWhere(plan, (o) => o.decision === 'adapt'), changed);

  const virtual = await compilePlan(input([serve(null, T)], { changedPolicy: 'adapt' }));
  assert.deepEqual(keysWhere(virtual, (o) => o.decision === 'adapt'), []);
});

test('adapt: WebSocket operations never adapt (changed messages fall back to simulate)', async () => {
  const S = load(FLEET, '1.0.0');
  const T = load(FLEET, '2.0.0');
  const plan = await compilePlan(input([serve(S, T)], { changedPolicy: 'adapt', triggers: [] }));
  const ops = plan.protocols[0].operations;
  assert.ok(ops.some((o) => o.classification === 'changed'), 'fleet 1.0.0 -> 2.0.0 has changed messages');
  assert.equal(ops.filter((o) => o.decision === 'adapt').length, 0);
  for (const o of ops.filter((x) => x.classification === 'changed')) {
    assert.equal(o.decision, 'simulate', o.key);
    assert.equal(o.decidedBy, 'classification', o.key);
  }
  assert.ok(codes(plan).includes('adapt-unsupported'));
});

// ── §P2 scope ─────────────────────────────────────────────────────────────────

test('scope split: catalog vs order services get disjoint operations and outOfScope lists', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const catalogScope = { include: ['tag:Catalog', 'tag:Reviews'] };
  const orderScope = { include: ['tag:Orders', 'tag:Payments', 'tag:Customers'] };
  const full = await compilePlan(input([serve(S, T)]));
  const catalog = await compilePlan(input([serve(S, T, { scope: catalogScope })], { overrides: [{ operation: 'tag:Orders', decision: 'reject' }] }));
  const order = await compilePlan(input([serve(S, T, { scope: orderScope })]));

  const allKeys = full.protocols[0].operations.map((o) => o.key).sort();
  const cKeys = catalog.protocols[0].operations.map((o) => o.key).sort();
  const oKeys = order.protocols[0].operations.map((o) => o.key).sort();
  assert.equal(allKeys.length, 18);

  // Tags come from the fixture (T first, S for removed operations).
  const tagOf = new Map();
  for (const e of S.spec.endpoints) tagOf.set(`${e.method.toUpperCase()} ${e.path}`, e.tags[0]);
  for (const e of T.spec.endpoints) tagOf.set(`${e.method.toUpperCase()} ${e.path}`, e.tags[0]);
  assert.deepEqual(cKeys, allKeys.filter((k) => ['Catalog', 'Reviews'].includes(tagOf.get(k))));
  assert.deepEqual(oKeys, allKeys.filter((k) => ['Orders', 'Payments', 'Customers'].includes(tagOf.get(k))));
  assert.ok(cKeys.includes('DELETE /products/{productId}'), 'removed S-only operations are scoped by their S tags');

  // Disjoint and complete.
  assert.equal(cKeys.filter((k) => oKeys.includes(k)).length, 0);
  assert.deepEqual([...cKeys, ...oKeys].sort(), allKeys);

  const cScope = catalog.protocols[0].scope;
  const oScope = order.protocols[0].scope;
  assert.deepEqual(cScope.include, catalogScope.include);
  assert.deepEqual(cScope.exclude, []);
  assert.deepEqual([...cScope.outOfScope].sort(), oKeys);
  assert.deepEqual([...oScope.outOfScope].sort(), cKeys);
  assert.equal(full.protocols[0].scope, undefined, 'no scope block when serves[].scope is not set');

  // Overrides apply only to in-scope operations (tag:Orders is out of scope for catalog).
  assert.ok(catalog.protocols[0].operations.every((o) => o.decidedBy !== 'override'));
  // Decisions of in-scope operations are unchanged.
  const fullOps = opsOf(full);
  for (const o of order.protocols[0].operations) assert.equal(o.decision, fullOps.get(o.key).decision, o.key);
});

test('scope: exclude removes operations; unmatched and invalid selectors warn', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const plan = await compilePlan(input([serve(S, T, {
    scope: { include: ['tag:Orders', 'tag:Nope', 'bogus*'], exclude: ['POST /orders/{orderId}/cancel'] },
  })]));
  const p = plan.protocols[0];
  assert.deepEqual(p.operations.map((o) => o.key).sort(), ['GET /orders', 'GET /orders/{orderId}', 'POST /orders'].sort());
  assert.ok(p.scope.outOfScope.includes('POST /orders/{orderId}/cancel'));
  assert.equal(p.scope.outOfScope.length, 15);
  const w = codes(plan);
  assert.ok(w.includes('scope-selector-unmatched'));
  assert.ok(w.includes('scope-selector-invalid'));
});

test('scope: declarations apply only to in-scope operations', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const plan = await compilePlan(input([serve(S, T, {
    scope: { include: ['tag:Catalog'] },
    declared: { kind: 'extra', selectors: ['tag:Catalog', 'tag:Orders'], featuresVersion: '2.0.0' },
  })]));
  const ops = plan.protocols[0].operations;
  assert.ok(ops.filter((o) => o.declared).length > 0);
  assert.ok(ops.every((o) => o.declared && o.decision === 'bypass' || o.classification === 'removed'));
  assert.ok(plan.warnings.some((w) => w.code === 'selector-unmatched' && w.selector === 'tag:Orders'));
});

// ── §P1 latency / faults ──────────────────────────────────────────────────────

test('latency/faults: operationSettings override the service level per field', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const plan = await compilePlan(input([serve(S, T)], {
    latency: { fixedMs: 50 },
    faults: { rate: 0.1, status: 502 },
    operationSettings: [
      { operation: 'POST /orders', latency: { minMs: 100, maxMs: 300 } },
      { operation: 'tag:Orders', faults: { rate: 0.5 }, latency: { fixedMs: 999 } },
      { operation: 'GET /categories', protocol: T.name, faults: { rate: 1, rpcError: { code: -1, message: 'x' } } },
    ],
  }));
  assert.equal(plan.policies.latency, undefined);
  assert.equal(plan.policies.faults, undefined);
  assert.equal(plan.policies.operationSettings, undefined);
  const ops = opsOf(plan);
  // First matching entry wins per field; faults fall to the next matching entry.
  assert.deepEqual(ops.get('POST /orders').latency, { minMs: 100, maxMs: 300 });
  assert.deepEqual(ops.get('POST /orders').faults, { rate: 0.5, status: 503, rpcError: { code: -32000, message: 'injected fault' } });
  assert.deepEqual(ops.get('GET /orders').latency, { fixedMs: 999 });
  // Service level.
  assert.deepEqual(ops.get('GET /products').latency, { fixedMs: 50 });
  assert.deepEqual(ops.get('GET /products').faults, { rate: 0.1, status: 502, rpcError: { code: -32000, message: 'injected fault' } });
  assert.deepEqual(ops.get('GET /categories').latency, { fixedMs: 50 });
  assert.deepEqual(ops.get('GET /categories').faults, { rate: 1, status: 503, rpcError: { code: -1, message: 'x' } });
  // Not shared between operations.
  assert.notEqual(ops.get('GET /products').latency, ops.get('PUT /products/{productId}').latency);
});

test('latency/faults: absent unless configured; unmatched protocol-bound settings warn', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const plain = await compilePlan(input([serve(S, T)]));
  for (const o of plain.protocols[0].operations) {
    assert.equal(o.latency, undefined, o.key);
    assert.equal(o.faults, undefined, o.key);
  }
  const plan = await compilePlan(input([serve(S, T)], {
    operationSettings: [
      { operation: 'GET /nope', protocol: T.name, latency: { fixedMs: 1 } },
      { operation: 'account.get', faults: { rate: 1 } },
    ],
  }));
  assert.ok(plan.protocols[0].operations.every((o) => o.latency === undefined && o.faults === undefined));
  const w = plan.warnings.filter((x) => x.code === 'operation-setting-unmatched');
  assert.equal(w.length, 1);
  assert.equal(w[0].operation, 'GET /nope');
});

test('latency/faults: JSON-RPC methods and settings from a parsed config', async () => {
  const S = load(WALLET, '1.1.0');
  const T = load(WALLET, '2.0.0');
  const parsed = parseConfig({
    apiVersion: 'airsim/v1',
    name: 'm3',
    services: [{
      id: 'wallet',
      image: 'wallet:1',
      serves: [{ protocol: WALLET, port: 8080 }],
      simulation: {
        latency: { fixedMs: '20ms' },
        operationSettings: [{ operation: 'account.get', latency: { minMs: '1s', maxMs: '2s' }, faults: { rate: 0.25 } }],
      },
    }],
  });
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  const svc = parsed.config.services[0];
  const plan = await compilePlan(input([serve(S, T)], svc.simulation, { capture: svc.capture }));
  const ops = opsOf(plan);
  assert.deepEqual(ops.get('account.get').latency, { minMs: 1000, maxMs: 2000 });
  assert.deepEqual(ops.get('account.get').faults, { rate: 0.25, status: 503, rpcError: { code: -32000, message: 'injected fault' } });
  assert.deepEqual(ops.get('transfer.get').latency, { fixedMs: 20 });
  assert.equal(ops.get('transfer.get').faults, undefined);
});

// ── stubs keep match ──────────────────────────────────────────────────────────

test('stubs: match is passed through in configuration order', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const stubs = [
    { operation: 'GET /orders/{orderId}', match: { headers: { 'X-Tenant': 'a' }, query: { expand: 'true' }, body: { '$.id': 'o1' } }, respond: { status: 200, body: { id: 'o1' } } },
    { operation: 'GET /orders/{orderId}', respond: { status: 404 } },
    { operation: 'account.get', respond: { status: 200 } },
  ];
  const plan = await compilePlan(input([serve(S, T)], { stubs }));
  const op = opsOf(plan).get('GET /orders/{orderId}');
  assert.deepEqual(op.stubs, stubs.slice(0, 2));
  assert.deepEqual(op.stubs[0].match, stubs[0].match);
  assert.equal(op.stubs[1].match, undefined);
  assert.equal(plan.policies.stubs, undefined);
});

// ── §P3 policies / §P4 capture ────────────────────────────────────────────────

test('policies: M3 defaults and configured values', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const def = await compilePlan(input([serve(S, T)]));
  assert.equal(def.policies.enforceAuth, false);
  assert.equal(def.policies.scopePolicy, 'reject');
  assert.equal(def.policies.stateful, false);
  assert.equal(def.policies.validateRequests, 'log');

  const set = await compilePlan(input([serve(S, T)], {
    enforceAuth: true, scopePolicy: 'unknown', stateful: true, validateRequests: 'enforce',
  }));
  assert.equal(set.policies.enforceAuth, true);
  assert.equal(set.policies.scopePolicy, 'unknown');
  assert.equal(set.policies.stateful, true);
  assert.equal(set.policies.validateRequests, 'enforce');
});

test('capture: M3 keys from a parsed config, defaults when omitted, verbatim when set', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const parsed = parseConfig({
    apiVersion: 'airsim/v1', name: 'm3',
    services: [{ id: 'shop', image: 'shop:1', serves: [{ protocol: STORE, port: 8080 }] }],
  });
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  const fromConfig = await compilePlan(input([serve(S, T)], {}, { capture: parsed.config.services[0].capture }));
  assert.equal(fromConfig.capture.bodySampleRate, 1);
  assert.equal(fromConfig.capture.fullBody, false);
  assert.equal(fromConfig.capture.fullBodyMaxBytes, 10485760);

  const omitted = await compilePlan({ ...input([serve(S, T)]), capture: undefined });
  // M4 §P adds the loadSampleRate default (0.01) to the omitted-capture defaults.
  assert.deepEqual(omitted.capture, { bodySampleRate: 1, fullBody: false, fullBodyMaxBytes: 10485760, loadSampleRate: 0.01 });

  const capture = { maxBodyBytes: 1024, redact: [], redactDefaults: true, bodySampleRate: 0.2, fullBody: true, fullBodyMaxBytes: 2048 };
  const set = await compilePlan(input([serve(S, T)], {}, { capture }));
  assert.deepEqual(set.capture, capture);
});

test('capture: tcp ingress listeners carry capture { payload, maxBytesPerDirection }', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const ingress = [
    { port: 8080, mode: 'protocol', protocols: [T.protocolId] },
    { port: 5432, mode: 'tcp' },
    { port: 6379, mode: 'tcp' },
  ];
  const plan = await compilePlan(input([serve(S, T)], {}, {
    topology: { ingress, egress: [], peers: {}, ctlGateway: null },
    tcpServes: [
      { protocol: STORE, port: 8080 },
      { protocol: 'tcp', port: 5432, capture: { payload: true, maxBytesPerDirection: 1024 } },
      { protocol: 'tcp', port: 6379 },
    ],
  }));
  assert.deepEqual(plan.ingress[0], ingress[0]);
  assert.equal(plan.ingress[0].capture, undefined);
  assert.deepEqual(plan.ingress[1], { port: 5432, mode: 'tcp', capture: { payload: true, maxBytesPerDirection: 1024, decoder: null } });
  assert.deepEqual(plan.ingress[2], { port: 6379, mode: 'tcp', capture: { payload: false, maxBytesPerDirection: 65536, decoder: null } });
  assert.equal(ingress[1].capture, undefined, 'topology input is not mutated');
});

// ── Unchanged behaviour ───────────────────────────────────────────────────────

test('revision/system/topology handling is unchanged', async () => {
  const S = load(STORE, '1.1.0');
  const T = load(STORE, '2.0.0');
  const plan = await compilePlan({
    ...input([serve(S, T)]),
    revision: 3,
    healthcheck: { http: { port: 8080, path: '/health' } },
    systemPaths: ['/metrics'],
    metaEndpoint: '/.well-known/air',
  });
  assert.equal(plan.revision, 3);
  assert.deepEqual(plan.system.healthPaths, ['/metrics', '/health']);
  assert.equal(plan.system.metaEndpoint, '/.well-known/air');
  assert.equal(plan.system.dnsStub, undefined, 'dnsStub is filled by the controller');
  assert.deepEqual(plan.egress, []);
  assert.deepEqual(plan.peers, {});
});
