import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateSpec } from 'protocol-designer/model';
import { compilePlan, normalizeBasePath, specBasePath } from '../server/compiler/plan.js';
import { compilePlan as reexported, classifyOperations } from '../server/compiler/index.js';

// ── Synthetic fixtures ────────────────────────────────────────────────────────

let seq = 0;
const snap = (type, version, spec, extra = {}) => ({
  name: extra.name ?? 'Sample',
  type,
  version,
  versionDocId: extra.versionDocId ?? `vd-${version}-${++seq}`,
  specHash: extra.specHash ?? `hash-${version}`,
  spec,
});

const restSpec = (mutate) => {
  const spec = templateSpec('rest');
  if (mutate) mutate(spec);
  return spec;
};

const endpoint = (method, path, tags = []) => ({
  id: `${method}-${path}`,
  method,
  path,
  summary: '',
  description: '',
  tags,
  auth: true,
  parameters: [],
  requestBody: null,
  responses: [{ id: `${method}-${path}-200`, status: '200', description: 'OK', schema: { type: 'object', properties: [] } }],
});

const payments = (spec) => {
  spec.endpoints.push(endpoint('GET', '/orders/{orderId}/payments', ['payments']));
  spec.endpoints.push(endpoint('POST', '/orders/{orderId}/payments', ['payments']));
};

const baseInput = (serves, extra = {}) => ({
  runId: 'run-1',
  serviceId: 'store-api',
  revision: 3,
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
    rejectResponse: { rest: { status: 410 }, jsonrpc: { code: -32601 }, wsHandshake: { status: 404 } },
    overrides: [],
    stubs: [],
    ...(extra.simulation || {}),
  },
  capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
  proxy: { decisionHeader: true, upstreamTimeout: 30000 },
  healthcheck: { http: { port: 8080, path: '/health' }, interval: 2000, timeout: 1000, retries: 3 },
  metaEndpoint: '/meta',
  systemPaths: ['/health', '/ready'],
  topology: {
    ingress: [{ port: 8080, mode: 'protocol', protocols: ['p-store'] }],
    egress: [],
    peers: { '10.0.0.5': 'store-web' },
    ctlGateway: { ip: '10.0.0.1', port: 7070 },
  },
  serves,
});

const serve = (supported, target, extra = {}) => ({
  protocolId: 'p-store',
  name: 'Online Store API',
  type: target.type,
  port: 8080,
  supported,
  target,
  ...extra,
});

const opsOf = (plan, i = 0) => new Map(plan.protocols[i].operations.map((o) => [o.key, o]));
const codes = (plan) => plan.warnings.map((w) => w.code);

// ── Document shape ────────────────────────────────────────────────────────────

test('index.js re-exports compilePlan and keeps classifyOperations', () => {
  assert.equal(reexported, compilePlan);
  assert.equal(typeof classifyOperations, 'function');
});

test('equal versions: plan document shape, bypass validated against S', async () => {
  const S = snap('rest', '1.0.0', restSpec());
  const T = snap('rest', '1.0.0', restSpec());
  const input = baseInput([serve(S, T)]);
  const plan = await compilePlan(input);

  assert.equal(plan.runId, 'run-1');
  assert.equal(plan.serviceId, 'store-api');
  assert.equal(plan.revision, 3);
  assert.equal(plan.designerVersion, '0.1.0');
  assert.equal(plan.mode, 'proxy');
  assert.ok(!Number.isNaN(Date.parse(plan.compiledAt)));
  assert.deepEqual(plan.ingress, input.topology.ingress);
  assert.deepEqual(plan.peers, input.topology.peers);
  assert.deepEqual(plan.ctlGateway, input.topology.ctlGateway);
  assert.deepEqual(plan.system.healthPaths, ['/health', '/ready']);
  assert.equal(plan.system.metaEndpoint, '/meta');
  assert.deepEqual(plan.system.health, input.healthcheck);
  assert.equal(plan.policies.addedPolicy, 'simulate');
  assert.equal(plan.policies.decisionHeader, true);
  assert.equal(plan.policies.upstreamTimeout, 30000);
  assert.equal(plan.policies.overrides, undefined);
  assert.equal(plan.policies.stubs, undefined);
  assert.deepEqual(plan.capture, input.capture);
  assert.deepEqual(plan.warnings, []);

  const p = plan.protocols[0];
  assert.equal(p.relation, 'equal');
  assert.deepEqual(p.supported, { version: '1.0.0', versionDocId: S.versionDocId, specHash: 'hash-1.0.0', basePath: '/v1' });
  assert.deepEqual(p.target, { version: '1.0.0', versionDocId: T.versionDocId, specHash: 'hash-1.0.0', basePath: '/v1' });
  assert.equal(p.wire, undefined);
  assert.equal(p.targetModels.length, 2);
  assert.equal(p.supportedModels.length, 2);
  assert.equal(p.operations.length, 3);
  for (const op of p.operations) {
    assert.equal(op.classification, 'unchanged');
    assert.equal(op.decision, 'bypass');
    assert.equal(op.decidedBy, 'classification');
    assert.equal(op.validateAgainst, 'supported');
    assert.ok(op.target && op.supported);
    assert.deepEqual(op.stubs, []);
  }
  const get = opsOf(plan).get('GET /items/{id}');
  assert.equal(get.routeKey, 'GET /items/{}');
  assert.equal(get.displayKey, 'GET /items/{id}');
  assert.equal(get.kind, 'endpoint');
  assert.equal(get.match.method, 'GET');
  assert.equal(get.match.literalSegments, 1);
  assert.ok(new RegExp(get.match.pattern).test('/items/42'));
  assert.ok(!new RegExp(get.match.pattern).test('/items'));
  assert.equal(get.target.path, '/items/{id}');
});

test('upgrade: added/changed/removed default decisions; removed keeps the S pattern', async () => {
  const S = snap('rest', '1.0.0', restSpec((s) => s.endpoints.push(endpoint('DELETE', '/legacy/{id}'))));
  const T = snap('rest', '1.1.0', restSpec((s) => {
    s.endpoints.push(endpoint('GET', '/stats'));
    s.models.find((m) => m.name === 'Error').schema.properties.push({ id: 'x', name: 'details', required: true, schema: { type: 'string' } });
  }));
  const plan = await compilePlan(baseInput([serve(S, T)]));
  const ops = opsOf(plan);
  assert.equal(plan.protocols[0].relation, 'upgrade');

  assert.equal(ops.get('GET /items').decision, 'bypass');
  assert.equal(ops.get('GET /items').decidedBy, 'classification');

  const changed = ops.get('GET /items/{id}');
  assert.equal(changed.classification, 'changed');
  assert.equal(changed.decision, 'simulate');
  assert.equal(changed.decidedBy, 'classification');
  assert.equal(changed.validateAgainst, 'target');
  assert.ok(changed.causes.length > 0);

  const added = ops.get('GET /stats');
  assert.equal(added.classification, 'added');
  assert.equal(added.decision, 'simulate');
  assert.equal(added.supported, null);
  assert.ok(added.target);

  const removed = ops.get('DELETE /legacy/{id}');
  assert.equal(removed.classification, 'removed');
  assert.equal(removed.decision, 'reject');
  assert.equal(removed.target, null);
  assert.equal(removed.supported.path, '/legacy/{id}');
  assert.ok(new RegExp(removed.match.pattern).test('/legacy/7'));
  assert.equal(removed.match.method, 'DELETE');
});

test('non-default policies are reported as decidedBy policy', async () => {
  const S = snap('rest', '1.0.0', restSpec((s) => s.endpoints.push(endpoint('DELETE', '/legacy'))));
  const T = snap('rest', '1.1.0', restSpec((s) => {
    s.endpoints.push(endpoint('GET', '/stats'));
    s.models.find((m) => m.name === 'Item').schema.properties.find((p) => p.name === 'price').schema = { type: 'string' };
  }));
  const plan = await compilePlan(baseInput([serve(S, T)], {
    simulation: { addedPolicy: 'reject', changedPolicy: 'bypass', removedPolicy: 'bypass' },
  }));
  const ops = opsOf(plan);
  assert.deepEqual([ops.get('GET /stats').decision, ops.get('GET /stats').decidedBy], ['reject', 'policy']);
  const changed = ops.get('GET /items');
  assert.deepEqual([changed.classification, changed.decision, changed.decidedBy], ['changed', 'bypass', 'policy']);
  assert.equal(changed.validateAgainst, 'supported');
  const removed = ops.get('DELETE /legacy');
  assert.deepEqual([removed.decision, removed.decidedBy, removed.validateAgainst], ['bypass', 'policy', 'supported']);
  assert.equal(plan.policies.changedPolicy, 'bypass');
});

// ── Base paths ────────────────────────────────────────────────────────────────

test('base paths: servers[0].url path part, overridable per side', async () => {
  assert.equal(specBasePath({ servers: [{ url: 'https://api.example.com/v1/' }] }), '/v1');
  assert.equal(specBasePath({ servers: [{ url: 'https://api.example.com' }] }), '');
  assert.equal(specBasePath({ servers: [{ url: '/v2/rpc' }] }), '/v2/rpc');
  assert.equal(specBasePath({ servers: [] }), '');
  assert.equal(specBasePath({}), '');
  assert.equal(normalizeBasePath('api/'), '/api');
  assert.equal(normalizeBasePath('/'), '');

  const S = snap('rest', '1.0.0', restSpec());
  const T = snap('rest', '1.1.0', restSpec((s) => { s.servers[0].url = 'https://api.example.com/v2'; }));
  let plan = await compilePlan(baseInput([serve(S, T)]));
  assert.equal(plan.protocols[0].supported.basePath, '/v1');
  assert.equal(plan.protocols[0].target.basePath, '/v2');

  plan = await compilePlan(baseInput([serve(S, T, { basePath: '/svc/', targetBasePath: '/public/v2' })]));
  assert.equal(plan.protocols[0].supported.basePath, '/svc');
  assert.equal(plan.protocols[0].target.basePath, '/public/v2');

  const noServers = snap('rest', '1.1.0', restSpec((s) => { s.servers = []; }));
  plan = await compilePlan(baseInput([serve(S, noServers)]));
  assert.equal(plan.protocols[0].target.basePath, '');
});

// ── Relations / warnings ──────────────────────────────────────────────────────

test('supported null: relation none, everything simulated', async () => {
  const T = snap('rest', '1.0.0', restSpec());
  const plan = await compilePlan(baseInput([serve(null, T)], { simulation: { addedPolicy: 'reject' } }));
  const p = plan.protocols[0];
  assert.equal(p.relation, 'none');
  assert.equal(p.supported, null);
  assert.deepEqual(p.supportedModels, []);
  for (const op of p.operations) {
    assert.equal(op.classification, 'added');
    assert.equal(op.decision, 'simulate');
    assert.equal(op.validateAgainst, 'target');
  }
});

test('target not specified: target === supported adds target-not-specified', async () => {
  const S = snap('rest', '1.0.0', restSpec());
  const plan = await compilePlan(baseInput([serve(S, S, { basePath: '/api' })]));
  assert.ok(codes(plan).includes('target-not-specified'));
  assert.equal(plan.warnings[0].protocol, 'p-store');
  const p = plan.protocols[0];
  assert.equal(p.relation, 'equal');
  assert.equal(p.target.basePath, '/api');
  assert.ok(p.operations.every((o) => o.decision === 'bypass'));
});

test('server-ahead with different majors warns server-ahead-major', async () => {
  const S = snap('rest', '2.0.0', restSpec());
  const T = snap('rest', '1.4.0', restSpec());
  const plan = await compilePlan(baseInput([serve(S, T)]));
  assert.equal(plan.protocols[0].relation, 'server-ahead');
  assert.equal(codes(plan).filter((c) => c === 'server-ahead-major').length, 1);

  const minor = await compilePlan(baseInput([serve(snap('rest', '1.5.0', restSpec()), T)]));
  assert.ok(!codes(minor).includes('server-ahead-major'));
});

// ── Declarations ──────────────────────────────────────────────────────────────

test('extra declaration with featuresVersion == T: bypass, declared, validated against T', async () => {
  const S = snap('rest', '1.0.0', restSpec());
  const T = snap('rest', '1.1.0', restSpec(payments));
  const declared = { kind: 'extra', selectors: ['POST /orders/*/payments', 'tag:payments', 'GET /nothing'], featuresVersion: '1.1.0', source: 'label' };
  const plan = await compilePlan(baseInput([serve(S, T, { declared })]));
  const ops = opsOf(plan);

  const post = ops.get('POST /orders/{orderId}/payments');
  assert.equal(post.classification, 'added');
  assert.equal(post.decision, 'bypass');
  assert.equal(post.decidedBy, 'declared');
  assert.equal(post.validateAgainst, 'target');
  assert.deepEqual(post.declared, { kind: 'extra', selector: 'POST /orders/*/payments', source: 'label', featuresVersion: '1.1.0' });

  const get = ops.get('GET /orders/{orderId}/payments');
  assert.equal(get.decision, 'bypass');
  assert.equal(get.declared.selector, 'tag:payments');

  assert.equal(ops.get('GET /items').declared, undefined);
  assert.equal(ops.get('GET /items').decidedBy, 'classification');

  const unmatched = plan.warnings.filter((w) => w.code === 'selector-unmatched');
  assert.equal(unmatched.length, 1);
  assert.equal(unmatched[0].selector, 'GET /nothing');
  assert.ok(!codes(plan).includes('declared-stale'));
  assert.ok(!codes(plan).includes('declared-ahead'));
});

test('extra declaration with declaredBasePath is recorded on the operation', async () => {
  const S = snap('rest', '1.0.0', restSpec());
  const T = snap('rest', '1.1.0', restSpec(payments));
  const declared = { kind: 'extra', selectors: ['tag:payments'], featuresVersion: '1.1.0', source: 'config', declaredBasePath: '/v2/' };
  const plan = await compilePlan(baseInput([serve(S, T, { declared })]));
  assert.equal(opsOf(plan).get('GET /orders/{orderId}/payments').declared.basePath, '/v2');
});

test('extra declaration with featuresVersion < T: stale operations keep changedPolicy', async () => {
  const S = snap('rest', '1.0.0', restSpec());
  const V = snap('rest', '1.1.0', restSpec(payments));
  const T = snap('rest', '1.2.0', restSpec((s) => {
    payments(s);
    const post = s.endpoints.find((e) => e.method === 'POST' && e.path === '/orders/{orderId}/payments');
    post.parameters.push({ id: 'k', name: 'idempotencyKey', in: 'header', required: true, description: '', schema: { type: 'string' } });
  }));
  const declared = { kind: 'extra', selectors: ['tag:payments'], featuresVersion: '1.1.0', featuresSnapshot: V, source: 'label' };
  const plan = await compilePlan(baseInput([serve(S, T, { declared })]));
  const ops = opsOf(plan);

  const post = ops.get('POST /orders/{orderId}/payments');
  assert.equal(post.classification, 'changed');
  assert.equal(post.decision, 'simulate');
  assert.equal(post.decidedBy, 'declared');
  assert.equal(post.declared.stale, true);
  assert.ok(post.causes.length > 0);

  const get = ops.get('GET /orders/{orderId}/payments');
  assert.equal(get.decision, 'bypass');
  assert.equal(get.decidedBy, 'declared');
  assert.equal(get.validateAgainst, 'target');

  const stale = plan.warnings.filter((w) => w.code === 'declared-stale');
  assert.equal(stale.length, 1);
  assert.equal(stale[0].operation, 'POST /orders/{orderId}/payments');

  // A stale declaration honours a non-default changedPolicy.
  const bypassPlan = await compilePlan(baseInput([serve(S, T, { declared })], { simulation: { changedPolicy: 'bypass' } }));
  assert.equal(opsOf(bypassPlan).get('POST /orders/{orderId}/payments').decision, 'bypass');
});

test('extra declaration with featuresVersion > T: bypass + declared-ahead', async () => {
  const S = snap('rest', '1.0.0', restSpec());
  const T = snap('rest', '1.1.0', restSpec(payments));
  const declared = { kind: 'extra', selectors: ['tag:payments'], featuresVersion: '1.3.0', source: 'endpoint' };
  const plan = await compilePlan(baseInput([serve(S, T, { declared })]));
  const ops = opsOf(plan);
  for (const key of ['GET /orders/{orderId}/payments', 'POST /orders/{orderId}/payments']) {
    assert.equal(ops.get(key).decision, 'bypass');
    assert.equal(ops.get(key).decidedBy, 'declared');
    assert.equal(ops.get(key).validateAgainst, 'target');
  }
  assert.equal(codes(plan).filter((c) => c === 'declared-ahead').length, 1);
});

test('pending declaration: matching operations of the declared version get pendingPolicy', async () => {
  const V = snap('rest', '1.1.0', restSpec(payments));
  const T = snap('rest', '1.1.0', restSpec(payments));
  const declared = { kind: 'pending', selectors: ['tag:payments', 'DELETE /gone'], source: 'config' };
  let plan = await compilePlan(baseInput([serve(V, T, { declared })]));
  let ops = opsOf(plan);
  const post = ops.get('POST /orders/{orderId}/payments');
  assert.equal(post.classification, 'unchanged');
  assert.equal(post.decision, 'simulate');
  assert.equal(post.decidedBy, 'declared');
  assert.equal(post.validateAgainst, 'target');
  assert.deepEqual(post.declared, { kind: 'pending', selector: 'tag:payments', source: 'config' });
  assert.equal(ops.get('GET /items').decision, 'bypass');
  assert.equal(plan.warnings.filter((w) => w.code === 'selector-unmatched').map((w) => w.selector).join(), 'DELETE /gone');

  plan = await compilePlan(baseInput([serve(V, T, { declared })], { simulation: { pendingPolicy: 'reject' } }));
  ops = opsOf(plan);
  assert.equal(ops.get('GET /orders/{orderId}/payments').decision, 'reject');
  assert.equal(ops.get('GET /orders/{orderId}/payments').decidedBy, 'declared');
});

test('pending selectors only match operations of the declared version', async () => {
  const V = snap('rest', '1.0.0', restSpec());
  const T = snap('rest', '1.1.0', restSpec(payments));
  const declared = { kind: 'pending', selectors: ['tag:payments'], source: 'config' };
  const plan = await compilePlan(baseInput([serve(V, T, { declared })]));
  assert.ok(codes(plan).includes('selector-unmatched'));
  const post = opsOf(plan).get('POST /orders/{orderId}/payments');
  assert.equal(post.decidedBy, 'classification');
  assert.equal(post.decision, 'simulate');
});

test('invalid selectors produce selector-invalid warnings', async () => {
  const S = snap('rest', '1.0.0', restSpec());
  const T = snap('rest', '1.1.0', restSpec(payments));
  const declared = { kind: 'extra', selectors: ['tag:', 'tag:payments'], featuresVersion: '1.1.0', source: 'config' };
  const plan = await compilePlan(baseInput([serve(S, T, { declared })]));
  assert.ok(codes(plan).includes('selector-invalid'));
  assert.equal(opsOf(plan).get('GET /orders/{orderId}/payments').decision, 'bypass');
});

// ── Overrides and stubs ───────────────────────────────────────────────────────

test('overrides are applied last and recorded as decidedBy override', async () => {
  const S = snap('rest', '1.0.0', restSpec());
  const T = snap('rest', '1.1.0', restSpec(payments));
  const declared = { kind: 'extra', selectors: ['tag:payments'], featuresVersion: '1.1.0', source: 'label' };
  const plan = await compilePlan(baseInput([serve(S, T, { declared })], {
    simulation: {
      overrides: [
        { operation: 'GET /items', decision: 'simulate' },
        { operation: 'POST /orders/{orderId}/payments', decision: 'reject' },
        { operation: 'POST /items', decision: 'reject', protocol: 'Other API' },
        { operation: 'GET /missing', decision: 'bypass', protocol: 'p-store' },
      ],
    },
  }));
  const ops = opsOf(plan);
  assert.deepEqual([ops.get('GET /items').decision, ops.get('GET /items').decidedBy], ['simulate', 'override']);
  assert.equal(ops.get('GET /items').validateAgainst, 'target');
  const post = ops.get('POST /orders/{orderId}/payments');
  assert.deepEqual([post.decision, post.decidedBy], ['reject', 'override']);
  assert.equal(post.declared.kind, 'extra');
  assert.deepEqual([ops.get('POST /items').decision, ops.get('POST /items').decidedBy], ['bypass', 'classification']);
  assert.ok(codes(plan).includes('override-unmatched'));
});

test('override to bypass on an added operation validates against T', async () => {
  const S = snap('rest', '1.0.0', restSpec());
  const T = snap('rest', '1.1.0', restSpec(payments));
  const plan = await compilePlan(baseInput([serve(S, T)], {
    simulation: { overrides: [{ operation: 'GET /orders/{orderId}/payments', decision: 'bypass', protocol: 'Online Store API' }] },
  }));
  const get = opsOf(plan).get('GET /orders/{orderId}/payments');
  assert.deepEqual([get.decision, get.decidedBy, get.validateAgainst], ['bypass', 'override', 'target']);
});

test('stubs are attached to matching operations of the protocol', async () => {
  const S = snap('rest', '1.0.0', restSpec());
  const T = snap('rest', '1.1.0', restSpec(payments));
  const stub = { operation: 'POST /orders/{orderId}/payments', respond: { status: 201, body: { status: 'succeeded' } } };
  const other = { operation: 'GET /items', protocol: 'Other API', respond: { status: 500 } };
  const plan = await compilePlan(baseInput([serve(S, T)], { simulation: { stubs: [stub, other] } }));
  const ops = opsOf(plan);
  assert.deepEqual(ops.get('POST /orders/{orderId}/payments').stubs, [stub]);
  assert.deepEqual(ops.get('GET /items').stubs, []);
});

// ── JSON-RPC and WebSocket ────────────────────────────────────────────────────

test('JSON-RPC: rpcMethod match and ns: declarations', async () => {
  const S = snap('jsonrpc', '1.0.0', templateSpec('jsonrpc'));
  const T = snap('jsonrpc', '1.1.0', (() => {
    const spec = templateSpec('jsonrpc');
    spec.methods.push({ id: 'tr', name: 'transfer.create', summary: '', description: '', notification: false, params: [], result: { name: 'ok', description: '', schema: { type: 'boolean' } }, errors: [] });
    return spec;
  })());
  const declared = { kind: 'extra', selectors: ['ns:transfer'], featuresVersion: '1.1.0', source: 'env' };
  const plan = await compilePlan(baseInput([serve(S, T, { protocolId: 'p-ledger', name: 'Wallet Ledger RPC', declared })]));
  const p = plan.protocols[0];
  assert.equal(p.target.basePath, '/rpc');
  const op = p.operations.find((o) => o.key === 'transfer.create');
  assert.deepEqual(op.match, { rpcMethod: 'transfer.create' });
  assert.deepEqual([op.decision, op.decidedBy, op.validateAgainst], ['bypass', 'declared', 'target']);
  assert.equal(op.target.name, 'transfer.create');
});

test('WebSocket: wire settings, message match and channel: declarations', async () => {
  const S = snap('websocket', '1.0.0', templateSpec('websocket'));
  const T = snap('websocket', '1.1.0', (() => {
    const spec = templateSpec('websocket');
    spec.channels.push({ id: 'n', address: '/notifications', description: '', messages: [
      { id: 'np', name: 'noticePublished', direction: 'server', summary: '', reply: '', payload: { type: 'object', properties: [] } },
    ] });
    return spec;
  })());
  const declared = { kind: 'extra', selectors: ['channel:/notifications'], featuresVersion: '1.1.0', source: 'config' };
  const plan = await compilePlan(baseInput([serve(S, T, { protocolId: 'p-fleet', name: 'Fleet', declared })]));
  const p = plan.protocols[0];
  assert.deepEqual(p.wire, { envelope: 'typed', typeField: 'type', dataField: 'data' });
  assert.equal(p.target.basePath, '');

  const send = p.operations.find((o) => o.key === '/rooms/{roomId} › sendMessage');
  assert.equal(send.direction, 'client');
  assert.equal(send.match.channel, '/rooms/{roomId}');
  assert.equal(send.match.message, 'sendMessage');
  assert.equal(send.match.direction, 'client');
  assert.ok(new RegExp(send.match.pattern).test('/rooms/abc'));
  assert.equal(send.target.name, 'sendMessage');
  assert.equal(send.decision, 'bypass');

  const notice = p.operations.find((o) => o.key === '/notifications › noticePublished');
  assert.equal(notice.classification, 'added');
  assert.deepEqual([notice.decision, notice.decidedBy], ['bypass', 'declared']);
});
