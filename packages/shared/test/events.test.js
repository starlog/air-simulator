import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LATENCY_BUCKETS, uuidv7, bucketIndex, percentileFromBuckets, statusClass, isError,
} from '../src/events.js';

test('uuidv7 format, version and variant', () => {
  const id = uuidv7();
  assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const ts = parseInt(id.replace(/-/g, '').slice(0, 12), 16);
  assert.ok(Math.abs(ts - Date.now()) < 5000);
});

test('uuidv7 is strictly increasing and unique', () => {
  const ids = Array.from({ length: 20000 }, () => uuidv7());
  for (let i = 1; i < ids.length; i += 1) assert.ok(ids[i] > ids[i - 1], `order at ${i}`);
  assert.equal(new Set(ids).size, ids.length);
});

test('bucketIndex boundaries', () => {
  assert.equal(bucketIndex(0), 0);
  assert.equal(bucketIndex(1), 0);
  assert.equal(bucketIndex(1.01), 1);
  assert.equal(bucketIndex(2), 1);
  assert.equal(bucketIndex(3), 2);
  assert.equal(bucketIndex(5), 2);
  assert.equal(bucketIndex(5000), 11);
  assert.equal(bucketIndex(5000.1), LATENCY_BUCKETS.length);
  assert.equal(bucketIndex(1e9), LATENCY_BUCKETS.length);
});

test('percentileFromBuckets', () => {
  const n = LATENCY_BUCKETS.length + 1;
  assert.equal(percentileFromBuckets(new Array(n).fill(0), 50), 0);
  const c = new Array(n).fill(0);
  c[3] = 10; // (5, 10]
  assert.equal(percentileFromBuckets(c, 50), 7.5);
  assert.equal(percentileFromBuckets(c, 100), 10);
  const d = new Array(n).fill(0);
  d[0] = 50; // (0, 1]
  d[1] = 50; // (1, 2]
  assert.equal(percentileFromBuckets(d, 50), 1);
  assert.equal(percentileFromBuckets(d, 75), 1.5);
  const inf = new Array(n).fill(0);
  inf[n - 1] = 3;
  assert.equal(percentileFromBuckets(inf, 99), 5000);
});

test('statusClass http', () => {
  for (const s of [100, 204, 301, 404, 503]) {
    assert.equal(statusClass({ kind: 'http', response: { status: s } }), `${Math.floor(s / 100)}xx`);
  }
  assert.equal(statusClass({ kind: 'http', error: { code: 'upstream-timeout' }, response: {} }), 'proxy-error');
  assert.equal(statusClass({ kind: 'http', error: { code: 'unknown-destination' } }), 'proxy-error');
  assert.equal(statusClass({ kind: 'http', error: { code: 'unknown-destination' }, response: { status: 502 } }), '5xx');
});

test('statusClass jsonrpc', () => {
  assert.equal(statusClass({ kind: 'jsonrpc', response: { status: 200 } }), 'ok');
  assert.equal(statusClass({ kind: 'jsonrpc', response: { status: 200, rpcError: { code: -32601, message: 'x' } } }), 'rpc-error');
  assert.equal(statusClass({ kind: 'jsonrpc', error: { code: 'upstream-refused' }, response: {} }), 'proxy-error');
});

test('statusClass ws', () => {
  assert.equal(statusClass({ kind: 'ws-message' }), 'ok');
  assert.equal(statusClass({ kind: 'ws-message', error: { code: 'parse-error' } }), 'parse-error');
  assert.equal(statusClass({ kind: 'ws-connection', ws: { closeCode: 1000 } }), 'ws-normal');
  assert.equal(statusClass({ kind: 'ws-connection', ws: { closeCode: 1001 } }), 'ws-normal');
  assert.equal(statusClass({ kind: 'ws-connection', ws: { closeCode: 1006 } }), 'ws-abnormal');
  assert.equal(statusClass({ kind: 'ws-connection', ws: {} }), 'ws-abnormal');
});

test('statusClass tcp and dns', () => {
  assert.equal(statusClass({ kind: 'tcp', tcp: { closeReason: 'normal' } }), 'ok');
  assert.equal(statusClass({ kind: 'tcp', tcp: { closeReason: 'reset' } }), 'tcp-error');
  assert.equal(statusClass({ kind: 'tcp', tcp: { closeReason: 'timeout' } }), 'tcp-error');
  assert.equal(statusClass({ kind: 'dns', error: { code: 'egress-blocked' } }), 'blocked');
});

test('isError', () => {
  for (const c of ['5xx', 'proxy-error', 'rpc-error', 'ws-abnormal', 'tcp-error']) assert.equal(isError(c), true, c);
  for (const c of ['1xx', '2xx', '3xx', '4xx', 'ok', 'parse-error', 'ws-normal', 'blocked']) assert.equal(isError(c), false, c);
});
