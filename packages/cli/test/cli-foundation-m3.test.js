import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMMANDS, USAGE, main } from '../bin/airsim.js';
import { parseArgs } from '../src/args.js';
import { loadConfigFile } from '../src/load-config.js';

test('COMMANDS and USAGE include M3 commands', () => {
  for (const c of ['swap', 'assert', 'scenario', 'archive']) {
    assert.ok(COMMANDS.includes(c));
    assert.match(USAGE, new RegExp(`  ${c} `));
  }
  assert.match(USAGE, /8 단언 실패/);
});

test('parseArgs: M3 options', () => {
  const a = parseArgs(['assert', 'r1', '--max-simulate-ratio', '0.5', '--max-violations', '3', '--conformance', 'pass', '--protocol', 'http']);
  assert.deepEqual(a.errors, []);
  assert.equal(a.options['max-simulate-ratio'], '0.5');
  assert.equal(a.options['max-violations'], '3');
  assert.equal(a.options.conformance, 'pass');
  assert.equal(a.options.protocol, 'http');
});

test('M3 commands are registered and their modules export run()', async () => {
  // The command tasks replace the stubs, so only the wiring is asserted here.
  for (const c of ['swap', 'assert', 'scenario', 'archive']) {
    assert.ok(COMMANDS.includes(c), c);
    const mod = await import(`../src/commands/${c}.js`);
    assert.equal(typeof mod.run, 'function', c);
  }
});

test('loadConfigFile inlines envFile, env wins', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'airsim-env-'));
  try {
    await writeFile(join(dir, 'app.env'), '# c\nA=1\nB="two"\nexport C=\'three\'\nB2=x\n');
    await writeFile(join(dir, 'sim.yaml'), 'services:\n  - id: web\n    envFile: app.env\n    env:\n      A: override\n');
    const r = await loadConfigFile(join(dir, 'sim.yaml'), { env: {} });
    assert.deepEqual(r.errors, []);
    const svc = r.config.services[0];
    assert.equal(svc.envFile, undefined);
    assert.deepEqual(svc.env, { A: 'override', B: 'two', C: 'three', B2: 'x' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('bare --virtual (swap) is a flag; up --virtual <svc> keeps its value', async () => {
  assert.deepEqual(parseArgs(['swap', 'r1', 'api', '--virtual']).options.virtual, ['true']);
  assert.deepEqual(parseArgs(['swap', 'r1', 'api', '--virtual', '--json']).options.virtual, ['true']);
  assert.deepEqual(parseArgs(['up', 'sim.yaml', '--virtual', 'ledger']).options.virtual, ['ledger']);
});

test('archive with an unknown subcommand is a usage error (exit 2)', async () => {
  let err = '';
  const code = await main(['archive', 'nope'], { out: { write() {} }, err: { write: (s) => { err += s; } }, api: {} });
  assert.equal(code, 2);
  assert.match(err, /archive nope/);
});

