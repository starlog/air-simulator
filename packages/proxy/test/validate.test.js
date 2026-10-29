import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createValidator } from '../src/validate.js';

const snap = JSON.parse(readFileSync(new URL('../../protocol-server/test/fixtures/designer/online-store-api@2.0.0.json', import.meta.url), 'utf8'));
const v = createValidator(snap.spec.models);
const op = (method, path) => ({ key: `${method} ${path}`, target: snap.spec.endpoints.find((e) => e.method === method && e.path === path) });
const buf = (o) => Buffer.from(JSON.stringify(o));

test('missing Idempotency-Key header on POST /orders is a violation', () => {
  const o = op('POST', '/orders');
  const errs = v.validateRequest(o, { headers: {}, body: undefined });
  assert.ok(errs.some((e) => e.where === 'request' && /Idempotency-Key/.test(e.path + e.message)));
  const ok = v.validateRequest(o, { headers: { 'idempotency-key': '8f0c1f1e-3d0e-4f0e-9a52-0b7e3c1a2b4d' }, body: undefined });
  assert.ok(!ok.some((e) => /Idempotency-Key/.test(e.path)));
});

test('invalid header format is reported', () => {
  const errs = v.validateRequest(op('POST', '/orders'), { headers: { 'Idempotency-Key': 'nope' } });
  assert.ok(errs.some((e) => e.path === '/header/Idempotency-Key'));
});

test('Product with numeric price violates the 2.0.0 Money schema', () => {
  const o = op('GET', '/products/{productId}');
  const status = o.target.responses.find((r) => r.schema && r.schema.ref === 'Product').status;
  const bad = { id: 'p1', sku: 'S', name: 'N', price: 9.99 };
  const errs = v.validateResponse(o, status, 'application/json', buf(bad), {});
  assert.ok(errs.length > 0);
  assert.ok(errs.some((e) => e.where === 'response' && e.path.startsWith('/price')), JSON.stringify(errs));
});

test('truncated and non-json responses are skipped', () => {
  const o = op('GET', '/products/{productId}');
  assert.deepEqual(v.validateResponse(o, '200', 'application/json', Buffer.from('{"id"'), { truncated: true }), [{ skipped: true, reason: 'truncated' }]);
  assert.deepEqual(v.validateResponse(o, '200', 'text/plain', Buffer.from('hi'), {}), [{ skipped: true, reason: 'not-json' }]);
});

test('undefined status', () => {
  const errs = v.validateResponse(op('GET', '/products/{productId}'), 599, 'application/json', buf({}), {});
  assert.equal(errs.length, 1);
  assert.equal(errs[0].message, 'status 599 not defined');
});

test('query values are coerced to the parameter type', () => {
  const o = op('GET', '/products');
  const p = (o.target && o.target.parameters || []).find((x) => x.in === 'query' && x.schema && x.schema.type === 'integer');
  if (!p) return;
  assert.deepEqual(v.validateRequest(o, { query: { [p.name]: '5' } }).filter((e) => e.path.startsWith(`/query/${p.name}`)), []);
  assert.ok(v.validateRequest(o, { query: { [p.name]: 'abc' } }).some((e) => e.path.startsWith(`/query/${p.name}`)));
});
