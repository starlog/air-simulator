// Config parse warnings (docs/m3-contracts.md §C8) reach the validate and run-create API responses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveConfigInput, requireValidConfigResult } from '../server/routes/configs.js';
import { createAdminApp } from '../server/app.js';

const config = {
  apiVersion: 'airsim/v1',
  name: 'warn',
  services: [
    { id: 'db', image: 'mongo:7', serves: [{ protocol: 'tcp', port: 27017, capture: { payload: true } }], metadataOverride: true, metadata: { serverName: 'mongo', releaseVersion: '7.0.0' } },
  ],
};

test('resolveConfigInput and requireValidConfigResult carry parse warnings', () => {
  const r = resolveConfigInput({ config });
  assert.equal(r.ok, true);
  assert.ok(r.warnings.some((w) => w.code === 'tcp-payload-unmasked'), JSON.stringify(r.warnings));
  const v = requireValidConfigResult({ config });
  assert.ok(v.warnings.some((w) => w.code === 'tcp-payload-unmasked'));
  assert.equal(resolveConfigInput({ config: { ...config, services: [{ id: 'db', image: 'mongo:7' }] } }).warnings.length, 0);
});

test('POST /api/sim/configs/validate returns warnings[]', async () => {
  const app = createAdminApp({ clientDist: '/nonexistent' });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/sim/configs/validate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(body.warnings));
    assert.ok(body.warnings.some((w) => w.code === 'tcp-payload-unmasked'));
  } finally {
    await new Promise((r) => server.close(r));
  }
});
