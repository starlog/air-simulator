import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DECISIONS, CLASSIFICATIONS, DECIDED_BY } from '../src/plan.js';
import { LATENCY_BUCKETS } from '../src/events.js';

test('plan constants', () => {
  assert.deepEqual([...DECISIONS], ['bypass', 'simulate', 'reject', 'adapt', 'passthrough']);
  assert.deepEqual([...CLASSIFICATIONS], ['unchanged', 'cosmetic', 'added', 'changed', 'removed', 'unknown']);
  assert.deepEqual([...DECIDED_BY], ['classification', 'policy', 'declared', 'override']);
  assert.ok(Object.isFrozen(DECISIONS));
  assert.ok(Object.isFrozen(CLASSIFICATIONS));
  assert.ok(Object.isFrozen(DECIDED_BY));
});

test('latency buckets', () => {
  assert.deepEqual([...LATENCY_BUCKETS], [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000]);
});
