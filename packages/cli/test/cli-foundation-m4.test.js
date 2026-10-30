import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMMANDS, USAGE } from '../bin/airsim.js';
import { parseArgs } from '../src/args.js';

test('COMMANDS and USAGE include M4 commands', () => {
  for (const c of ['replay', 'mcp']) assert.ok(COMMANDS.includes(c), c);
  assert.match(USAGE, /replay <runId> <eventId>/);
  assert.match(USAGE, /mcp .*stdio MCP 서버/);
  assert.match(USAGE, /--load --concurrency N --duration 60s/);
  assert.match(USAGE, /scenario stop <runId> <reportId>/);
});

test('parseArgs: load options', () => {
  const a = parseArgs(['scenario', 'run', 'r1', 'f.json', '--load', '--concurrency', '8', '--duration', '60s']);
  assert.deepEqual(a.errors, []);
  assert.equal(a.options.load, true);
  assert.equal(a.options.concurrency, '8');
  assert.equal(a.options.duration, '60s');
  assert.equal(parseArgs(['scenario', 'run', 'r1', 'f.json']).options.load, undefined);
});

test('replay and mcp modules export run()', async () => {
  for (const c of ['replay', 'mcp']) {
    const mod = await import(`../src/commands/${c}.js`);
    assert.equal(typeof mod.run, 'function', c);
  }
});
