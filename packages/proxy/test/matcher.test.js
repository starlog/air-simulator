import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMatcher } from '../src/matcher.js';

function op(method, path, decision, classification, extra = {}) {
  const pattern = '^' + path.replace(/\{[^}]+\}/g, '([^/]+)') + '$';
  return {
    key: `${method} ${path}`,
    classification,
    decision,
    decidedBy: 'classification',
    match: { method, pattern, literalSegments: path.split('/').filter((s) => s && !s.startsWith('{')).length },
    ...extra,
  };
}

function makePlan(overrides = {}) {
  return {
    system: { healthPaths: ['/health'], probes: [] },
    protocols: [
      {
        protocolId: 'store',
        type: 'rest',
        supported: { basePath: '/v1' },
        target: { basePath: '/v2' },
        operations: [
          op('GET', '/categories', 'bypass', 'unchanged'),
          op('GET', '/products/{productId}', 'simulate', 'changed'),
          op('DELETE', '/products/{productId}', 'reject', 'removed'),
          op('GET', '/products/featured', 'simulate', 'added'),
          op('POST', '/orders/{orderId}/payments', 'simulate', 'added'),
        ],
      },
    ],
    policies: { unknownPolicy: 'reject', legacyPathPolicy: 'bypass' },
    ...overrides,
  };
}

test('system paths pass through', () => {
  const m = createMatcher(makePlan());
  assert.deepEqual(m.matchRest('GET', '/health'), { decision: 'passthrough', system: true });
});

test('target bypass rewrites to S base path', () => {
  const r = createMatcher(makePlan()).matchRest('GET', '/v2/categories?x=1');
  assert.equal(r.decision, 'bypass');
  assert.equal(r.mode, 'target');
  assert.equal(r.rewritePath, '/v1/categories?x=1');
});

test('simulate with params', () => {
  const r = createMatcher(makePlan()).matchRest('GET', '/v2/products/p1');
  assert.equal(r.decision, 'simulate');
  assert.deepEqual(r.params, { productId: 'p1' });
  const p = createMatcher(makePlan()).matchRest('POST', '/v2/orders/o9/payments');
  assert.deepEqual(p.params, { orderId: 'o9' });
});

test('literal segments take precedence', () => {
  const r = createMatcher(makePlan()).matchRest('GET', '/v2/products/featured');
  assert.equal(r.operation.key, 'GET /products/featured');
});

test('removed operation matches and rejects', () => {
  const r = createMatcher(makePlan()).matchRest('DELETE', '/v2/products/p1');
  assert.equal(r.decision, 'reject');
  assert.equal(r.classification, 'removed');
});

test('legacy path with bypass policy forwards unchanged', () => {
  const r = createMatcher(makePlan()).matchRest('GET', '/v1/categories');
  assert.equal(r.mode, 'legacy');
  assert.equal(r.decision, 'bypass');
  assert.equal(r.legacyPath, true);
  assert.equal(r.rewritePath, '/v1/categories');
});

test('legacy path with reject policy rejects', () => {
  const plan = makePlan();
  plan.policies.legacyPathPolicy = 'reject';
  const r = createMatcher(plan).matchRest('GET', '/v1/categories');
  assert.equal(r.decision, 'reject');
  assert.equal(r.legacyPath, true);
});

test('equal base paths are always target', () => {
  const plan = makePlan();
  plan.protocols[0].supported.basePath = '/v2';
  const r = createMatcher(plan).matchRest('GET', '/v2/categories');
  assert.equal(r.mode, 'target');
});

test('unknown base path and unknown operation use unknownPolicy', () => {
  const m = createMatcher(makePlan());
  const a = m.matchRest('GET', '/other/categories');
  assert.equal(a.decision, 'reject');
  assert.equal(a.classification, 'unknown');
  assert.equal(a.reason, 'unknown-operation');
  const b = m.matchRest('GET', '/v2/nothing');
  assert.equal(b.reason, 'unknown-operation');
  const plan = makePlan();
  plan.policies.unknownPolicy = 'bypass';
  assert.equal(createMatcher(plan).matchRest('GET', '/zzz').decision, 'bypass');
});

test('PATCH on known path gives 405 with Allow', () => {
  const r = createMatcher(makePlan()).matchRest('PATCH', '/v2/categories');
  assert.equal(r.decision, 'reject');
  assert.equal(r.reason, 'method-not-allowed');
  assert.equal(r.classification, 'unknown');
  assert.equal(r.status, 405);
  assert.ok(r.allow.includes('GET'));
});

test('OPTIONS forwards when a bypass operation exists', () => {
  const r = createMatcher(makePlan()).matchRest('OPTIONS', '/v2/categories');
  assert.equal(r.decision, 'bypass');
  assert.equal(r.options, true);
});

test('OPTIONS synthesizes 204 with T methods otherwise', () => {
  const r = createMatcher(makePlan()).matchRest('OPTIONS', '/v2/products/p1');
  assert.equal(r.status, 204);
  assert.equal(r.options, true);
  assert.ok(r.allow.includes('GET'));
  assert.ok(!r.allow.includes('DELETE'));
});

test('HEAD follows GET decision with headOnly', () => {
  const r = createMatcher(makePlan()).matchRest('HEAD', '/v2/products/p1');
  assert.equal(r.decision, 'simulate');
  assert.equal(r.headOnly, true);
  assert.equal(r.operation.key, 'GET /products/{productId}');
});
