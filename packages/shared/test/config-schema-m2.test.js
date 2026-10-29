import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseConfig, BUILTIN_DEFAULTS } from '../src/config-schema.js';

const svc = (simulation) => ({
  id: 'trips', image: 'trips:1', serves: [{ protocol: 'http', port: 8080 }],
  ...(simulation ? { simulation } : {}),
});
const base = (simulation, defaults) => ({
  apiVersion: 'airsim/v1', name: 'demo', services: [svc(simulation)],
  ...(defaults ? { defaults } : {}),
});
const trig = (t) => base({ triggers: [t] });
const paths = (r) => r.errors.map((e) => e.path);

test('defaults present after normalization', () => {
  const r = parseConfig(base());
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const s = r.config.services[0].simulation;
  assert.equal(s.changedClientPolicy, 'forward');
  assert.equal(s.changedPushPolicy, 'synthesize');
  assert.equal(s.strictTransform, false);
  assert.deepEqual(s.enumMap, {});
  assert.equal(s.wsRejectClose, null);
  assert.equal(BUILTIN_DEFAULTS.simulation.wsRejectClose, null);
});

test('policy enums accepted and rejected', () => {
  for (const v of ['forward', 'simulate', 'drop']) {
    assert.equal(parseConfig(base({ changedClientPolicy: v })).ok, true);
  }
  for (const v of ['synthesize', 'forward', 'drop']) {
    assert.equal(parseConfig(base({ changedPushPolicy: v })).ok, true);
  }
  const bad = parseConfig(base({ changedClientPolicy: 'synthesize' }));
  assert.equal(bad.ok, false);
  assert.deepEqual(paths(bad), ['services[0].simulation.changedClientPolicy']);
  assert.equal(parseConfig(base({ changedPushPolicy: 'simulate' })).ok, false);
  assert.equal(parseConfig(base({ strictTransform: 'yes' })).ok, false);
});

test('defaults level values inherited by services', () => {
  const r = parseConfig(base(undefined, { simulation: { changedPushPolicy: 'drop', strictTransform: true, wsRejectClose: 4001 } }));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const s = r.config.services[0].simulation;
  assert.equal(s.changedPushPolicy, 'drop');
  assert.equal(s.strictTransform, true);
  assert.equal(s.wsRejectClose, 4001);
});

test('enumMap shape', () => {
  const m = { '#/Trip/status': { RUNNING: 'ACTIVE' } };
  const r = parseConfig(base({ enumMap: m }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.config.services[0].simulation.enumMap, m);
  assert.equal(parseConfig(base({ enumMap: { a: 'b' } })).ok, false);
  assert.equal(parseConfig(base({ enumMap: { a: { b: 1 } } })).ok, false);
});

test('wsRejectClose range and null', () => {
  assert.equal(parseConfig(base({ wsRejectClose: 1000 })).ok, true);
  assert.equal(parseConfig(base({ wsRejectClose: 4999 })).ok, true);
  assert.equal(parseConfig(base({ wsRejectClose: null })).ok, true);
  assert.equal(parseConfig(base({ wsRejectClose: 999 })).ok, false);
  assert.equal(parseConfig(base({ wsRejectClose: 5000 })).ok, false);
  assert.equal(parseConfig(base({ wsRejectClose: 1000.5 })).ok, false);
});

test('trigger forms', () => {
  let r = parseConfig(trig({ message: '/trips/{tripId} › etaUpdated', interval: '5s' }));
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.config.services[0].simulation.triggers[0].interval, 5000);

  r = parseConfig(trig({ message: '/notifications › noticePublished', onConnect: true }));
  assert.equal(r.ok, true);
  assert.equal(r.config.services[0].simulation.triggers[0].onConnect, true);

  r = parseConfig(trig({ message: '/trips/{tripId} › etaUpdated', after: '/trips/{tripId} › subscribe', delay: '200ms' }));
  assert.equal(r.ok, true);
  const t = r.config.services[0].simulation.triggers[0];
  assert.equal(t.delay, 200);
  assert.equal(t.after, '/trips/{tripId} › subscribe');

  r = parseConfig(trig({ message: '/a › b', after: '/a › c' }));
  assert.equal(r.ok, true);
});

test('invalid trigger combinations rejected with trigger path', () => {
  const p = 'services[0].simulation.triggers[0]';
  let r = parseConfig(trig({ message: 'noseparator', onConnect: true }));
  assert.deepEqual(paths(r), [`${p}.message`]);

  r = parseConfig(trig({ message: '/a › b' }));
  assert.deepEqual(paths(r), [p]);

  r = parseConfig(trig({ message: '/a › b', onConnect: true, interval: '1s' }));
  assert.deepEqual(paths(r), [p]);

  r = parseConfig(trig({ message: '/a › b', onConnect: false }));
  assert.equal(r.ok, false);
  assert.ok(paths(r).every((x) => x.startsWith(p)));

  r = parseConfig(trig({ message: '/a › b', interval: '1s', delay: '1s' }));
  assert.deepEqual(paths(r), [`${p}.delay`]);

  r = parseConfig(trig({ message: '/a › b', interval: 'soon' }));
  assert.deepEqual(paths(r), [`${p}.interval`]);

  r = parseConfig(trig({ message: '/a › b', after: 'bad' }));
  assert.deepEqual(paths(r), [`${p}.after`]);
});

test('triggers under defaults rejected', () => {
  const r = parseConfig(base(undefined, { simulation: { triggers: [{ message: '/a › b', onConnect: true }] } }));
  assert.equal(r.ok, false);
  assert.deepEqual(paths(r), ['defaults.simulation.triggers']);
});
