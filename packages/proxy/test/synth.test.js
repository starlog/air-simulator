import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { synthesize, synthesizeRpc, rejectResponse } from '../src/synth.js';

const snap = JSON.parse(readFileSync(new URL('../../protocol-server/test/fixtures/designer/online-store-api@2.0.0.json', import.meta.url), 'utf8'));
const models = snap.spec.models;
const ctx = { models, protocol: 'online-store-api', policies: {} };
const op = (method, path, stubs = []) => ({
  target: snap.spec.endpoints.find((e) => e.method === method && e.path === path),
  stubs,
});
const json = (r) => JSON.parse(r.body.toString('utf8'));

test('deterministic output', () => {
  const o = op('GET', '/categories');
  const a = synthesize(o, { method: 'GET' }, ctx);
  const b = synthesize(o, { method: 'GET' }, ctx);
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, b.body);
  assert.equal(a.headers['content-type'], 'application/json');
  assert.ok(Array.isArray(json(a)));
});

test('POST /orders picks the first 2xx (201)', () => {
  const o = op('POST', '/orders');
  assert.ok(o.target, 'endpoint exists');
  const r = synthesize(o, { method: 'POST', body: {} }, ctx);
  assert.equal(r.status, Number(o.target.responses.find((x) => x.status.startsWith('2')).status));
  assert.equal(r.status, 201);
});

test('echoes productId into id for GET /products/{productId}', () => {
  const o = op('GET', '/products/{productId}');
  const r = synthesize(o, { method: 'GET', pathParams: { productId: 'prd_echo' } }, ctx);
  assert.equal(json(r).id, 'prd_echo');
});

test('does not overwrite id for POST /orders/{orderId}/payments', () => {
  const o = op('POST', '/orders/{orderId}/payments');
  assert.ok(o.target);
  const base = json(synthesize(o, { method: 'POST' }, ctx));
  const r = json(synthesize(o, { method: 'POST', pathParams: { orderId: 'ord_x' }, body: {} }, ctx));
  assert.equal(r.id, base.id);
  assert.notEqual(r.id, 'ord_x');
});

test('stub deep-merge, templates and status', () => {
  const o = op('GET', '/products/{productId}', [
    { respond: { status: 203, headers: { 'x-req': '{{request.query.k}}' }, body: { name: 'N-{{request.path.productId}}', sku: '{{uuid}}' } } },
  ]);
  const r = synthesize(o, { method: 'GET', pathParams: { productId: 'p9' }, query: { k: 'v' } }, ctx);
  const plain = json(synthesize(op('GET', '/products/{productId}'), { method: 'GET' }, ctx));
  assert.equal(r.status, 203);
  assert.equal(r.stub, 0);
  assert.equal(r.headers['x-req'], 'v');
  const b = json(r);
  assert.equal(b.name, 'N-p9');
  assert.match(b.sku, /^[0-9a-f-]{36}$/);
  assert.deepEqual(Object.keys(b), Object.keys(plain));
});

test('bodyRaw replaces body and {{seq}} increments', () => {
  const o = op('GET', '/categories', [{ respond: { bodyRaw: { n: '{{seq}}', t: '{{now}}' } } }]);
  const a = json(synthesize(o, { method: 'GET' }, ctx));
  const b = json(synthesize(o, { method: 'GET' }, ctx));
  assert.equal(Number(b.n), Number(a.n) + 1);
  assert.ok(!Number.isNaN(Date.parse(a.t)));
  assert.deepEqual(Object.keys(a), ['n', 't']);
});

test('204 returns empty body', () => {
  const o = { target: { method: 'DELETE', path: '/x', responses: [{ status: '204', schema: null }] }, stubs: [] };
  const r = synthesize(o, { method: 'DELETE' }, ctx);
  assert.equal(r.status, 204);
  assert.equal(r.body, undefined);
});

test('reject uses Error model sample', () => {
  const r = rejectResponse('rest', { rest: { status: 410 } }, { models, version: '2.0.0' });
  assert.equal(r.status, 410);
  const b = json(r);
  assert.equal(typeof b.code, 'string');
  assert.equal(typeof b.message, 'string');
  const r2 = rejectResponse('rest', { rest: { status: 410 } }, { models: [], version: '2.0.0' });
  assert.deepEqual(json(r2), { error: 'removed in 2.0.0' });
});

test('reject JSON-RPC, 405 and OPTIONS', () => {
  const r = rejectResponse('jsonrpc', { jsonrpc: { code: -32601 } }, { request: { id: 7 } });
  assert.equal(r.status, 200);
  assert.deepEqual(json(r), { jsonrpc: '2.0', id: 7, error: { code: -32601, message: 'Method not found' } });
  const m = rejectResponse('method-not-allowed', {}, { allow: ['GET', 'HEAD'] });
  assert.equal(m.status, 405);
  assert.equal(m.headers.Allow, 'GET, HEAD');
  assert.equal(rejectResponse('options', {}, { allow: ['GET'] }).status, 204);
});

test('synthesizeRpc result, rpcError and notification', () => {
  const method = { name: 'm', result: { schema: { type: 'string', example: 'ok' } } };
  assert.deepEqual(synthesizeRpc(method, { jsonrpc: '2.0', id: 1, method: 'm' }, ctx), { jsonrpc: '2.0', id: 1, result: 'ok' });
  assert.equal(synthesizeRpc(method, { jsonrpc: '2.0', method: 'm' }, ctx), null);
  const withStub = { ...method, stubs: [{ respond: { rpcError: { code: -32000, message: 'x' } } }] };
  assert.equal(synthesizeRpc(withStub, { id: 2 }, ctx).error.code, -32000);
});
