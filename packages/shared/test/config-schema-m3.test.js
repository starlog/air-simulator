// M3 config keys (docs/m3-contracts.md §C).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parseConfig, BUILTIN_DEFAULTS } from '../src/config-schema.js';
import { loadConfigFile } from '../../cli/src/load-config.js';

const svc = (extra = {}) => ({
  id: 'shop', image: 'shop:1', serves: [{ protocol: 'http', port: 8080 }], ...extra,
});
const cfg = (extra = {}, service = {}) => ({
  apiVersion: 'airsim/v1', name: 'demo', services: [svc(service)], ...extra,
});
const sim = (simulation) => cfg({}, { simulation });
const paths = (r) => r.errors.map((e) => e.path);
const ok = (r) => assert.equal(r.ok, true, JSON.stringify(r.errors));
const fails = (r, path) => {
  assert.equal(r.ok, false, 'expected a validation error');
  assert.ok(paths(r).includes(path), `expected error at ${path}, got ${JSON.stringify(r.errors)}`);
  return r.errors.find((e) => e.path === path);
};

// ── §C1 protocols[].version ─────────────────────────────────────────────────

test('protocols version accepts latest-pre and current (with allowDraft)', () => {
  ok(parseConfig(cfg({ protocols: [{ ref: 'Online Store API', version: 'latest-pre' }] })));
  ok(parseConfig(cfg({ protocols: [{ ref: 'Online Store API', version: 'latest' }] })));
  ok(parseConfig(cfg({ protocols: [{ ref: 'Online Store API', version: '2.0.0' }] })));
  const r = parseConfig(cfg({ protocols: [{ ref: 'Online Store API', version: 'current', allowDraft: true }] }));
  ok(r);
  assert.deepEqual(r.config.protocols[0], { ref: 'Online Store API', version: 'current', allowDraft: true });
});

test('protocols version current requires allowDraft: true; bad values rejected', () => {
  const e = fails(parseConfig(cfg({ protocols: [{ ref: 'p', version: 'current' }] })), 'protocols[0].version');
  assert.match(e.message, /allowDraft/);
  fails(parseConfig(cfg({ protocols: [{ ref: 'p', version: 'current', allowDraft: false }] })), 'protocols[0].version');
  fails(parseConfig(cfg({ protocols: [{ ref: 'p', version: 'newest' }] })), 'protocols[0].version');
  fails(parseConfig(cfg({ protocols: [{ ref: 'p', version: '1.0.0', allowDraft: 'yes' }] })), 'protocols[0].allowDraft');
});

// ── §C2 simulation ──────────────────────────────────────────────────────────

test('simulation defaults for new keys', () => {
  const r = parseConfig(cfg());
  ok(r);
  const s = r.config.services[0].simulation;
  assert.equal(s.enforceAuth, false);
  assert.equal(s.scopePolicy, 'reject');
  assert.equal(s.stateful, false);
  assert.equal(s.latency, undefined);
  assert.equal(s.faults, undefined);
  assert.equal(s.operationSettings, undefined);
  assert.equal(BUILTIN_DEFAULTS.simulation.enforceAuth, false);
  assert.equal(BUILTIN_DEFAULTS.simulation.scopePolicy, 'reject');
  assert.equal(BUILTIN_DEFAULTS.simulation.stateful, false);
  assert.deepEqual(BUILTIN_DEFAULTS.faults, { status: 503, rpcError: { code: -32000, message: 'injected fault' } });
});

test('changedPolicy adapt, validateRequests enforce, enforceAuth, scopePolicy, stateful', () => {
  const r = parseConfig(sim({ changedPolicy: 'adapt', validateRequests: 'enforce', enforceAuth: true, scopePolicy: 'unknown', stateful: true }));
  ok(r);
  const s = r.config.services[0].simulation;
  assert.equal(s.changedPolicy, 'adapt');
  assert.equal(s.validateRequests, 'enforce');
  assert.equal(s.enforceAuth, true);
  assert.equal(s.scopePolicy, 'unknown');
  assert.equal(s.stateful, true);
  // Existing values still accepted.
  for (const v of ['simulate', 'bypass']) ok(parseConfig(sim({ changedPolicy: v })));
  for (const v of ['off', 'log']) ok(parseConfig(sim({ validateRequests: v })));
  fails(parseConfig(sim({ changedPolicy: 'transform' })), 'services[0].simulation.changedPolicy');
  fails(parseConfig(sim({ validateRequests: 'strict' })), 'services[0].simulation.validateRequests');
  fails(parseConfig(sim({ enforceAuth: 'yes' })), 'services[0].simulation.enforceAuth');
  fails(parseConfig(sim({ scopePolicy: 'bypass' })), 'services[0].simulation.scopePolicy');
  fails(parseConfig(sim({ stateful: 1 })), 'services[0].simulation.stateful');
});

test('new simulation keys are inherited from defaults', () => {
  const r = parseConfig(cfg({ defaults: { simulation: { enforceAuth: true, scopePolicy: 'unknown', stateful: true, changedPolicy: 'adapt' } } }));
  ok(r);
  const s = r.config.services[0].simulation;
  assert.equal(s.enforceAuth, true);
  assert.equal(s.scopePolicy, 'unknown');
  assert.equal(s.stateful, true);
  assert.equal(s.changedPolicy, 'adapt');
  fails(parseConfig(cfg({ defaults: { simulation: { scopePolicy: 'x' } } })), 'defaults.simulation.scopePolicy');
});

test('latency: fixedMs or minMs/maxMs, durations normalized to ms', () => {
  let r = parseConfig(sim({ latency: { fixedMs: 150 } }));
  ok(r);
  assert.deepEqual(r.config.services[0].simulation.latency, { fixedMs: 150 });
  r = parseConfig(sim({ latency: { minMs: '100ms', maxMs: '1.5s' } }));
  ok(r);
  assert.deepEqual(r.config.services[0].simulation.latency, { minMs: 100, maxMs: 1500 });
  r = parseConfig(sim({ latency: { fixedMs: '2s' } }));
  ok(r);
  assert.deepEqual(r.config.services[0].simulation.latency, { fixedMs: 2000 });
  ok(parseConfig(sim({ latency: { minMs: 50, maxMs: 50 } })));
});

test('latency rejections', () => {
  const p = 'services[0].simulation.latency';
  fails(parseConfig(sim({ latency: { fixedMs: 10, minMs: 1, maxMs: 2 } })), p);
  fails(parseConfig(sim({ latency: { minMs: 10 } })), p);
  fails(parseConfig(sim({ latency: {} })), p);
  fails(parseConfig(sim({ latency: { minMs: 200, maxMs: 100 } })), `${p}.maxMs`);
  fails(parseConfig(sim({ latency: { fixedMs: 'soon' } })), `${p}.fixedMs`);
  fails(parseConfig(sim({ latency: { fixedMs: -1 } })), `${p}.fixedMs`);
  fails(parseConfig(sim({ latency: { fixedMs: 1, jitterMs: 2 } })), `${p}.jitterMs`);
});

test('faults: rate 0..1, status/rpcError defaults filled', () => {
  let r = parseConfig(sim({ faults: { rate: 0.25 } }));
  ok(r);
  assert.deepEqual(r.config.services[0].simulation.faults, {
    rate: 0.25, status: 503, rpcError: { code: -32000, message: 'injected fault' },
  });
  r = parseConfig(sim({ faults: { rate: 1, status: 500, rpcError: { code: -32099, message: 'boom' } } }));
  ok(r);
  assert.deepEqual(r.config.services[0].simulation.faults, { rate: 1, status: 500, rpcError: { code: -32099, message: 'boom' } });
  ok(parseConfig(sim({ faults: { rate: 0 } })));
});

test('faults rejections', () => {
  const p = 'services[0].simulation.faults';
  fails(parseConfig(sim({ faults: {} })), `${p}.rate`);
  fails(parseConfig(sim({ faults: { rate: 1.5 } })), `${p}.rate`);
  fails(parseConfig(sim({ faults: { rate: -0.1 } })), `${p}.rate`);
  fails(parseConfig(sim({ faults: { rate: 0.1, status: 99 } })), `${p}.status`);
  fails(parseConfig(sim({ faults: { rate: 0.1, status: 600 } })), `${p}.status`);
  fails(parseConfig(sim({ faults: { rate: 0.1, rpcError: { code: 'x', message: 'm' } } })), `${p}.rpcError.code`);
  fails(parseConfig(sim({ faults: { rate: 0.1, rpcError: { code: 1 } } })), `${p}.rpcError.message`);
  fails(parseConfig(sim({ faults: { rate: 0.1, delay: 1 } })), `${p}.delay`);
});

test('latency/faults under defaults are inherited and replaced (not merged) by the service', () => {
  let r = parseConfig(cfg({ defaults: { simulation: { latency: { fixedMs: 100 }, faults: { rate: 0.1, status: 502 } } } }));
  ok(r);
  let s = r.config.services[0].simulation;
  assert.deepEqual(s.latency, { fixedMs: 100 });
  assert.deepEqual(s.faults, { rate: 0.1, status: 502, rpcError: { code: -32000, message: 'injected fault' } });

  r = parseConfig(cfg(
    { defaults: { simulation: { latency: { fixedMs: 100 }, faults: { rate: 0.1, status: 502 } } } },
    { simulation: { latency: { minMs: 10, maxMs: 20 }, faults: { rate: 0.5 } } },
  ));
  ok(r);
  s = r.config.services[0].simulation;
  assert.deepEqual(s.latency, { minMs: 10, maxMs: 20 });
  assert.deepEqual(s.faults, { rate: 0.5, status: 503, rpcError: { code: -32000, message: 'injected fault' } });
});

test('operationSettings: service level, per-operation latency/faults', () => {
  const r = parseConfig(sim({
    operationSettings: [
      { operation: 'GET /products', latency: { fixedMs: '300ms' } },
      { operation: 'ledger.transfer', protocol: 'Wallet Ledger RPC', faults: { rate: 1 } },
    ],
  }));
  ok(r);
  const os = r.config.services[0].simulation.operationSettings;
  assert.deepEqual(os[0], { operation: 'GET /products', latency: { fixedMs: 300 } });
  assert.deepEqual(os[1], {
    operation: 'ledger.transfer', protocol: 'Wallet Ledger RPC',
    faults: { rate: 1, status: 503, rpcError: { code: -32000, message: 'injected fault' } },
  });
});

test('operationSettings rejections and defaults-level ban', () => {
  const p = 'services[0].simulation.operationSettings';
  fails(parseConfig(sim({ operationSettings: [{ latency: { fixedMs: 1 } }] })), `${p}[0].operation`);
  fails(parseConfig(sim({ operationSettings: [{ operation: 'GET /a' }] })), `${p}[0]`);
  fails(parseConfig(sim({ operationSettings: [{ operation: 'GET /a', latency: { minMs: 5 } }] })), `${p}[0].latency`);
  fails(parseConfig(sim({ operationSettings: [{ operation: 'GET /a', faults: { rate: 2 } }] })), `${p}[0].faults.rate`);
  fails(parseConfig(sim({ operationSettings: [{ operation: 'GET /a', decision: 'bypass', faults: { rate: 1 } }] })), `${p}[0].decision`);
  fails(parseConfig(sim({ operationSettings: {} })), p);
  const e = fails(parseConfig(cfg({ defaults: { simulation: { operationSettings: [{ operation: 'GET /a', faults: { rate: 1 } }] } } })),
    'defaults.simulation.operationSettings');
  assert.match(e.message, /only allowed on a service/);
});

test('stubs[].match: headers, query, body JSON paths', () => {
  const stubs = [
    { operation: 'GET /products', match: { headers: { 'X-Tenant': 'a' }, query: { page: '2', limit: 10, all: true } }, respond: { status: 200 } },
    { operation: 'POST /orders', match: { body: { '$.items[0].productId': 'p-1', '$.total': 10 } }, respond: { status: 201 } },
    { operation: 'POST /orders', respond: { status: 500 } },
  ];
  const r = parseConfig(sim({ stubs }));
  ok(r);
  assert.deepEqual(r.config.services[0].simulation.stubs, stubs);
  const p = 'services[0].simulation.stubs[0].match';
  const st = (match) => sim({ stubs: [{ operation: 'GET /a', match, respond: {} }] });
  fails(parseConfig(st({ headers: { a: 1 } })), `${p}.headers.a`);
  fails(parseConfig(st({ query: { a: { b: 1 } } })), `${p}.query.a`);
  fails(parseConfig(st({ body: { 'items.id': 1 } })), `${p}.body.items.id`);
  fails(parseConfig(st({ cookies: { a: 'b' } })), `${p}.cookies`);
  ok(parseConfig(st({ body: { $: { a: 1 } } })));
});

// ── §C3 capture ─────────────────────────────────────────────────────────────

test('capture defaults: bodySampleRate 1, fullBody false, fullBodyMaxBytes 10 MiB', () => {
  const r = parseConfig(cfg());
  ok(r);
  const c = r.config.services[0].capture;
  assert.equal(c.bodySampleRate, 1);
  assert.equal(c.fullBody, false);
  assert.equal(c.fullBodyMaxBytes, 10485760);
  assert.equal(c.maxBodyBytes, 65536);
  assert.equal(BUILTIN_DEFAULTS.capture.fullBodyMaxBytes, 10485760);
});

test('capture new keys accepted, inherited and rejected', () => {
  let r = parseConfig(cfg({ defaults: { capture: { bodySampleRate: 0.5, fullBody: true } } }, { capture: { fullBodyMaxBytes: 104857600 } }));
  ok(r);
  const c = r.config.services[0].capture;
  assert.equal(c.bodySampleRate, 0.5);
  assert.equal(c.fullBody, true);
  assert.equal(c.fullBodyMaxBytes, 104857600);
  r = parseConfig(cfg({}, { capture: { fullBodyMaxBytes: '20m' } }));
  ok(r);
  assert.equal(r.config.services[0].capture.fullBodyMaxBytes, 20 * 1024 * 1024);
  const p = 'services[0].capture';
  fails(parseConfig(cfg({}, { capture: { bodySampleRate: 1.1 } })), `${p}.bodySampleRate`);
  fails(parseConfig(cfg({}, { capture: { bodySampleRate: -1 } })), `${p}.bodySampleRate`);
  fails(parseConfig(cfg({}, { capture: { fullBody: 'yes' } })), `${p}.fullBody`);
  fails(parseConfig(cfg({}, { capture: { fullBodyMaxBytes: 104857601 } })), `${p}.fullBodyMaxBytes`);
  fails(parseConfig(cfg({}, { capture: { fullBodyMaxBytes: 'lots' } })), `${p}.fullBodyMaxBytes`);
  fails(parseConfig(cfg({ defaults: { capture: { bodySampleRate: 2 } } })), 'defaults.capture.bodySampleRate');
});

// ── §C4 serves[] scope and tcp capture; §C8 warnings ────────────────────────

test('serves[].scope include/exclude selectors', () => {
  const scope = { include: ['tag:Catalog', 'tag:Reviews'], exclude: ['GET /products/*/reviews'] };
  const r = parseConfig(cfg({}, { serves: [{ protocol: 'Online Store API', port: 8080, scope }] }));
  ok(r);
  assert.deepEqual(r.config.services[0].serves[0].scope, scope);
  ok(parseConfig(cfg({}, { serves: [{ protocol: 'Wallet Ledger RPC', port: 7000, scope: { include: ['ns:transfer'] } }] })));
  const p = 'services[0].serves[0].scope';
  fails(parseConfig(cfg({}, { serves: [{ protocol: 'x', port: 1, scope: { include: 'tag:A' } }] })), `${p}.include`);
  fails(parseConfig(cfg({}, { serves: [{ protocol: 'x', port: 1, scope: { include: [''] } }] })), `${p}.include[0]`);
  fails(parseConfig(cfg({}, { serves: [{ protocol: 'x', port: 1, scope: { only: ['tag:A'] } }] })), `${p}.only`);
});

test('tcp serves capture: payload + maxBytesPerDirection defaults, bounds and warning', () => {
  let r = parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 27017, capture: { payload: true } }] }));
  ok(r);
  // M4 (docs/m4-contracts.md §C) adds decoder: null to the tcp capture defaults.
  assert.deepEqual(r.config.services[0].serves[0].capture, { payload: true, maxBytesPerDirection: 65536, decoder: null });
  assert.deepEqual(BUILTIN_DEFAULTS.tcpCapture, { payload: false, maxBytesPerDirection: 65536, decoder: null });
  assert.equal(r.warnings.length, 1);
  assert.equal(r.warnings[0].code, 'tcp-payload-unmasked');
  assert.equal(r.warnings[0].path, 'services[0].serves[0].capture.payload');
  assert.equal(typeof r.warnings[0].message, 'string');

  r = parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 6379, capture: { payload: false, maxBytesPerDirection: 10485760 } }] }));
  ok(r);
  assert.deepEqual(r.config.services[0].serves[0].capture, { payload: false, maxBytesPerDirection: 10485760, decoder: null });
  assert.deepEqual(r.warnings, []);

  // Serves without capture are left untouched.
  r = parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 5432 }] }));
  ok(r);
  assert.deepEqual(r.config.services[0].serves[0], { protocol: 'tcp', port: 5432 });

  const p = 'services[0].serves[0].capture';
  fails(parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 1, capture: { payload: true, maxBytesPerDirection: 10485761 } }] })), `${p}.maxBytesPerDirection`);
  fails(parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 1, capture: { payload: 'yes' } }] })), `${p}.payload`);
  fails(parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 1, capture: { decoder: 'mysql' } }] })), `${p}.decoder`); // M4 accepts mongodb|redis|postgres
  const e = fails(parseConfig(cfg({}, { serves: [{ protocol: 'http', port: 80, capture: { payload: true } }] })), p);
  assert.match(e.message, /tcp/);
});

test('warnings: one per payload-capturing tcp serve; always an array; reported on invalid configs too', () => {
  let r = parseConfig({
    apiVersion: 'airsim/v1', name: 'demo',
    services: [
      svc({ id: 'db', serves: [{ protocol: 'tcp', port: 1, capture: { payload: true } }, { protocol: 'tcp', port: 2 }] }),
      svc({ id: 'cache', serves: [{ protocol: 'tcp', port: 3, capture: { payload: true } }] }),
    ],
  });
  ok(r);
  assert.deepEqual(r.warnings.map((w) => [w.code, w.path]), [
    ['tcp-payload-unmasked', 'services[0].serves[0].capture.payload'],
    ['tcp-payload-unmasked', 'services[1].serves[0].capture.payload'],
  ]);
  r = parseConfig(cfg());
  assert.deepEqual(r.warnings, []);
  assert.deepEqual(Object.keys(r).sort(), ['config', 'errors', 'ok', 'warnings']);
  r = parseConfig(cfg({ name: '' }, { serves: [{ protocol: 'tcp', port: 1, capture: { payload: true } }] }));
  assert.equal(r.ok, false);
  assert.equal(r.config, null);
  assert.equal(r.warnings.length, 1);
  assert.deepEqual(parseConfig('nope').warnings, []);
});

// ── §C5 service keys ────────────────────────────────────────────────────────

test('tmpfs, user, labels, secretEnv, pullPolicy accepted and kept', () => {
  const r = parseConfig(cfg({}, {
    tmpfs: { '/tmp': 'rw,size=64m', '/run': '' },
    user: '1000:1000',
    labels: { 'com.example.team': 'store', tier: 'api' },
    secretEnv: { DB_PASSWORD: 's3cret' },
    pullPolicy: 'ifNotPresent',
  }));
  ok(r);
  const s = r.config.services[0];
  assert.deepEqual(s.tmpfs, { '/tmp': 'rw,size=64m', '/run': '' });
  assert.equal(s.user, '1000:1000');
  assert.deepEqual(s.labels, { 'com.example.team': 'store', tier: 'api' });
  assert.deepEqual(s.secretEnv, { DB_PASSWORD: 's3cret' });
  assert.equal(s.pullPolicy, 'ifNotPresent');
});

test('pullPolicy defaults to never and is inherited from defaults', () => {
  let r = parseConfig(cfg());
  ok(r);
  assert.equal(r.config.services[0].pullPolicy, 'never');
  assert.equal(BUILTIN_DEFAULTS.pullPolicy, 'never');
  r = parseConfig(cfg({ defaults: { pullPolicy: 'ifNotPresent' } }));
  ok(r);
  assert.equal(r.config.services[0].pullPolicy, 'ifNotPresent');
  fails(parseConfig(cfg({}, { pullPolicy: 'always' })), 'services[0].pullPolicy');
});

test('service key rejections', () => {
  fails(parseConfig(cfg({}, { tmpfs: { tmp: 'rw' } })), 'services[0].tmpfs.tmp');
  fails(parseConfig(cfg({}, { tmpfs: { '/tmp': 64 } })), 'services[0].tmpfs./tmp');
  fails(parseConfig(cfg({}, { tmpfs: ['/tmp'] })), 'services[0].tmpfs');
  fails(parseConfig(cfg({}, { user: '' })), 'services[0].user');
  fails(parseConfig(cfg({}, { user: 1000 })), 'services[0].user');
  fails(parseConfig(cfg({}, { labels: { a: 1 } })), 'services[0].labels.a');
  fails(parseConfig(cfg({}, { secretEnv: { A: 1 } })), 'services[0].secretEnv.A');
});

test('labels with the io.aircode. prefix are a validation error', () => {
  let e = fails(parseConfig(cfg({}, { labels: { 'io.aircode.sim.run': 'x' } })), 'services[0].labels.io.aircode.sim.run');
  assert.match(e.message, /io\.aircode\./);
  e = fails(parseConfig(cfg({}, { labels: { 'IO.AIRCODE.custom': 'x', ok: 'y' } })), 'services[0].labels.IO.AIRCODE.custom');
  assert.match(e.message, /reserved/);
  ok(parseConfig(cfg({}, { labels: { 'io.aircodex': 'x', 'com.io.aircode.x': 'y' } })));
});

test('envFile (and compatFile) are server-side errors: CLI-only local references', () => {
  let e = fails(parseConfig(cfg({}, { envFile: './store.env' })), 'services[0].envFile');
  assert.match(e.message, /envFile/);
  assert.match(e.message, /CLI/);
  e = fails(parseConfig(cfg({ compatFile: './compat.yaml' })), 'compatFile');
  assert.match(e.message, /compatFile/);
  assert.match(e.message, /CLI/);
  e = fails(parseConfig(cfg({}, { compatFile: './compat.yaml' })), 'services[0].compatFile');
  assert.match(e.message, /compatFile/);
});

// ── §C6 run.archive, ui.widgets ─────────────────────────────────────────────

test('run.archive defaults to true and accepts booleans only', () => {
  let r = parseConfig(cfg());
  ok(r);
  assert.equal(r.config.run.archive, true);
  assert.equal(BUILTIN_DEFAULTS.run.archive, true);
  r = parseConfig(cfg({ run: { archive: false } }));
  ok(r);
  assert.equal(r.config.run.archive, false);
  assert.equal(r.config.run.ttl, 8 * 3600000, 'other run defaults kept');
  fails(parseConfig(cfg({ run: { archive: 'no' } })), 'run.archive');
});

test('ui.widgets is a string list', () => {
  const r = parseConfig(cfg({}, { ui: { widgets: ['statusCodes', 'topPaths'] } }));
  ok(r);
  assert.deepEqual(r.config.services[0].ui.widgets, ['statusCodes', 'topPaths']);
  fails(parseConfig(cfg({}, { ui: { widgets: 'statusCodes' } })), 'services[0].ui.widgets');
  fails(parseConfig(cfg({}, { ui: { widgets: [1] } })), 'services[0].ui.widgets[0]');
  fails(parseConfig(cfg({}, { ui: { widgets: [''] } })), 'services[0].ui.widgets[0]');
});

// ── §C7 conformance ─────────────────────────────────────────────────────────

test('conformance.auth.ws and fixtures[].request.wsPayload', () => {
  const conformance = {
    auth: {
      protocol: 'Fleet Dispatch Realtime API',
      headers: { Authorization: 'Bearer t' },
      ws: { message: 'auth › login', payload: { token: 't' } },
    },
    fixtures: [{ operation: 'trips › subscribe', request: { path: '/trips/t-1', wsPayload: { tripId: 't-1' } } }],
  };
  const r = parseConfig(cfg({ conformance }));
  ok(r);
  assert.deepEqual(r.config.conformance.auth, conformance.auth);
  assert.deepEqual(r.config.conformance.fixtures, conformance.fixtures);
  assert.equal(r.config.conformance.timeout, 10000);
  ok(parseConfig(cfg({ conformance: { auth: { ws: { message: 'auth › login' } } } })));
});

test('conformance ws rejections', () => {
  fails(parseConfig(cfg({ conformance: { auth: { ws: { message: 'login', payload: {} } } } })), 'conformance.auth.ws.message');
  fails(parseConfig(cfg({ conformance: { auth: { ws: { payload: {} } } } })), 'conformance.auth.ws.message');
  fails(parseConfig(cfg({ conformance: { auth: { ws: { message: 'a › b', payload: 'x' } } } })), 'conformance.auth.ws.payload');
  fails(parseConfig(cfg({ conformance: { auth: { ws: { message: 'a › b', extra: 1 } } } })), 'conformance.auth.ws.extra');
  fails(parseConfig(cfg({ conformance: { fixtures: [{ operation: 'a › b', request: { path: '/', wsPayload: [1] } }] } })),
    'conformance.fixtures[0].request.wsPayload');
});

// ── Golden examples ─────────────────────────────────────────────────────────

test('examples/golden-store/*.yaml configs still parse', async () => {
  const dir = fileURLToPath(new URL('../../../examples/golden-store/', import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith('.yaml'))
    .filter((f) => /^apiVersion:/m.test(readFileSync(join(dir, f), 'utf8')));
  assert.ok(files.length >= 4, `golden configs found: ${files.join(', ')}`);
  for (const f of files) {
    const loaded = await loadConfigFile(join(dir, f), { env: {} });
    assert.deepEqual(loaded.errors, [], f);
    const r = parseConfig(loaded.config);
    assert.equal(r.ok, true, `${f}: ${JSON.stringify(r.errors)}`);
    assert.ok(Array.isArray(r.warnings), f);
  }
});
