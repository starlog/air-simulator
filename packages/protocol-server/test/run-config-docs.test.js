// The Run config document (server/docs/run-config.md) must not drift from the schema: its examples validate, every field of
// the schema is in it, and its routes are public.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { configJsonSchema, parseConfig } from '@airsim/shared/config-schema';
import { createDocsRouter } from '../server/routes/docs.js';
import { createAdminApp } from '../server/app.js';

const doc = readFileSync(new URL('../server/docs/run-config.md', import.meta.url), 'utf8');
const yamlBlocks = () => [...doc.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]);

/** Every property name of a JSON schema, at any depth. */
function propertyNames(schema, out = new Set()) {
  if (Array.isArray(schema)) {
    for (const s of schema) propertyNames(s, out);
  } else if (schema && typeof schema === 'object') {
    for (const k of Object.keys(schema.properties || {})) out.add(k);
    for (const v of Object.values(schema)) propertyNames(v, out);
  }
  return out;
}

test('every YAML example of the document is a valid config', () => {
  const blocks = yamlBlocks();
  assert.ok(blocks.length >= 2);
  for (const block of blocks) {
    const res = parseConfig(YAML.parse(block));
    assert.deepEqual(res.errors, [], block.slice(0, 80));
    assert.equal(res.ok, true);
  }
});

test('every field of the schema is documented', () => {
  const names = [...propertyNames(configJsonSchema())];
  assert.ok(names.length > 100, `${names.length} fields`);
  assert.ok(names.includes('apiVersion') && names.includes('changedPushPolicy') && names.includes('maxBytesPerDirection'));
  const missing = names.filter((n) => !doc.includes(`\`${n}\``));
  assert.deepEqual(missing, [], 'fields missing from server/docs/run-config.md');
});

test('the documented defaults are the built-in ones', async () => {
  const { BUILTIN_DEFAULTS: d } = await import('@airsim/shared/config-schema');
  const sim = d.simulation;
  for (const key of ['addedPolicy', 'changedPolicy', 'removedPolicy', 'unknownPolicy', 'legacyPathPolicy', 'pendingPolicy', 'scopePolicy', 'changeSensitivity', 'validateRequests', 'changedClientPolicy', 'changedPushPolicy']) {
    assert.ok(doc.includes(`| \`${key}\` | \`${sim[key]}\` |`), `${key} = ${sim[key]}`);
  }
  assert.equal(d.pullPolicy, 'never');
  assert.ok(doc.includes('| `pullPolicy` | `never` |'));
  assert.ok(doc.includes('| `restart` | `no` |'));
  assert.equal(d.run.ttl, 8 * 3600000);
  assert.ok(doc.includes('| `ttl` | 8h |'));
});

test('the document and the schema are public, the rest of the API is not', async () => {
  const app = createAdminApp({
    clientDist: '/nonexistent',
    config: { authMode: 'google', publicUrl: 'https://sim.test', sessionSecret: 's', authAllowedDomains: ['example.com'], oidcClientId: 'cid' },
  });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}/api/sim`;
  try {
    let res = await fetch(`${base}/docs/run-config.md`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/markdown/);
    assert.equal(await res.text(), doc);
    res = await fetch(`${base}/docs/run-config.schema.json`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /json/);
    const schema = await res.json();
    assert.ok(schema.properties.services);
    assert.deepEqual(schema.required.sort(), ['apiVersion', 'name']);
    assert.equal((await fetch(`${base}/me`)).status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.equal(typeof createDocsRouter, 'function');
});
