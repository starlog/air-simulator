// M4 config keys (docs/m4-contracts.md §C): replicas, egress.allow, http2, tls, decoder, loadSampleRate.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import {
  parseConfig, parseEgressRule, BUILTIN_DEFAULTS, TCP_DECODERS, SERVE_TLS_MODES,
} from '../src/config-schema.js';
import { loadConfigFile } from '../../cli/src/load-config.js';

const svc = (extra = {}) => ({
  id: 'shop', image: 'shop:1', serves: [{ protocol: 'http', port: 8080 }], ...extra,
});
const cfg = (extra = {}, service = {}) => ({
  apiVersion: 'airsim/v1', name: 'demo', services: [svc(service)], ...extra,
});
const tlsOn = { run: { tls: { enabled: true } } };
const paths = (r) => r.errors.map((e) => e.path);
const ok = (r) => assert.equal(r.ok, true, JSON.stringify(r.errors));
const fails = (r, path) => {
  assert.equal(r.ok, false, 'expected a validation error');
  assert.ok(paths(r).includes(path), `expected error at ${path}, got ${JSON.stringify(r.errors)}`);
  return r.errors.find((e) => e.path === path);
};
const M4_WARNINGS = ['external-egress', 'tls-passthrough-uninspected'];

// ── Configs without M4 keys ─────────────────────────────────────────────────

test('a config without M4 keys parses as before (no new keys besides the documented defaults)', () => {
  const r = parseConfig(cfg({}, { serves: [{ protocol: 'http', port: 8080 }, { protocol: 'tcp', port: 5432 }] }));
  ok(r);
  assert.deepEqual(r.warnings, []);
  const s = r.config.services[0];
  assert.equal('replicas' in s, false);
  assert.equal('egress' in s, false);
  assert.deepEqual(s.serves, [{ protocol: 'http', port: 8080 }, { protocol: 'tcp', port: 5432 }]);
  assert.equal('tls' in r.config.run, false);
  assert.deepEqual(r.config.run, {
    audit: { onViolation: 'stop' }, cleanupOnFailure: true, keepContainers: false, allowUnsafe: false,
    ttl: 8 * 3600000, idleTimeout: 2 * 3600000, archive: true,
  });
  assert.deepEqual(s.capture, {
    maxBodyBytes: 65536, redact: [], redactDefaults: true, bodySampleRate: 1, fullBody: false,
    fullBodyMaxBytes: 10485760, loadSampleRate: 0.01,
  });
});

// ── services[].replicas ─────────────────────────────────────────────────────

test('replicas: int 1..8 accepted and kept', () => {
  for (const n of [1, 2, 8]) {
    const r = parseConfig(cfg({}, { replicas: n }));
    ok(r);
    assert.equal(r.config.services[0].replicas, n);
  }
});

test('replicas: out of range, non-integer and non-number rejected with path', () => {
  for (const n of [0, 9, -1, 1.5, '2', null]) {
    fails(parseConfig(cfg({}, { replicas: n })), 'services[0].replicas');
  }
});

test('replicas: virtual service rejects replicas > 1, accepts 1', () => {
  const virt = { image: undefined, virtual: true };
  const e = fails(parseConfig(cfg({}, { ...virt, replicas: 2 })), 'services[0].replicas');
  assert.match(e.message, /virtual/);
  ok(parseConfig(cfg({}, { ...virt, replicas: 1 })));
  ok(parseConfig(cfg({}, { virtual: false, replicas: 3 })));
  // The cross check reports alongside structural errors elsewhere.
  const r = parseConfig(cfg({ name: '' }, { ...virt, replicas: 4 }));
  fails(r, 'services[0].replicas');
  fails(r, 'name');
});

// ── services[].egress.allow ─────────────────────────────────────────────────

test('egress.allow: DNS names, wildcards and ports accepted and kept verbatim', () => {
  const allow = [
    'api.example.com', 'payments.example.co.kr:8443', '*.example.com', '*.svc.example.com:443',
    'a-b.c1.io', 'host.docker.internal', 'host.docker.internal:8080', 'x.y:1', 'x.y:65535',
  ];
  const r = parseConfig(cfg({}, { egress: { allow } }));
  ok(r);
  assert.deepEqual(r.config.services[0].egress, { allow });
  ok(parseConfig(cfg({}, { egress: { allow: [] } })));
  ok(parseConfig(cfg({}, { egress: {} })));
});

test('egress.allow: rejected entries carry the entry path', () => {
  const bad = [
    '*', '*:443', // any host
    '10.0.0.1', '10.0.0.1:443', '127.0.0.1', '::1', '[::1]:443', '2001:db8::1', 'fe80::1', // IP literals
    'localhost', 'localhost:8080', // localhost
    'printer.local', 'db.corp.internal', 'metadata.google.internal', '*.svc.local', '*.docker.internal',
    'docker.internal', 'gateway.docker.internal', // private names
    '*.com', 'com', '*', '**.example.com', 'foo.*.com', '*example.com', '*.', 'example.*', // wildcard / label forms
    'Example.com', 'under_score.com', '-lead.com', 'trail-.com', 'a..b', '.example.com', 'example.com.',
    ' example.com', 'https://example.com', 'example.com/path', '',
    'example.com:0', 'example.com:65536', 'example.com:', 'example.com:http', 'example.com:-1', 'example.com:80:80',
  ];
  for (const entry of bad) {
    const r = parseConfig(cfg({}, { egress: { allow: ['ok.example.com', entry] } }));
    const e = fails(r, 'services[0].egress.allow[1]');
    assert.ok(e.message.length > 0, entry);
    assert.equal(paths(r).includes('services[0].egress.allow[0]'), false, entry);
  }
});

test('egress.allow: error messages name the reason', () => {
  const msg = (entry) => fails(parseConfig(cfg({}, { egress: { allow: [entry] } })), 'services[0].egress.allow[0]').message;
  assert.match(msg('*'), /\*/);
  assert.match(msg('192.168.1.10'), /IP/);
  assert.match(msg('[::1]:443'), /IP/);
  assert.match(msg('localhost'), /localhost/);
  assert.match(msg('nas.local'), /\.local/);
  assert.match(msg('vault.internal'), /\.internal/);
  assert.match(msg('*.com'), /two labels/);
  assert.match(msg('example.com:70000'), /port/);
});

test('egress: structural errors (not an array, non-string entry, unknown key)', () => {
  fails(parseConfig(cfg({}, { egress: { allow: 'api.example.com' } })), 'services[0].egress.allow');
  fails(parseConfig(cfg({}, { egress: { allow: [443] } })), 'services[0].egress.allow[0]');
  fails(parseConfig(cfg({}, { egress: { deny: ['a.example.com'] } })), 'services[0].egress.deny');
  fails(parseConfig(cfg({}, { egress: ['a.example.com'] })), 'services[0].egress');
  // egress is a service key, not a tunable.
  fails(parseConfig(cfg({ defaults: { egress: { allow: ['a.example.com'] } } })), 'defaults.egress');
});

test('parseEgressRule: host and ports (default 80 and 443)', () => {
  assert.deepEqual(parseEgressRule('api.example.com'), { host: 'api.example.com', ports: [80, 443] });
  assert.deepEqual(parseEgressRule('api.example.com:8443'), { host: 'api.example.com', ports: [8443] });
  assert.deepEqual(parseEgressRule('*.example.com'), { host: '*.example.com', ports: [80, 443] });
  assert.deepEqual(parseEgressRule('host.docker.internal:9000'), { host: 'host.docker.internal', ports: [9000] });
  for (const bad of ['*', '1.2.3.4', 'localhost', 'a.local', 42, null]) {
    assert.equal(typeof parseEgressRule(bad).error, 'string', String(bad));
  }
});

test('warning external-egress lists the hosts per service', () => {
  const r = parseConfig({
    apiVersion: 'airsim/v1', name: 'demo',
    services: [
      svc({ id: 'shop', egress: { allow: ['api.stripe.com', '*.amazonaws.com:443'] } }),
      svc({ id: 'cart', serves: [{ protocol: 'http', port: 8081 }] }),
      svc({ id: 'mail', serves: [{ protocol: 'http', port: 8082 }], egress: { allow: ['smtp.example.com:587'] } }),
      svc({ id: 'none', serves: [{ protocol: 'http', port: 8083 }], egress: { allow: [] } }),
    ],
  });
  ok(r);
  assert.deepEqual(r.warnings.map((w) => [w.code, w.path]), [
    ['external-egress', 'services[0].egress.allow'],
    ['external-egress', 'services[2].egress.allow'],
  ]);
  assert.match(r.warnings[0].message, /api\.stripe\.com/);
  assert.match(r.warnings[0].message, /\*\.amazonaws\.com:443/);
  assert.match(r.warnings[1].message, /smtp\.example\.com:587/);
  assert.deepEqual(Object.keys(r.warnings[0]).sort(), ['code', 'message', 'path']);
});

// ── serves[].http2 ──────────────────────────────────────────────────────────

test('serves[].http2: boolean on non-tcp serves; rejected on tcp serves and for non-booleans', () => {
  const r = parseConfig(cfg({}, { serves: [{ protocol: 'http', port: 8080, http2: true }, { protocol: 'Online Store API', port: 8081, http2: false }] }));
  ok(r);
  assert.equal(r.config.services[0].serves[0].http2, true);
  assert.equal(r.config.services[0].serves[1].http2, false);
  fails(parseConfig(cfg({}, { serves: [{ protocol: 'http', port: 8080, http2: 'yes' }] })), 'services[0].serves[0].http2');
  const e = fails(parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 5432, http2: true }] })), 'services[0].serves[0].http2');
  assert.match(e.message, /tcp/);
  fails(parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 5432, http2: false }] })), 'services[0].serves[0].http2');
});

// ── serves[].tls and run.tls.enabled ────────────────────────────────────────

test('run.tls.enabled: boolean; unknown keys rejected', () => {
  let r = parseConfig(cfg(tlsOn));
  ok(r);
  assert.deepEqual(r.config.run.tls, { enabled: true });
  r = parseConfig(cfg({ run: { tls: { enabled: false } } }));
  ok(r);
  assert.equal(r.config.run.tls.enabled, false);
  assert.equal(r.config.run.ttl, 8 * 3600000, 'other run defaults still merged');
  fails(parseConfig(cfg({ run: { tls: { enabled: 'yes' } } })), 'run.tls.enabled');
  fails(parseConfig(cfg({ run: { tls: { ca: 'x' } } })), 'run.tls.ca');
  fails(parseConfig(cfg({ run: { tls: true } })), 'run.tls');
});

test('serves[].tls: terminate / passthrough accepted with run.tls.enabled', () => {
  const r = parseConfig(cfg(tlsOn, {
    serves: [{ protocol: 'http', port: 8443, tls: 'terminate' }, { protocol: 'http', port: 9443, tls: 'passthrough' }],
  }));
  ok(r);
  assert.equal(r.config.services[0].serves[0].tls, 'terminate');
  assert.equal(r.config.services[0].serves[1].tls, 'passthrough');
  assert.deepEqual(SERVE_TLS_MODES, ['terminate', 'passthrough']);
});

test('serves[].tls without run.tls.enabled: true is an error at the serve', () => {
  for (const run of [undefined, {}, { tls: {} }, { tls: { enabled: false } }]) {
    const extra = run === undefined ? {} : { run };
    const e = fails(parseConfig(cfg(extra, { serves: [{ protocol: 'http', port: 8443, tls: 'terminate' }] })), 'services[0].serves[0].tls');
    assert.match(e.message, /run\.tls\.enabled/);
  }
  const r = parseConfig(cfg({}, { serves: [{ protocol: 'http', port: 80 }, { protocol: 'http', port: 443, tls: 'passthrough' }] }));
  fails(r, 'services[0].serves[1].tls');
  assert.equal(paths(r).includes('services[0].serves[0].tls'), false);
});

test('serves[].tls: invalid values rejected', () => {
  for (const v of ['mtls', true, 'TERMINATE', null]) {
    fails(parseConfig(cfg(tlsOn, { serves: [{ protocol: 'http', port: 8443, tls: v }] })), 'services[0].serves[0].tls');
  }
});

test('warning tls-passthrough-uninspected for passthrough serves only', () => {
  const r = parseConfig(cfg(tlsOn, {
    serves: [
      { protocol: 'http', port: 8443, tls: 'terminate' },
      { protocol: 'http', port: 9443, tls: 'passthrough' },
    ],
  }));
  ok(r);
  assert.deepEqual(r.warnings.map((w) => [w.code, w.path]), [
    ['tls-passthrough-uninspected', 'services[0].serves[1].tls'],
  ]);
  assert.equal(typeof r.warnings[0].message, 'string');
  // Warnings are reported on invalid configs too (tls without run.tls).
  const bad = parseConfig(cfg({}, { serves: [{ protocol: 'http', port: 9443, tls: 'passthrough' }] }));
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.warnings.map((w) => w.code), ['tls-passthrough-uninspected']);
});

// ── serves[].capture.decoder ────────────────────────────────────────────────

test('tcp serves capture.decoder: mongodb | redis | postgres; defaults merged', () => {
  assert.deepEqual(TCP_DECODERS, ['mongodb', 'redis', 'postgres']);
  assert.deepEqual(BUILTIN_DEFAULTS.tcpCapture, { payload: false, maxBytesPerDirection: 65536, decoder: null });
  for (const d of TCP_DECODERS) {
    const r = parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 27017, capture: { decoder: d } }] }));
    ok(r);
    assert.deepEqual(r.config.services[0].serves[0].capture, { payload: false, maxBytesPerDirection: 65536, decoder: d });
    assert.deepEqual(r.warnings, [], 'decoder alone is not a payload warning');
  }
  const r = parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 6379, capture: { payload: true } }] }));
  ok(r);
  assert.deepEqual(r.config.services[0].serves[0].capture, { payload: true, maxBytesPerDirection: 65536, decoder: null });
  ok(parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 6379, capture: { decoder: null } }] })));
});

test('capture.decoder: unknown values rejected; decoder on a non-tcp serve rejected', () => {
  const p = 'services[0].serves[0].capture';
  for (const d of ['mysql', 'Redis', '', true]) {
    fails(parseConfig(cfg({}, { serves: [{ protocol: 'tcp', port: 1, capture: { decoder: d } }] })), `${p}.decoder`);
  }
  const e = fails(parseConfig(cfg({}, { serves: [{ protocol: 'http', port: 80, capture: { decoder: 'redis' } }] })), p);
  assert.match(e.message, /tcp/);
  fails(parseConfig(cfg({}, { serves: [{ protocol: 'Online Store API', port: 80, capture: { decoder: 'mongodb' } }] })), p);
});

// ── capture.loadSampleRate ──────────────────────────────────────────────────

test('capture.loadSampleRate: default 0.01, inherited from defaults, bounds 0..1', () => {
  assert.equal(BUILTIN_DEFAULTS.capture.loadSampleRate, 0.01);
  let r = parseConfig(cfg());
  ok(r);
  assert.equal(r.config.services[0].capture.loadSampleRate, 0.01);
  r = parseConfig(cfg({ defaults: { capture: { loadSampleRate: 0.5 } } }));
  ok(r);
  assert.equal(r.config.services[0].capture.loadSampleRate, 0.5);
  r = parseConfig(cfg({ defaults: { capture: { loadSampleRate: 0.5 } } }, { capture: { loadSampleRate: 0 } }));
  ok(r);
  assert.equal(r.config.services[0].capture.loadSampleRate, 0);
  ok(parseConfig(cfg({}, { capture: { loadSampleRate: 1 } })));
  for (const v of [-0.1, 1.01, '0.5', null]) {
    fails(parseConfig(cfg({}, { capture: { loadSampleRate: v } })), 'services[0].capture.loadSampleRate');
  }
  fails(parseConfig(cfg({ defaults: { capture: { loadSampleRate: 2 } } })), 'defaults.capture.loadSampleRate');
});

// ── Combined config and golden fixtures ─────────────────────────────────────

test('all M4 keys together', () => {
  const r = parseConfig({
    apiVersion: 'airsim/v1', name: 'm4',
    run: { tls: { enabled: true } },
    defaults: { capture: { loadSampleRate: 0.1 } },
    services: [
      svc({ id: 'api', replicas: 3, egress: { allow: ['api.stripe.com'] }, serves: [{ protocol: 'http', port: 8443, http2: true, tls: 'terminate' }] }),
      svc({ id: 'db', serves: [{ protocol: 'tcp', port: 27017, capture: { decoder: 'mongodb', payload: true } }] }),
    ],
  });
  ok(r);
  const [api, db] = r.config.services;
  assert.equal(api.replicas, 3);
  assert.deepEqual(api.egress.allow, ['api.stripe.com']);
  assert.deepEqual(api.serves[0], { protocol: 'http', port: 8443, http2: true, tls: 'terminate' });
  assert.equal(api.capture.loadSampleRate, 0.1);
  assert.equal(db.serves[0].capture.decoder, 'mongodb');
  assert.deepEqual(r.warnings.map((w) => w.code).sort(), ['external-egress', 'tcp-payload-unmasked']);
});

const M4_FIXTURE_CONFIGS = ['tcp-decoders.yaml', 'replicas.yaml', 'tls.yaml', 'egress-allow.yaml'];

test('M4 fixture configs parse; egress-allow warns external-egress', async () => {
  const dir = fileURLToPath(new URL('../../../examples/golden-store/', import.meta.url));
  for (const f of M4_FIXTURE_CONFIGS) {
    const loaded = await loadConfigFile(join(dir, f), { env: {} });
    assert.deepEqual(loaded.errors, [], f);
    const r = parseConfig(loaded.config);
    assert.equal(r.ok, true, `${f}: ${JSON.stringify(r.errors)}`);
    if (f === 'egress-allow.yaml') assert.ok(r.warnings.some((w) => w.code === 'external-egress'), f);
  }
});

test('examples/golden-store/*.yaml still parse with no new (M4) warnings', async () => {
  const dir = fileURLToPath(new URL('../../../examples/golden-store/', import.meta.url));
  const files = readdirSync(dir).filter((f) => f.endsWith('.yaml'))
    .filter((f) => /^apiVersion:/m.test(readFileSync(join(dir, f), 'utf8')))
    // The M4 fixture configs use the new keys on purpose; they are parsed below.
    .filter((f) => !M4_FIXTURE_CONFIGS.includes(f));
  assert.ok(files.length >= 4, `golden configs found: ${files.join(', ')}`);
  for (const f of files) {
    const loaded = await loadConfigFile(join(dir, f), { env: {} });
    assert.deepEqual(loaded.errors, [], f);
    const r = parseConfig(loaded.config);
    assert.equal(r.ok, true, `${f}: ${JSON.stringify(r.errors)}`);
    assert.deepEqual(r.warnings.filter((w) => M4_WARNINGS.includes(w.code)), [], f);
    for (const s of r.config.services) {
      assert.equal('replicas' in s, false, f);
      assert.equal('egress' in s, false, f);
      assert.equal(s.capture.loadSampleRate, 0.01, f);
    }
  }
});
