// M4 Plan Compiler additions (docs/m4-contracts.md §P): tcp listener capture.decoder, plan.capture.loadSampleRate
// and the non-tcp listener flags http2 / tls. Configs come from parseConfig and topologies from planTopology so the
// test exercises the same shapes prepare.js / recompile.js / controller.js hand to the compiler.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compilePlan } from '../server/compiler/index.js';
import { planTopology } from '../server/runs/topology.js';
// Relative imports: worktrees resolve workspace packages to the main checkout.
import { parseConfig, BUILTIN_DEFAULTS } from '../../shared/src/config-schema.js';
import { loadConfigFile } from '../../cli/src/load-config.js';

const here = dirname(fileURLToPath(import.meta.url));
const golden = resolve(here, '../../../examples/golden-store');

/** Golden Run configs that existed before M4 (fixed list: M4 fixtures are added by another task; compat.yaml is a
 * compatibility table, not a Run config). */
const GOLDEN_CONFIGS = [
  'baseline.yaml', 'ledger.yaml', 'meta-mismatch.yaml',
  'scope-split.yaml', 'sim-rest.yaml', 'sim.yaml', 'trace-chain.yaml',
];

/** Top-level plan keys of an M3 plan (no M4 key may appear at the top level). */
const M3_PLAN_KEYS = [
  'runId', 'serviceId', 'revision', 'compiledAt', 'designerVersion', 'mode', 'ingress', 'egress', 'peers',
  'ctlGateway', 'system', 'protocols', 'policies', 'capture', 'warnings',
].sort();

function parsed(raw) {
  const r = parseConfig(raw);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return r.config;
}

/**
 * Compiles one plan per service the way prepare.js does, without Designer protocols (serves []): listeners and
 * capture do not depend on them. Triggers need a Designer protocol, so they are left out.
 */
async function compileAll(config) {
  const topology = planTopology({
    runId: 'm4test',
    services: config.services.map((s) => ({ id: s.id, virtual: !!s.virtual, serves: s.serves || [] })),
    withDriver: true,
  });
  const plans = new Map();
  for (const svc of config.services) {
    const topo = topology.services.find((t) => t.serviceId === svc.id);
    const plan = await compilePlan({
      runId: 'm4test',
      serviceId: svc.id,
      serviceIndex: config.services.indexOf(svc),
      revision: 1,
      simulation: { ...(svc.simulation || {}), triggers: [] },
      capture: svc.capture || {},
      proxy: svc.proxy || {},
      healthcheck: svc.healthcheck,
      topology: { ingress: topo.ingress, egress: topo.egress, peers: topo.peers, ctlGateway: topo.ctlGateway },
      serves: [],
      tcpServes: svc.serves || [],
    });
    plans.set(svc.id, { plan, topo, svc });
  }
  return plans;
}

const listenerOf = (plan, port) => plan.ingress.find((l) => l.port === port);

// ── tcp listener capture.decoder ────────────────────────────────────────────

test('tcp listeners carry capture.decoder from the serves entry of the same port, default null', async () => {
  const config = parsed({
    apiVersion: 'airsim/v1', name: 'm4-decoders',
    services: [{
      id: 'db', image: 'db:1',
      serves: [
        { protocol: 'tcp', port: 27017, capture: { decoder: 'mongodb' } },
        { protocol: 'tcp', port: 6379, capture: { decoder: 'redis', payload: true } },
        { protocol: 'tcp', port: 5432, capture: { decoder: 'postgres', maxBytesPerDirection: 1024 } },
        { protocol: 'tcp', port: 9000 },
        { protocol: 'tcp', port: 9001, capture: { payload: true } },
      ],
    }],
  });
  const { plan, topo } = (await compileAll(config)).get('db');
  assert.deepEqual(listenerOf(plan, 27017).capture, { payload: false, maxBytesPerDirection: 65536, decoder: 'mongodb' });
  assert.deepEqual(listenerOf(plan, 6379).capture, { payload: true, maxBytesPerDirection: 65536, decoder: 'redis' });
  assert.deepEqual(listenerOf(plan, 5432).capture, { payload: false, maxBytesPerDirection: 1024, decoder: 'postgres' });
  assert.deepEqual(listenerOf(plan, 9000).capture, { payload: false, maxBytesPerDirection: 65536, decoder: null });
  assert.deepEqual(listenerOf(plan, 9001).capture, { payload: true, maxBytesPerDirection: 65536, decoder: null });
  // tcp listeners never gain the non-tcp flags; the topology input is not mutated.
  for (const l of plan.ingress) {
    assert.equal(l.mode, 'tcp');
    assert.equal('http2' in l, false);
    assert.equal('tls' in l, false);
  }
  for (const l of topo.ingress) assert.equal('capture' in l, false);
});

test('tcp listener capture: the listener value wins over the serves entry (recompile keeps the decoder)', async () => {
  const plan = await compilePlan({
    runId: 'r', serviceId: 's', simulation: {}, serves: [],
    topology: { ingress: [{ port: 27017, mode: 'tcp', capture: { payload: false, maxBytesPerDirection: 65536, decoder: 'mongodb' } }] },
  });
  assert.deepEqual(plan.ingress[0].capture, { payload: false, maxBytesPerDirection: 65536, decoder: 'mongodb' });
  const fromServes = await compilePlan({
    runId: 'r', serviceId: 's', simulation: {}, serves: [],
    topology: { ingress: [{ port: 6379, mode: 'tcp' }] },
    tcpServes: [{ protocol: 'TCP', port: 6379, capture: { decoder: 'redis' } }],
  });
  assert.equal(fromServes.ingress[0].capture.decoder, 'redis');
});

// ── plan.capture.loadSampleRate ─────────────────────────────────────────────

test('plan.capture.loadSampleRate: default 0.01, defaults/service overrides reach the plan', async () => {
  const base = (extra = {}, service = {}) => ({
    apiVersion: 'airsim/v1', name: 'm4-load', ...extra,
    services: [{ id: 'shop', image: 'shop:1', serves: [{ protocol: 'http', port: 8080 }], ...service }],
  });
  let plan = (await compileAll(parsed(base()))).get('shop').plan;
  assert.equal(plan.capture.loadSampleRate, 0.01);
  assert.equal(plan.capture.loadSampleRate, BUILTIN_DEFAULTS.capture.loadSampleRate);

  plan = (await compileAll(parsed(base({ defaults: { capture: { loadSampleRate: 0.25 } } })))).get('shop').plan;
  assert.equal(plan.capture.loadSampleRate, 0.25);

  plan = (await compileAll(parsed(base({ defaults: { capture: { loadSampleRate: 0.25 } } }, { capture: { loadSampleRate: 0 } })))).get('shop').plan;
  assert.equal(plan.capture.loadSampleRate, 0);

  plan = (await compileAll(parsed(base({}, { capture: { loadSampleRate: 1 } })))).get('shop').plan;
  assert.equal(plan.capture.loadSampleRate, 1);
  // The other capture keys stay as merged by the config.
  assert.equal(plan.capture.bodySampleRate, 1);
  assert.equal(plan.capture.maxBodyBytes, 65536);
});

test('plan.capture: omitted capture gets the defaults including loadSampleRate 0.01', async () => {
  const plan = await compilePlan({ runId: 'r', serviceId: 's', simulation: {}, serves: [] });
  assert.deepEqual(plan.capture, { bodySampleRate: 1, fullBody: false, fullBodyMaxBytes: 10485760, loadSampleRate: 0.01 });
});

// ── non-tcp listeners: http2 / tls ──────────────────────────────────────────

test('non-tcp listeners carry http2 and tls per port when the service sets either key', async () => {
  const config = parsed({
    apiVersion: 'airsim/v1', name: 'm4-flags',
    run: { tls: { enabled: true } },
    services: [{
      id: 'api', image: 'api:1',
      serves: [
        { protocol: 'http', port: 8080, http2: true },
        { protocol: 'http', port: 8443, tls: 'terminate' },
        { protocol: 'http', port: 9443, tls: 'passthrough', http2: false },
        { protocol: 'Online Store API', port: 3000, http2: true, tls: 'terminate' },
        { protocol: 'http', port: 7000 },
        { protocol: 'tcp', port: 5432 },
      ],
    }],
  });
  const { plan, topo } = (await compileAll(config)).get('api');
  assert.deepEqual(listenerOf(plan, 8080), { port: 8080, mode: 'http', http2: true, tls: null });
  assert.deepEqual(listenerOf(plan, 8443), { port: 8443, mode: 'http', http2: false, tls: 'terminate' });
  assert.deepEqual(listenerOf(plan, 9443), { port: 9443, mode: 'http', http2: false, tls: 'passthrough' });
  assert.deepEqual(listenerOf(plan, 3000), { port: 3000, mode: 'protocol', http2: true, tls: 'terminate' });
  assert.deepEqual(listenerOf(plan, 7000), { port: 7000, mode: 'http', http2: false, tls: null });
  // The tcp listener only gets its capture.
  assert.deepEqual(listenerOf(plan, 5432), { port: 5432, mode: 'tcp', capture: { payload: false, maxBytesPerDirection: 65536, decoder: null } });
  for (const l of topo.ingress) {
    assert.equal('http2' in l, false, 'topology input is not mutated');
    assert.equal('tls' in l, false, 'topology input is not mutated');
  }
});

test('non-tcp listener flags: several serves on one port combine; listener values win (recompile)', async () => {
  const plan = await compilePlan({
    runId: 'r', serviceId: 's', simulation: {}, serves: [],
    topology: { ingress: [{ port: 8080, mode: 'protocol', protocols: ['a', 'b'] }] },
    tcpServes: [
      { protocol: 'A', port: 8080 },
      { protocol: 'B', port: 8080, http2: true, tls: 'terminate' },
    ],
  });
  assert.deepEqual(plan.ingress[0], { port: 8080, mode: 'protocol', protocols: ['a', 'b'], http2: true, tls: 'terminate' });

  // A recompile without serves (meta-verify) keeps the flags of the previous plan's listener.
  const again = await compilePlan({ runId: 'r', serviceId: 's', simulation: {}, serves: [], topology: { ingress: plan.ingress } });
  assert.deepEqual(again.ingress, plan.ingress);
  const withServes = await compilePlan({
    runId: 'r', serviceId: 's', simulation: {}, serves: [],
    topology: { ingress: plan.ingress },
    tcpServes: [{ protocol: 'A', port: 8080, http2: false }],
  });
  assert.deepEqual(withServes.ingress, plan.ingress);
});

test('non-tcp listeners stay M3-shaped (no http2/tls) when no serve sets http2 or tls', async () => {
  const config = parsed({
    apiVersion: 'airsim/v1', name: 'm4-plain',
    services: [
      { id: 'web', image: 'web:1', serves: [{ protocol: 'http', port: 8080 }, { protocol: 'Online Store API', port: 3000 }] },
      { id: 'h2', image: 'h2:1', serves: [{ protocol: 'http', port: 8080, http2: true }] },
    ],
  });
  const plans = await compileAll(config);
  const { plan, topo } = plans.get('web');
  assert.deepEqual(plan.ingress, topo.ingress);
  // Flags are per service: the other service setting http2 does not change this one.
  assert.deepEqual(plans.get('h2').plan.ingress, [{ port: 8080, mode: 'http', http2: true, tls: null }]);
});

// ── Golden configs: unchanged except for the two new defaults ───────────────

test('golden configs: plans change only by tcp capture.decoder null and capture.loadSampleRate 0.01', async () => {
  for (const name of GOLDEN_CONFIGS) {
    const loaded = await loadConfigFile(resolve(golden, name), { env: {} });
    assert.deepEqual(loaded.errors, [], name);
    const config = parsed(loaded.config);
    const plans = await compileAll(config);
    for (const [serviceId, { plan, topo, svc }] of plans) {
      const where = `${name} ${serviceId}`;
      assert.deepEqual(Object.keys(plan).sort(), M3_PLAN_KEYS, where);
      assert.deepEqual(Object.keys(plan.system).sort(), ['health', 'healthPaths'], where);
      assert.deepEqual(plan.egress, topo.egress, where);
      assert.deepEqual(plan.peers, topo.peers, where);
      assert.equal(plan.ctlGateway, topo.ctlGateway, where);

      // plan.capture is the merged config capture; the only M4 key is loadSampleRate 0.01.
      assert.deepEqual(plan.capture, svc.capture, where);
      assert.equal(plan.capture.loadSampleRate, 0.01, where);
      const { loadSampleRate, ...m3Capture } = plan.capture;
      assert.deepEqual(Object.keys(m3Capture).sort(),
        ['bodySampleRate', 'fullBody', 'fullBodyMaxBytes', 'maxBodyBytes', 'redact', 'redactDefaults'], where);

      // Listeners: non-tcp verbatim; tcp gets the M3 capture plus decoder null.
      assert.equal(plan.ingress.length, topo.ingress.length, where);
      plan.ingress.forEach((l, i) => {
        const t = topo.ingress[i];
        if (t.mode !== 'tcp') {
          assert.deepEqual(l, t, `${where} port ${t.port}`);
          return;
        }
        const sv = svc.serves.find((s) => s.protocol === 'tcp' && s.port === t.port);
        assert.deepEqual(l, {
          ...t,
          capture: {
            payload: sv?.capture?.payload ?? false,
            maxBytesPerDirection: sv?.capture?.maxBytesPerDirection ?? 65536,
            decoder: null,
          },
        }, `${where} port ${t.port}`);
      });
    }
  }
});
