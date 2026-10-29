import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exitCodeFor, COMMANDS, USAGE } from '../bin/airsim.js';
import { parseArgs } from '../src/args.js';
import { ApiError } from '../src/api.js';

const e = (status, code) => new ApiError({ status, code, message: 'x' });

test('exitCodeFor: auth and quota codes', () => {
  assert.equal(exitCodeFor(e(401, 'unauthenticated')), 6);
  assert.equal(exitCodeFor(e(403, 'forbidden')), 6);
  assert.equal(exitCodeFor(e(403, 'csrf')), 6);
  assert.equal(exitCodeFor(e(401, 'whatever')), 6);
  assert.equal(exitCodeFor(e(429, 'quota-exceeded')), 7);
  assert.equal(exitCodeFor(e(503, 'capacity-exceeded')), 7);
});

test('exitCodeFor: existing codes unchanged', () => {
  assert.equal(exitCodeFor(e(0, 'server-unreachable')), 5);
  assert.equal(exitCodeFor(e(400, 'config-invalid')), 2);
  assert.equal(exitCodeFor(e(409, 'images-missing')), 3);
  assert.equal(exitCodeFor(e(500, 'health-timeout')), 4);
  assert.equal(exitCodeFor(e(500, 'other')), 1);
});

test('parseArgs: new options', () => {
  const a = parseArgs(['up', '--baseline', 'x@2', '--pin', '--ttl', '2h', '--note', 'n', '--force', '--token', 't', '--owners', 'a,b']);
  assert.deepEqual(a.errors, []);
  assert.equal(a.options.baseline, 'x@2');
  assert.equal(a.options.pin, true);
  assert.equal(a.options.ttl, '2h');
  assert.equal(a.options.note, 'n');
  assert.equal(a.options.force, true);
  assert.equal(a.options.token, 't');
  assert.equal(a.options.owners, 'a,b');
});

test('parseArgs: strict on unknown options', () => {
  assert.ok(parseArgs(['up', '--bogus']).errors.length > 0);
});

test('COMMANDS and USAGE', () => {
  for (const c of ['login', 'image', 'baseline', 'extend', 'up', 'validate']) assert.ok(COMMANDS.includes(c), c);
  assert.match(USAGE, /image push\|ls\|rm\|adopt\|owners/);
  assert.match(USAGE, /baseline ls\|get\|push/);
});
