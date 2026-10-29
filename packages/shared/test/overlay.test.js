import { test } from 'node:test';
import assert from 'node:assert/strict';
import { substituteVars, mergeConfigs, applyOverlay } from '../src/overlay.js';

const base = () => ({
  protocols: [{ ref: 'fleet@2.0.0', version: '2.0.0' }],
  services: [
    { id: 'store-api', image: 'store-api:1', dependsOn: ['store-db'], serves: [{ protocol: 'store-api@1.0.0' }] },
    { id: 'store-db', image: 'postgres:16', serves: [{ protocol: 'tcp' }] },
    { id: 'store-web', image: 'store-web:1', serves: [{ protocol: 'http' }] },
    { id: 'fleet-gw', image: 'fleet-gw:1', serves: [{ protocol: 'fleet@2.0.0' }, { protocol: 'http' }] },
  ],
});

test('substituteVars handles defaults, missing and escapes', () => {
  const r = substituteVars('a: ${A}\nb: ${B:-dflt}\nc: ${C}\nd: $${A}', { A: '1' });
  assert.equal(r.text, 'a: 1\nb: dflt\nc: \nd: ${A}');
  assert.deepEqual(r.missing, ['C']);
});

test('mergeConfigs merges services by id and removes', () => {
  const m = mergeConfigs(base(), {
    extends: 'x',
    services: [{ id: 'store-web', image: 'store-web:2' }, { id: 'store-db', remove: true }, { id: 'new', image: 'n' }],
  });
  assert.equal(m.extends, undefined);
  assert.deepEqual(m.services.map((s) => s.id), ['store-api', 'store-web', 'fleet-gw', 'new']);
  assert.equal(m.services[1].image, 'store-web:2');
  assert.deepEqual(m.services[1].serves, [{ protocol: 'http' }]);
});

test('only keeps dependsOn closure and virtualizes Designer services', () => {
  const r = applyOverlay(base(), { only: ['store-web', 'store-api'] });
  assert.deepEqual(r.errors, []);
  const ids = r.config.services.map((s) => s.id);
  assert.deepEqual(ids, ['store-api', 'store-db', 'store-web', 'fleet-gw']);
  const gw = r.config.services.find((s) => s.id === 'fleet-gw');
  assert.equal(gw.virtual, true);
  assert.equal(gw.image, undefined);
  assert.deepEqual(gw.serves, [{ protocol: 'fleet@2.0.0' }]);
  assert.equal(r.config.services.find((s) => s.id === 'store-db').image, 'postgres:16');
});

test('only removes non-Designer services with a warning', () => {
  const r = applyOverlay(base(), { only: ['fleet-gw'] });
  assert.deepEqual(r.config.services.map((s) => s.id), ['store-api', 'fleet-gw']);
  assert.ok(r.overlay.warnings.includes('excluded store-web'));
});

test('explicit image makes an excluded virtual service real again', () => {
  const cfg = base();
  cfg.services[3].virtual = true;
  delete cfg.services[3].image;
  const r = applyOverlay(cfg, { only: ['store-web'], images: { 'fleet-gw': 'fleet-gw:dev' } });
  const gw = r.config.services.find((s) => s.id === 'fleet-gw');
  assert.equal(gw.virtual, false);
  assert.equal(gw.image, 'fleet-gw:dev');
  assert.deepEqual(r.overlay.images, { 'fleet-gw': 'fleet-gw:dev' });
});

test('unknown services and declare', () => {
  const bad = applyOverlay(base(), { images: { nope: 'x' }, virtual: ['zip'] });
  assert.deepEqual(bad.errors.map((e) => e.message), ['unknown service nope', 'unknown service zip']);
  const r = applyOverlay(base(), {
    virtual: ['store-api'],
    declare: [{ serviceId: 'fleet-gw', sign: '+', selector: 'a' }, { serviceId: 'fleet-gw', sign: '-', selector: 'b' }],
  });
  const gw = r.config.services.find((s) => s.id === 'fleet-gw');
  assert.deepEqual(gw.serves[0].extraFeatures, ['a']);
  assert.deepEqual(gw.serves[0].pendingFeatures, ['b']);
  assert.equal(gw.serves[0].featuresVersion, '2.0.0');
  assert.equal(gw.serves[0].declaredSource, 'cli');
  assert.equal(r.config.services[0].virtual, true);
  assert.equal(r.config.services[0].image, undefined);
});

test('overlay output on a schema-shaped config passes the config schema', async () => {
  const { parseConfig } = await import('../src/config-schema.js');
  const cfg = () => ({
    apiVersion: 'airsim/v1',
    name: 'ov',
    protocols: [{ ref: 'Online Store API', version: '2.0.0' }],
    services: [
      { id: 'store-api', image: 'api:1', serves: [{ protocol: 'Online Store API', port: 8080 }],
        dependsOn: [{ service: 'store-db', condition: 'healthy' }] },
      { id: 'store-db', image: 'mongo:7', serves: [{ protocol: 'tcp', port: 27017 }] },
      { id: 'store-web', image: 'web:1', serves: [{ protocol: 'http', port: 3000 }], consumes: ['store-api'] },
      { id: 'gw', image: 'gw:1', serves: [{ protocol: 'Online Store API', port: 9000 }] },
    ],
  });
  assert.deepEqual(parseConfig(cfg()).errors, []);
  const only = applyOverlay(cfg(), { only: ['store-web', 'store-api'] });
  assert.deepEqual(only.errors, []);
  assert.deepEqual(only.config.services.map((s) => s.id), ['store-api', 'store-db', 'store-web', 'gw']);
  assert.equal(only.config.services.find((s) => s.id === 'gw').virtual, true);
  assert.deepEqual(parseConfig(only.config).errors, []);
  const decl = applyOverlay(cfg(), { declare: [{ serviceId: 'store-api', sign: '+', selector: 'POST /orders/*/payments' }] });
  assert.deepEqual(decl.errors, []);
  const serve = decl.config.services[0].serves[0];
  assert.deepEqual(serve, { protocol: 'Online Store API', port: 8080, featuresVersion: '2.0.0', extraFeatures: ['POST /orders/*/payments'], declaredSource: 'cli' });
  assert.deepEqual(parseConfig(decl.config).errors, []);
  const latest = cfg();
  latest.protocols[0].version = 'latest';
  const bad = applyOverlay(latest, { declare: [{ serviceId: 'store-api', sign: '+', selector: 'x' }] });
  assert.match(bad.errors[0].message, /featuresVersion/);
});
