import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { parseConfig, BUILTIN_DEFAULTS } from '../src/config-schema.js';
import { loadConfigFile } from '../../cli/src/load-config.js';

const base = (run) => ({
  apiVersion: 'airsim/v1',
  name: 'demo',
  ...(run ? { run } : {}),
  services: [{ id: 'shop', image: 'shop:1', serves: [{ protocol: 'http', port: 8080 }] }],
});

test('defaults: run.ttl 8h and run.idleTimeout 2h in ms', () => {
  const r = parseConfig(base());
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.config.run.ttl, 8 * 3600000);
  assert.equal(r.config.run.idleTimeout, 2 * 3600000);
  assert.equal(BUILTIN_DEFAULTS.run.ttl, 8 * 3600000);
});

test('30m parsing', () => {
  const r = parseConfig(base({ ttl: '30m', idleTimeout: '10m' }));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.config.run.ttl, 1800000);
  assert.equal(r.config.run.idleTimeout, 600000);
});

test('24h accepted, >24h rejected', () => {
  assert.equal(parseConfig(base({ ttl: '24h' })).ok, true);
  const r = parseConfig(base({ ttl: '25h' }));
  assert.equal(r.ok, false);
  const e = r.errors.find((x) => x.path === 'run.ttl');
  assert.ok(e, JSON.stringify(r.errors));
  assert.equal(e.message, 'ttl must be at most 24h');
});

test('golden example still parses', async () => {
  const file = fileURLToPath(new URL('../../../examples/golden-store/sim-rest.yaml', import.meta.url));
  const loaded = await loadConfigFile(file);
  assert.deepEqual(loaded.errors, []);
  const r = parseConfig(loaded.config);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
});
