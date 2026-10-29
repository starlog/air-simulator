// Plan Compiler: WebSocket channels, simulation.triggers, trigger validation and the M2 WS
// policies (FR-5-F, PRD §6.3) on the real Designer sample protocols (test/fixtures/designer).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pathPattern } from '@airsim/shared/opkey';
import { compilePlan } from '../server/compiler/index.js';
import { HttpError } from '../server/errors.js';

// ── Fixtures ──────────────────────────────────────────────────────────────────

const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'));
const INDEX = readJson('./fixtures/designer/index.json');

function load(name, version) {
  const entry = INDEX.find((e) => e.name === name && e.version === version);
  assert.ok(entry, `fixture ${name}@${version} is listed in index.json`);
  const doc = readJson(`./fixtures/designer/${entry.file}`);
  return { ...doc, versionDocId: `vd-${doc.protocolId}-${doc.version}`, specHash: `hash-${doc.protocolId}-${doc.version}` };
}

const STORE = 'Online Store API';
const FLEET = 'Fleet Dispatch Realtime API';
const WALLET = 'Wallet Ledger RPC';

const ETA = '/trips/{tripId} › etaUpdated';
const NOTICE = '/notifications › noticePublished';
const GOLDEN_TRIGGERS = [
  { message: ETA, interval: 5000 },
  { message: NOTICE, onConnect: true },
];

const serve = (S, T, extra = {}) => ({
  protocolId: T.protocolId,
  name: T.name,
  type: T.type,
  port: 9000,
  supported: S,
  target: T,
  ...extra,
});

const input = (serves, simulation = {}, extra = {}) => ({
  runId: 'run-ws',
  serviceId: 'fleet-gw',
  revision: 1,
  simulation: { overrides: [], stubs: [], ...simulation },
  serves,
  ...extra,
});

const opsOf = (plan, i = 0) => new Map(plan.protocols[i].operations.map((o) => [o.key, o]));
const missing = (plan) => plan.warnings.filter((w) => w.code === 'trigger-missing').map((w) => w.operation).sort();

/** Asserts that compilation fails with 422 config-invalid at the given trigger path. */
async function rejects(promise, path, pattern) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof HttpError, `HttpError expected, got ${err}`);
    assert.equal(err.status, 422);
    assert.equal(err.code, 'config-invalid');
    assert.equal(err.details.path, path);
    assert.equal(typeof err.details.message, 'string');
    if (pattern) assert.match(err.details.message, pattern);
    return true;
  });
}

// ── Fleet 1.0.0 -> 2.0.0 with the golden triggers ────────────────────────────

test('Fleet 1.0.0 -> 2.0.0: channels are classified and ordered by literal segments, then T order', async () => {
  const S = load(FLEET, '1.0.0');
  const T = load(FLEET, '2.0.0');
  const plan = await compilePlan(input([serve(S, T)], { triggers: GOLDEN_TRIGGERS }));
  const p = plan.protocols[0];
  assert.equal(p.type, 'websocket');
  assert.ok(p.wire && typeof p.wire.envelope === 'string');

  const byAddr = new Map(p.channels.map((c) => [c.address, c]));
  assert.equal(byAddr.get('/notifications').classification, 'added');
  assert.equal(byAddr.get('/trips/{tripId}').classification, 'present');
  for (const a of ['/connection', '/driver', '/ops/zones/{zoneId}']) assert.equal(byAddr.get(a).classification, 'present', a);
  assert.equal(p.channels.length, 5);

  // Pattern / literalSegments built like the operations' match (shared opkey.pathPattern).
  for (const c of p.channels) {
    const pp = pathPattern(c.address);
    assert.equal(c.pattern, pp.regex.source, c.address);
    assert.equal(c.literalSegments, pp.literalSegments, c.address);
    assert.ok(new RegExp(c.pattern).test(c.address.replace(/\{[^}]+\}/g, 'x1')), c.address);
  }
  const trips = p.operations.find((o) => o.key === ETA);
  assert.equal(byAddr.get('/trips/{tripId}').pattern, trips.match.pattern);

  // literalSegments desc, ties in T definition order.
  const tOrder = T.spec.channels.map((c) => c.address);
  for (let i = 1; i < p.channels.length; i++) {
    const a = p.channels[i - 1];
    const b = p.channels[i];
    assert.ok(a.literalSegments >= b.literalSegments, `${a.address} before ${b.address}`);
    if (a.literalSegments === b.literalSegments) assert.ok(tOrder.indexOf(a.address) < tOrder.indexOf(b.address));
  }
  assert.deepEqual(p.channels.map((c) => c.address), [
    '/ops/zones/{zoneId}', '/connection', '/driver', '/trips/{tripId}', '/notifications',
  ]);
});

test('Fleet 1.0.0 -> 2.0.0: golden triggers attach to the server messages, others warn trigger-missing', async () => {
  const S = load(FLEET, '1.0.0');
  const T = load(FLEET, '2.0.0');
  const plan = await compilePlan(input([serve(S, T)], { triggers: GOLDEN_TRIGGERS }));
  const ops = opsOf(plan);

  // /notifications is a brand-new channel: every message is added.
  const notifications = plan.protocols[0].operations.filter((o) => o.match.channel === '/notifications');
  assert.deepEqual(notifications.map((o) => o.key).sort(), [
    '/notifications › ackNotice', '/notifications › noticeAcked', '/notifications › noticePublished',
  ]);
  for (const o of notifications) {
    assert.equal(o.classification, 'added', o.key);
    assert.equal(o.decision, 'simulate', o.key);
  }

  const eta = ops.get(ETA);
  assert.equal(eta.kind, 'message');
  assert.equal(eta.direction, 'server');
  assert.equal(eta.routeKey, '/trips/{tripId}|server|etaUpdated');
  assert.equal(eta.classification, 'added');
  assert.deepEqual(eta.triggers, [{ intervalMs: 5000 }]);
  assert.deepEqual(ops.get(NOTICE).triggers, [{ onConnect: true }]);

  // Server-direction operations carry triggers (empty when none); client ones do not.
  for (const o of plan.protocols[0].operations) {
    if (o.direction === 'server') assert.ok(Array.isArray(o.triggers), o.key);
    else assert.equal(o.triggers, undefined, o.key);
  }

  // trigger-missing for every other added server message.
  const m = missing(plan);
  assert.ok(m.includes('/trips/{tripId} › chatMessageReceived'));
  assert.ok(m.includes('/ops/zones/{zoneId} › pricingUpdated'));
  assert.ok(!m.includes(ETA));
  assert.ok(!m.includes(NOTICE));
  const expected = plan.protocols[0].operations
    .filter((o) => o.direction === 'server' && o.classification === 'added' && o.key !== ETA && o.key !== NOTICE)
    .map((o) => o.key)
    .sort();
  assert.deepEqual(m, expected);
  for (const w of plan.warnings.filter((x) => x.code === 'trigger-missing')) {
    assert.equal(typeof w.message, 'string');
    assert.ok(w.message.length > 0);
  }
  // Triggers are a per-operation input, not a plan-wide policy.
  assert.equal(plan.policies.triggers, undefined);
});

test('Fleet 1.0.0 -> 2.0.0: locationUpdate (client) is changed with headingDeg / GeoPoint.accuracyM causes', async () => {
  const S = load(FLEET, '1.0.0');
  const T = load(FLEET, '2.0.0');
  const plan = await compilePlan(input([serve(S, T)], { triggers: GOLDEN_TRIGGERS }));
  const op = opsOf(plan).get('/driver › locationUpdate');
  assert.equal(op.direction, 'client');
  assert.equal(op.classification, 'changed');
  assert.deepEqual(op.match, {
    pattern: pathPattern('/driver').regex.source,
    literalSegments: pathPattern('/driver').literalSegments,
    channel: '/driver',
    message: 'locationUpdate',
    direction: 'client',
  });
  const locations = op.causes.map((c) => c.location);
  assert.ok(locations.some((l) => l.endsWith('payload.headingDeg')), locations.join(', '));
  assert.ok(locations.includes('GeoPoint.accuracyM'), locations.join(', '));
  assert.equal(op.causes.find((c) => c.location === 'GeoPoint.accuracyM').via, 'GeoPoint');
  assert.equal(op.target.name, 'locationUpdate');
  assert.equal(op.supported.name, 'locationUpdate');
});

test('after trigger normalizes to { after, delayMs } and accepts raw durations', async () => {
  const S = load(FLEET, '1.0.0');
  const T = load(FLEET, '2.0.0');
  const plan = await compilePlan(input([serve(S, T)], {
    triggers: [
      ...GOLDEN_TRIGGERS,
      { message: '/trips/{tripId} › chatMessageReceived', after: '/trips/{tripId} › sendChatMessage', delay: 250 },
      { message: '/ops/zones/{zoneId} › pricingUpdated', interval: '2s' },
      { message: '/ops/zones/{zoneId} › pricingUpdated', after: '/ops/zones/{zoneId} › watchZone' },
    ],
  }));
  const ops = opsOf(plan);
  assert.deepEqual(ops.get('/trips/{tripId} › chatMessageReceived').triggers, [
    { after: '/trips/{tripId} › sendChatMessage', delayMs: 250 },
  ]);
  assert.deepEqual(ops.get('/ops/zones/{zoneId} › pricingUpdated').triggers, [
    { intervalMs: 2000 },
    { after: '/ops/zones/{zoneId} › watchZone', delayMs: 0 },
  ]);
  assert.deepEqual(missing(plan), ['/notifications › noticeAcked']);
});

// ── Virtual service ───────────────────────────────────────────────────────────

test('virtual service (supported null): every channel is added and every message simulated', async () => {
  const T = load(FLEET, '2.0.0');
  const plan = await compilePlan(input([serve(null, T)], { triggers: GOLDEN_TRIGGERS }));
  const p = plan.protocols[0];
  assert.equal(p.supported, null);
  assert.equal(p.channels.length, T.spec.channels.length);
  for (const c of p.channels) assert.equal(c.classification, 'added', c.address);
  for (const o of p.operations) {
    assert.equal(o.classification, 'added', o.key);
    assert.equal(o.decision, 'simulate', o.key);
  }
  const ops = opsOf(plan);
  assert.deepEqual(ops.get(ETA).triggers, [{ intervalMs: 5000 }]);
  assert.deepEqual(ops.get(NOTICE).triggers, [{ onConnect: true }]);
  // Every other server message warns trigger-missing.
  const servers = p.operations.filter((o) => o.direction === 'server' && o.key !== ETA && o.key !== NOTICE).map((o) => o.key).sort();
  assert.deepEqual(missing(plan), servers);
});

test('S-only channels are classified removed', async () => {
  const S = load(FLEET, '2.0.0');
  const T = load(FLEET, '1.0.0');
  // T = 1.0.0 is older (server-ahead): /notifications only exists in S.
  const plan = await compilePlan(input([serve(S, T)]));
  const ch = new Map(plan.protocols[0].channels.map((c) => [c.address, c.classification]));
  assert.equal(ch.get('/notifications'), 'removed');
  assert.equal(ch.get('/driver'), 'present');
});

// ── Invalid triggers -> 422 config-invalid ────────────────────────────────────

test('invalid triggers fail compilation with 422 config-invalid and the trigger path', async () => {
  const S = load(FLEET, '1.0.0');
  const T = load(FLEET, '2.0.0');
  const compile = (triggers, extra) => compilePlan(input([serve(S, T)], { triggers }, extra));

  // Unknown message (not in T).
  await rejects(compile([{ message: '/trips/{tripId} › nope', onConnect: true }], { serviceIndex: 3 }),
    'services[3].simulation.triggers[0]', /not a message of the target/);
  // Removed message (only in S) is not in T either.
  await rejects(compile([GOLDEN_TRIGGERS[0], { message: '/ops/zones/{zoneId} › surgeChanged', interval: 1000 }], { serviceIndex: 1 }),
    'services[1].simulation.triggers[1]', /not a message of the target/);
  // Client-direction message.
  await rejects(compile([{ message: '/trips/{tripId} › sendChatMessage', onConnect: true }], { serviceIndex: 2 }),
    'services[2].simulation.triggers[0]', /client/);
  // Server message that is not added (unchanged / changed).
  await rejects(compile([{ message: '/ops/zones/{zoneId} › zoneStats', interval: 1000 }], { serviceIndex: 2 }),
    'services[2].simulation.triggers[0]', /unchanged/);
  await rejects(compile([GOLDEN_TRIGGERS[1], { message: '/driver › jobOffered', onConnect: true }], { serviceIndex: 0 }),
    'services[0].simulation.triggers[1]', /changed/);
  // after must be a client message of the same channel.
  await rejects(compile([{ message: ETA, after: '/driver › locationUpdate' }], { serviceIndex: 2 }),
    'services[2].simulation.triggers[0]', /after/);
  await rejects(compile([{ message: ETA, after: '/trips/{tripId} › tripSnapshot', delay: 10 }], { serviceIndex: 2 }),
    'services[2].simulation.triggers[0]', /after/);
  // Malformed forms (defensive; the config schema rejects these first).
  await rejects(compile([{ message: ETA, onConnect: true, interval: 1000 }], { serviceIndex: 2 }),
    'services[2].simulation.triggers[0]', /exactly one/);
  await rejects(compile([{ message: ETA, interval: 1000, delay: 5 }], { serviceIndex: 2 }),
    'services[2].simulation.triggers[0]', /delay/);
  // Without serviceIndex the path still has the contract shape (index 0).
  await rejects(compile([{ message: '/trips/{tripId} › nope', onConnect: true }]), 'services[0].simulation.triggers[0]');
});

test('several Designer protocols: a trigger without protocol is an error, with protocol it applies', async () => {
  const fleet = serve(load(FLEET, '1.0.0'), load(FLEET, '2.0.0'));
  const store = serve(load(STORE, '1.1.0'), load(STORE, '2.0.0'), { port: 8080 });

  await rejects(compilePlan(input([store, fleet], { triggers: [GOLDEN_TRIGGERS[0]] }, { serviceIndex: 4 })),
    'services[4].simulation.triggers[0]', /protocol/);
  await rejects(compilePlan(input([store, fleet], { triggers: [{ ...GOLDEN_TRIGGERS[0], protocol: 'Nope API' }] }, { serviceIndex: 4 })),
    'services[4].simulation.triggers[0]', /protocol/);
  // A trigger addressed to the REST protocol cannot match a message.
  await rejects(compilePlan(input([store, fleet], { triggers: [{ ...GOLDEN_TRIGGERS[0], protocol: STORE }] }, { serviceIndex: 4 })),
    'services[4].simulation.triggers[0]');

  const plan = await compilePlan(input([store, fleet], {
    triggers: [{ ...GOLDEN_TRIGGERS[0], protocol: FLEET }, { ...GOLDEN_TRIGGERS[1], protocol: fleet.protocolId }],
  }));
  const ops = opsOf(plan, 1);
  assert.deepEqual(ops.get(ETA).triggers, [{ intervalMs: 5000 }]);
  assert.deepEqual(ops.get(NOTICE).triggers, [{ onConnect: true }]);
  assert.equal(plan.protocols[0].channels, undefined);
});

// ── Policies ──────────────────────────────────────────────────────────────────

const M2_DEFAULTS = {
  changedClientPolicy: 'forward',
  changedPushPolicy: 'synthesize',
  strictTransform: false,
  enumMap: {},
  wsRejectClose: null,
};

test('plan.policies carries the WS policy defaults for REST, JSON-RPC and WebSocket plans', async () => {
  const plans = [
    await compilePlan(input([serve(load(STORE, '1.1.0'), load(STORE, '2.0.0'))])),
    await compilePlan(input([serve(load(WALLET, '1.0.0'), load(WALLET, '2.0.0'))])),
    await compilePlan(input([serve(load(FLEET, '1.0.0'), load(FLEET, '2.0.0'))], { triggers: GOLDEN_TRIGGERS })),
    await compilePlan({ runId: 'r', serviceId: 's', serves: [serve(null, load(WALLET, '2.0.0'))] }),
  ];
  for (const plan of plans) {
    for (const [k, v] of Object.entries(M2_DEFAULTS)) assert.deepEqual(plan.policies[k], v, `${plan.protocols[0].type}: ${k}`);
    // Existing keys stay.
    assert.equal(plan.policies.unknownPolicy, 'bypass');
    assert.equal(plan.policies.legacyPathPolicy, 'bypass');
    assert.equal(plan.policies.validateRequests, 'log');
    assert.deepEqual(plan.policies.rejectResponse.wsHandshake, { status: 404 });
  }
  // REST / JSON-RPC plans have no channels and no trigger warnings.
  for (const plan of plans.filter((p) => p.protocols[0].type !== 'websocket')) {
    assert.equal(plan.protocols[0].channels, undefined);
    assert.equal(missing(plan).length, 0);
  }
});

test('configured WS policies override the defaults', async () => {
  const plan = await compilePlan(input([serve(load(FLEET, '1.0.0'), load(FLEET, '2.0.0'))], {
    triggers: GOLDEN_TRIGGERS,
    changedClientPolicy: 'drop',
    changedPushPolicy: 'forward',
    strictTransform: true,
    enumMap: { 'Trip.status': { pending: 'requested' } },
    wsRejectClose: 1008,
  }));
  assert.equal(plan.policies.changedClientPolicy, 'drop');
  assert.equal(plan.policies.changedPushPolicy, 'forward');
  assert.equal(plan.policies.strictTransform, true);
  assert.deepEqual(plan.policies.enumMap, { 'Trip.status': { pending: 'requested' } });
  assert.equal(plan.policies.wsRejectClose, 1008);
});

test('policy defaults are not shared between plans', async () => {
  const a = await compilePlan(input([serve(load(STORE, '1.1.0'), load(STORE, '2.0.0'))]));
  a.policies.enumMap.X = { a: 'b' };
  const b = await compilePlan(input([serve(load(STORE, '1.1.0'), load(STORE, '2.0.0'))]));
  assert.deepEqual(b.policies.enumMap, {});
});
