import { test } from 'node:test';
import assert from 'node:assert/strict';
import { restKey, restRouteKey, wsKey, wsRouteKey, pathPattern, compileSelector } from '../src/opkey.js';

test('rest keys', () => {
  assert.equal(restKey('get', '/products/{productId}'), 'GET /products/{productId}');
  assert.equal(restKey('GET', '/products/:id'), 'GET /products/{id}');
  assert.equal(restRouteKey('GET', '/products/{productId}'), 'GET /products/{}');
});

test('ws keys', () => {
  assert.equal(wsKey('/ws/orders', 'orderUpdated'), '/ws/orders › orderUpdated');
  assert.equal(wsRouteKey('/ws/orders', 'receive', 'orderUpdated'), '/ws/orders|receive|orderUpdated');
});

test('pathPattern', () => {
  const p = pathPattern('/orders/{orderId}/payments');
  assert.deepEqual(p.params, ['orderId']);
  assert.equal(p.literalSegments, 2);
  assert.equal(p.regex.test('/orders/42/payments'), true);
  assert.equal(p.regex.test('/orders//payments'), false);
  assert.equal(p.regex.test('/orders/4/2/payments'), false);
  assert.equal(p.regex.exec('/orders/42/payments')[1], '42');
});

const ep = (key, tags = []) => ({ key, kind: 'endpoint', method: key.split(' ')[0], path: key.split(' ')[1], tags });

test('selectors', () => {
  const g = compileSelector('POST /orders/*/payments');
  assert.equal(g(ep('POST /orders/{orderId}/payments')), true);
  assert.equal(g(ep('POST /orders')), false);
  assert.equal(g(ep('GET /orders/{orderId}/payments')), false);
  assert.equal(compileSelector('tag:Payments')(ep('POST /x', ['Payments'])), true);
  assert.equal(compileSelector('tag:payments')(ep('POST /x', ['Payments'])), false);
  const ns = compileSelector('ns:transfer');
  assert.equal(ns({ key: 'transfer.create', kind: 'method', method: 'transfer.create' }), true);
  assert.equal(ns({ key: 'transferX.y', kind: 'method', method: 'transferX.y' }), false);
  const ch = compileSelector('channel:/ws/orders');
  assert.equal(ch({ key: '/ws/orders › a', kind: 'message', channel: '/ws/orders' }), true);
  assert.equal(ch({ key: '/ws/x › a', kind: 'message', channel: '/ws/x' }), false);
  assert.equal(compileSelector('GET /products/{productId}')(ep('GET /products/{productId}')), true);
  assert.throws(() => compileSelector('tag:'), /tag:/);
  assert.throws(() => compileSelector(''), Error);
});
