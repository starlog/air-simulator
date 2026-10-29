import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeVersion, isSemver, compare, satisfies, floorVersion } from '../src/semver.js';

test('normalizeVersion', () => {
  assert.equal(normalizeVersion('v1.2.3'), '1.2.3');
  assert.equal(normalizeVersion('V1.2.3-rc.1'), '1.2.3-rc.1');
  assert.equal(normalizeVersion('abc'), null);
  assert.equal(isSemver('1.0.0'), true);
  assert.equal(isSemver('1.0'), false);
});

test('compare', () => {
  assert.equal(compare('1.0.0', '1.0.1'), -1);
  assert.equal(compare('1.0.0-rc.1', '1.0.0'), -1);
  assert.equal(compare('v2.0.0', '2.0.0'), 0);
});

test('satisfies', () => {
  assert.equal(satisfies('3.4.1', '>=3.2.0 <3.6.0'), true);
  assert.equal(satisfies('3.6.0-dev.2', '>=3.6.0-0'), true);
  assert.equal(satisfies('5.0.0-rc.2', '>=5.0.0-0'), true);
  assert.equal(satisfies('3.6.0', '>=3.2.0 <3.6.0'), false);
});

test('floorVersion', () => {
  const rel = ['1.0.0', '1.1.0', '2.0.0'];
  assert.equal(floorVersion('1.0.5', rel), '1.0.0');
  assert.equal(floorVersion('0.9.0', rel), null);
  assert.equal(floorVersion('2.0.0', rel), '2.0.0');
  assert.equal(floorVersion('2.0.0-rc.1', rel), '1.1.0');
});
