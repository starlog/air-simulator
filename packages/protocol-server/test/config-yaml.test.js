// A stored run config back as YAML: shorter and readable, and it must still mean the same config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import YAML from 'yaml';
import { parseConfig } from '@airsim/shared/config-schema';
import { configToYaml } from '../server/runs/config-yaml.js';

const FIXTURES = new URL('./client/fixtures/', import.meta.url);

/** Every stored config in the recorded responses. */
function recordedConfigs() {
  const out = [];
  const walk = (v, name) => {
    if (Array.isArray(v)) v.forEach((x) => walk(x, name));
    else if (v && typeof v === 'object') {
      if (v.config?.apiVersion === 'airsim/v1') out.push([name, v.config]);
      Object.values(v).forEach((x) => walk(x, name));
    }
  };
  for (const f of readdirSync(FIXTURES).filter((n) => n.endsWith('.json'))) walk(JSON.parse(readFileSync(new URL(f, FIXTURES), 'utf8')), f);
  return out;
}

/** A config as the server stores it. */
function stored(raw) {
  const res = parseConfig(raw);
  assert.deepEqual(res.errors, []);
  return res.config;
}

const roundTrip = (config) => {
  const out = configToYaml(config);
  const { overlay: _o, ...full } = config;
  const res = parseConfig(YAML.parse(out.yaml));
  assert.deepEqual(res.errors, []);
  assert.deepEqual(res.config, parseConfig(full).config);
  return out;
};

const base = { apiVersion: 'airsim/v1', name: 'x' };
const svc = (extra = {}) => ({ id: 'api', image: 'a:1', serves: [{ protocol: 'http', port: 80 }], ...extra });

test('recorded runs: every stored config comes back short, and parses to the same config', () => {
  const configs = recordedConfigs();
  assert.ok(configs.length >= 3, `${configs.length} configs`);
  for (const [name, config] of configs) {
    const out = roundTrip(config);
    assert.equal(out.compact, true, name);
    assert.ok(out.yaml.length < JSON.stringify(config).length, name);
    assert.doesNotMatch(out.yaml, /overlay:|pidsLimit:|stopGracePeriod: 10s/, name);
  }
});

test('what was written comes back in its units, what was not written does not', () => {
  const { yaml } = roundTrip(stored({
    ...base,
    defaults: { resources: { memory: '256m' } },
    run: { ttl: '2h' },
    services: [svc({ startupTimeout: '90s', resources: { memoryReservation: '64m' }, healthcheck: { http: { port: 80 }, interval: '500ms' } })],
  }));
  const parsed = YAML.parse(yaml);
  assert.deepEqual(parsed.defaults, { resources: { memory: '256m' } });
  assert.deepEqual(parsed.run, { ttl: '2h' });
  const s = parsed.services[0];
  assert.equal(s.startupTimeout, '90s');
  assert.deepEqual(s.resources, { memoryReservation: '64m' });
  assert.deepEqual(s.healthcheck, { http: { port: 80 }, interval: '500ms' });
  for (const key of ['virtual', 'env', 'files', 'dependsOn', 'expose', 'consumes', 'metadataOverride', 'proxy', 'capture', 'simulation', 'restart']) {
    assert.ok(!(key in s), key);
  }
  assert.ok(!('protocols' in parsed) && !('compat' in parsed) && !('conformance' in parsed));
});

test('data is left as it is: a "timeout" in a stub body or env stays a number or text', () => {
  const { yaml } = roundTrip(stored({
    ...base,
    services: [svc({
      env: { timeout: '5000', memory: '1024' },
      simulation: { stubs: [{ operation: 'GET /x', respond: { status: 200, body: { timeout: 60000, memory: 1048576 } } }] },
    })],
  }));
  const s = YAML.parse(yaml).services[0];
  assert.deepEqual(s.simulation.stubs[0].respond.body, { timeout: 60000, memory: 1048576 });
  assert.deepEqual(s.env, { timeout: '5000', memory: '1024' });
});

test('a service that differs from defaults keeps it; latency and faults stay whole; a probe kind replaces the inherited one', () => {
  const cases = [
    { defaults: { restart: 'on-failure', simulation: { faults: { rate: 0.5, status: 500 } } }, services: [svc({ restart: 'no', simulation: { faults: { rate: 0.5, status: 400 } } })] },
    { defaults: { simulation: { latency: { fixedMs: '1s' } } }, services: [svc({ simulation: { latency: { minMs: '1s', maxMs: '2s' } } }), svc({ id: 'other', simulation: { latency: { fixedMs: '1s' } } })] },
    { defaults: { healthcheck: { tcp: { port: 80 } } }, services: [svc({ healthcheck: { http: { port: 80 } } }), svc({ id: 'other' })] },
    { defaults: { simulation: { stubs: [{ operation: 'GET /a', respond: { status: 200 } }] } }, services: [svc({ simulation: { stubs: [] } })] },
    { services: [{ id: 'db', image: 'm:1', serves: [{ protocol: 'tcp', port: 27017, capture: { payload: false } }] }, { id: 'virt', virtual: true, serves: [{ protocol: 'http', port: 80 }] }] },
    { run: { audit: { onViolation: 'warn' } }, conformance: { timeout: '3s' }, services: [svc()] },
  ];
  for (const raw of cases) roundTrip(stored({ ...base, ...raw }));
});

test('masked: secrets shown as **** and files without content are reported; the secret text is what the viewer may see', () => {
  const config = stored({ ...base, services: [svc({ secretEnv: { TOKEN: 'real' } })] });
  assert.equal(configToYaml(config).masked, false);
  config.services[0].secretEnv.TOKEN = '****';
  const hidden = configToYaml(config);
  assert.equal(hidden.masked, true);
  assert.match(hidden.yaml, /TOKEN: "\*\*\*\*"/);
  const noFile = stored({ ...base, services: [svc({ files: [{ path: '/a', content: 'x' }] })] });
  delete noFile.services[0].files[0].content;
  noFile.services[0].files[0].size = 1;
  const out = configToYaml(noFile);
  assert.equal(out.masked, true);
  assert.equal(typeof out.yaml, 'string');
});
