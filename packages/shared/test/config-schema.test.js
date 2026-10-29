import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, BUILTIN_DEFAULTS } from '../src/config-schema.js';

const base = (over = {}) => ({
  apiVersion: 'airsim/v1',
  name: 'demo',
  services: [{ id: 'shop', image: 'shop:1', serves: [{ protocol: 'http', port: 8080 }] }],
  ...over,
});
const paths = (r) => r.errors.map((e) => e.path);

test('valid config gets all defaults filled', () => {
  const r = parseConfig(base());
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const s = r.config.services[0];
  assert.equal(s.resources.cpus, 2);
  assert.equal(s.resources.memory, 2 * 1024 ** 3);
  assert.equal(s.resources.memoryReservation, 256 * 1024 ** 2);
  assert.equal(s.pidsLimit, 1024);
  assert.deepEqual(s.healthcheck, { interval: 2000, timeout: 1000, retries: 3 });
  assert.equal(s.startupTimeout, 120000);
  assert.equal(s.failFast, true);
  assert.equal(s.restart, 'no');
  assert.equal(s.stopGracePeriod, 10000);
  assert.deepEqual(s.proxy, { decisionHeader: true, upstreamTimeout: 30000 });
  assert.equal(s.simulation.removedPolicy, 'reject');
  assert.equal(s.simulation.rejectResponse.rest.status, 410);
  assert.equal(s.capture.maxBodyBytes, 65536);
  assert.equal(r.config.run.audit.onViolation, 'stop');
  assert.equal(r.config.run.cleanupOnFailure, true);
  assert.equal(r.config.conformance.timeout, 10000);
  assert.equal(BUILTIN_DEFAULTS.pidsLimit, 1024);
});

test('defaults merge: service > defaults > builtin, arrays replace, objects deep merge', () => {
  const r = parseConfig(base({
    defaults: { restart: 'on-failure:3', capture: { redact: ['$.a'] }, simulation: { addedPolicy: 'reject' } },
    services: [
      { id: 'shop', image: 'x', capture: { redact: ['$.b', '$.c'] }, simulation: { changedPolicy: 'bypass' } },
      { id: 'other', image: 'y', restart: 'no' },
    ],
  }));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const [a, b] = r.config.services;
  assert.deepEqual(a.capture.redact, ['$.b', '$.c']);
  assert.equal(a.capture.maxBodyBytes, 65536);
  assert.equal(a.restart, 'on-failure:3');
  assert.equal(a.simulation.addedPolicy, 'reject');
  assert.equal(a.simulation.changedPolicy, 'bypass');
  assert.deepEqual(b.capture.redact, ['$.a']);
  assert.equal(b.restart, 'no');
});

test('multiple errors are reported at once with correct paths', () => {
  const r = parseConfig({
    apiVersion: 'airsim/v2',
    services: [
      { id: 'ok', image: 'a' },
      { id: 'Bad_ID', image: 'a' },
      { id: 'third', image: 'a', serves: [{ protocol: 'http', port: 70000 }], files: [{ path: '/x', from: './f' }] },
      { id: 'fourth' },
    ],
  });
  assert.equal(r.ok, false);
  assert.equal(r.config, null);
  const p = paths(r);
  assert.ok(p.includes('apiVersion'));
  assert.ok(p.includes('name'));
  assert.ok(p.includes('services[1].id'));
  assert.ok(p.includes('services[2].serves[0].port'));
  assert.ok(p.includes('services[2].files[0].from'));
  assert.ok(p.includes('services[3].image'));
});

test('reserved and duplicate ids', () => {
  for (const id of ['target', 'proxy', 'host', 'unknown', 'airsim', 'driver']) {
    const r = parseConfig(base({ services: [{ id, image: 'a' }] }));
    assert.equal(r.ok, false, id);
    assert.deepEqual(paths(r), ['services[0].id']);
  }
  const d = parseConfig(base({ services: [{ id: 'aa', image: 'a' }, { id: 'aa', image: 'a' }] }));
  assert.deepEqual(paths(d), ['services[1].id']);
});

test('dependsOn cycles and unknown services', () => {
  const r = parseConfig(base({
    services: [
      { id: 'aa', image: 'a', dependsOn: [{ service: 'bb', condition: 'started' }] },
      { id: 'bb', image: 'a', dependsOn: [{ service: 'aa', condition: 'healthy' }] },
      { id: 'cc', image: 'a', dependsOn: [{ service: 'nope', condition: 'started' }] },
    ],
  }));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /cycle/.test(e.message)));
  assert.ok(r.errors.some((e) => e.path === 'services[2].dependsOn[0].service' && /unknown/.test(e.message)));
});

test('extraFeatures and pendingFeatures conflict; extraFeatures needs featuresVersion', () => {
  const r = parseConfig(base({
    services: [{ id: 'shop', image: 'a', serves: [
      { protocol: 'http', port: 80, extraFeatures: ['x'], pendingFeatures: ['y'], featuresVersion: '1.0.0' },
      { protocol: 'http', port: 81, extraFeatures: ['x'] },
    ] }],
  }));
  assert.equal(r.ok, false);
  assert.deepEqual(paths(r).sort(), ['services[0].serves[0].pendingFeatures', 'services[0].serves[1].featuresVersion']);
});

test('durations and memory are normalized', () => {
  const r = parseConfig(base({
    conformance: { timeout: '500ms' },
    services: [{
      id: 'shop', image: 'a', startupTimeout: '5m', stopGracePeriod: '8h',
      healthcheck: { tcp: { port: 80 }, interval: '2s' },
      resources: { memory: '4g', memoryReservation: '512m' },
      proxy: { upstreamTimeout: '1500ms' },
      serves: [{ protocol: 'tcp', port: 80 }],
    }],
  }));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const s = r.config.services[0];
  assert.equal(r.config.conformance.timeout, 500);
  assert.equal(s.startupTimeout, 300000);
  assert.equal(s.stopGracePeriod, 28800000);
  assert.equal(s.healthcheck.interval, 2000);
  assert.equal(s.resources.memory, 4 * 1024 ** 3);
  assert.equal(s.resources.memoryReservation, 512 * 1024 ** 2);
  assert.equal(s.proxy.upstreamTimeout, 1500);
  const bad = parseConfig(base({ services: [{ id: 'shop', image: 'a', startupTimeout: 'soon', resources: { memory: '16g', cpus: 8 } }] }));
  assert.deepEqual(paths(bad).sort(), ['services[0].resources.cpus', 'services[0].resources.memory', 'services[0].startupTimeout']);
});

test('tcp port conflict across services', () => {
  const r = parseConfig(base({
    services: [
      { id: 'aa', image: 'a', serves: [{ protocol: 'tcp', port: 5432 }] },
      { id: 'bb', image: 'a', serves: [{ protocol: 'tcp', port: 5432 }] },
    ],
  }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, [{ path: 'services[1].serves[0].port', message: 'tcp port 5432 is served by more than one service' }]);
});

test('unsafe options require run.allowUnsafe; expose ports must be served', () => {
  const svc = { id: 'shop', image: 'a', privileged: true, volumes: ['/a:/b'], serves: [{ protocol: 'http', port: 80 }], expose: [{ port: 81, hostPort: 9000 }] };
  const r = parseConfig(base({ services: [svc] }));
  assert.deepEqual(paths(r).sort(), [
    'services[0].expose[0].hostPort', 'services[0].expose[0].port', 'services[0].privileged', 'services[0].volumes',
  ]);
  const ok = parseConfig(base({ run: { allowUnsafe: true }, services: [{ ...svc, expose: [{ port: 80, hostPort: 9000 }] }] }));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
});

test('virtual service needs no image', () => {
  const r = parseConfig(base({ services: [{ id: 'fake', virtual: true }] }));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
});
