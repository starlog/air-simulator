// External egress on the server side (docs/m4-contracts.md §S7 and the externalEgress / dnsStub parts of §P):
// plan.system.externalEgress, DNS stub names for allowed hosts (wildcards kept), the DNS stub enabled for services
// with egress.allow even when SIM_DNS_STUB is off, the private-name check (400 config-invalid unless
// SIM_EGRESS_ALLOW_PRIVATE), proxy env AIRSIM_EGRESS_ALLOW_PRIVATE, run.externalEgress, audit run.external-egress,
// and the fields kept across recompiles (swap, recompile route). Fake docker / store / ingest (as tls-server.test.js),
// real config parser, prepareRun and compiler; runs without egress.allow stay M3-shaped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { compareSemver, parseSemver } from 'protocol-designer/versioning';
import { parseConfig } from '@airsim/shared/config-schema';
import { createRunController } from '../server/runs/controller.js';
import {
  dnsStubNames,
  externalEgressOf,
  externalEgressSummary,
  isPrivateEgressHost,
  validateExternalEgress,
  dnsStubFor,
} from '../server/runs/prepare.js';
import { recompileService } from '../server/runs/recompile.js';
import { createSwap } from '../server/runs/swap.js';
import { planTopology } from '../server/runs/topology.js';
import { HttpError } from '../server/errors.js';
import { loadDesignerFixtures } from './helpers/designer-fixtures.js';

const clone = (v) => (v === undefined ? v : structuredClone(v));

// ── Fakes (tls-server.test.js) ────────────────────────────────────────────────

function setPath(obj, key, value) {
  const parts = key.split('.');
  let o = obj;
  for (const p of parts.slice(0, -1)) {
    if (!o[p] || typeof o[p] !== 'object') o[p] = {};
    o = o[p];
  }
  o[parts[parts.length - 1]] = value;
}

function fakeStore() {
  const runs = new Map();
  const services = new Map();
  const plans = new Map();
  return {
    _runs: runs,
    _services: services,
    _plans: plans,
    runs: {
      async create(doc) {
        const now = new Date();
        const d = { ...clone(doc), createdAt: now, updatedAt: now, statusHistory: [{ status: doc.status, at: now, reason: null }] };
        runs.set(d._id, d);
        return clone(d);
      },
      async get(id) {
        return clone(runs.get(id)) ?? null;
      },
      async list({ status } = {}) {
        let items = [...runs.values()];
        if (status) items = items.filter((r) => (Array.isArray(status) ? status.includes(r.status) : r.status === status));
        return { items: clone(items), nextCursor: null };
      },
      async update(id, patch) {
        const d = runs.get(id);
        if (!d) return null;
        for (const [k, v] of Object.entries(patch)) setPath(d, k, clone(v));
        d.updatedAt = new Date();
        return clone(d);
      },
      async setStatus(id, status, reason) {
        const d = runs.get(id);
        if (!d) return null;
        d.status = status;
        d.statusHistory.push({ status, at: new Date(), reason: reason ?? null });
        return clone(d);
      },
      async delete(id) {
        for (const k of [...services.keys()]) if (k.startsWith(`${id}:`)) services.delete(k);
        return runs.delete(id);
      },
    },
    services: {
      async upsert(runId, serviceId, patch = {}) {
        const key = `${runId}:${serviceId}`;
        const d = services.get(key) || { _id: key, runId, serviceId };
        for (const [k, v] of Object.entries(patch)) setPath(d, k, clone(v));
        services.set(key, d);
        return clone(d);
      },
      async get(runId, serviceId) {
        return clone(services.get(`${runId}:${serviceId}`)) ?? null;
      },
      async listByRun(runId) {
        return clone([...services.values()].filter((s) => s.runId === runId));
      },
      async setStatus(runId, serviceId, status, reason) {
        return this.upsert(runId, serviceId, { status, statusReason: reason ?? null });
      },
      async setTokenHash(runId, serviceId, tokenHash) {
        return this.upsert(runId, serviceId, { tokenHash });
      },
    },
    plans: {
      async save(plan) {
        const d = { ...clone(plan), _id: `${plan.runId}:${plan.serviceId}:${plan.revision}` };
        plans.set(d._id, d);
        return d;
      },
      async latest(runId, serviceId) {
        const list = [...plans.values()].filter((p) => p.runId === runId && p.serviceId === serviceId);
        return list.sort((a, b) => b.revision - a.revision)[0] ?? null;
      },
    },
  };
}

function fakeCatalog() {
  const fixtures = loadDesignerFixtures();
  const find = (ref) => {
    const key = String(ref).toLowerCase();
    const list = fixtures.filter((f) => f.protocolId === ref || f.name.toLowerCase() === key);
    if (!list.length) throw new HttpError(404, 'protocol-not-found', `Protocol "${ref}" not found`);
    return list;
  };
  const snap = (f) => ({
    protocolId: f.protocolId,
    name: f.name,
    type: f.type,
    version: f.version,
    description: f.description ?? '',
    spec: f.spec,
    versionDocId: `vd-${f.protocolId}-${f.version}`,
    specHash: `hash-${f.version}`,
  });
  return {
    async resolveProtocol(ref) {
      const f = find(ref)[0];
      return { _id: f.protocolId, name: f.name, type: f.type };
    },
    async releasedVersionStrings(protocolId) {
      return find(protocolId).map((f) => f.version).sort((a, b) => compareSemver(b, a));
    },
    async getVersion(ref, version) {
      const list = find(ref);
      let wanted = version;
      if (!version || version === 'latest') {
        wanted = list.map((f) => f.version).filter((v) => !parseSemver(v).pre.length).sort((a, b) => compareSemver(b, a))[0];
      }
      const f = list.find((x) => x.version === wanted);
      if (!f) throw new HttpError(404, 'version-not-found', `Version ${wanted} of "${ref}" not found`);
      return snap(f);
    },
  };
}

function imageInspect(id, labels = {}) {
  return { Id: id, Os: 'linux', Architecture: 'arm64', RepoTags: [], Config: { Labels: labels, Env: [] } };
}

const STORE_LABELS = {
  'io.aircode.sim.server.name': 'store-api',
  'io.aircode.sim.server.version': '3.6.0',
  'io.aircode.sim.protocols': JSON.stringify([{ name: 'Online Store API', version: '1.1.0' }]),
};
const WEB_LABELS = { 'io.aircode.sim.server.name': 'web', 'io.aircode.sim.server.version': '1.0.0' };

/**
 * Fake docker with named volumes (auto-created by `mounts`), the Docker event stream and a putFiles that follows
 * the engine: a read-only rootfs accepts an archive only when the extraction path is a mounted volume.
 */
function fakeDocker() {
  const calls = [];
  const containers = new Map();
  const networks = new Map();
  const volumes = new Map();
  const images = {
    'aircode/air-proxy:0.1.0': imageInspect('sha256:proxy'),
    'acme/store:1': imageInspect('sha256:store-v1', STORE_LABELS),
    'acme/web:1': imageInspect('sha256:web-v1', WEB_LABELS),
    'acme/ext:1': imageInspect('sha256:ext-v1', WEB_LABELS),
  };
  let seq = 0;
  const matches = (labels, filter) => {
    const [k, v] = filter.split('=');
    return labels && k in labels && (v === undefined || labels[k] === v);
  };
  const missing = (id) => new HttpError(502, 'docker-error', `(HTTP code 404) no such container - No such container: ${id}`, { engineStatus: 404 });
  const d = {
    calls,
    containers,
    networks,
    volumes,
    images,
    puts: [], // { name, role, path, state, files }
    byName: (name) => [...containers.values()].find((c) => c.name === name),
    async imageInspect(ref) {
      calls.push(['imageInspect', ref]);
      return images[ref] ? clone(images[ref]) : null;
    },
    async createNetwork(spec) {
      calls.push(['createNetwork', spec.name]);
      networks.set(spec.name, { ...spec, id: `net-${spec.name}` });
      return `net-${spec.name}`;
    },
    async removeNetwork(name) {
      calls.push(['removeNetwork', name]);
      networks.delete(name);
    },
    async removeVolume(name) {
      calls.push(['removeVolume', name]);
      if ([...containers.values()].some((c) => (c.spec.mounts || []).some((m) => m.source === name))) {
        throw new HttpError(502, 'docker-error', `volume ${name} is in use`, { engineStatus: 409 });
      }
      return volumes.delete(name);
    },
    async listByLabel(label) {
      return {
        containers: [...containers.values()]
          .filter((c) => matches(c.spec.labels, label))
          .map((c) => ({ Id: c.id, Names: [`/${c.name}`], Labels: c.spec.labels, State: c.state, Ports: [] })),
        networks: [...networks.values()]
          .filter((n) => matches(n.labels, label))
          .map((n) => ({ Id: n.id, Name: n.name, Labels: n.labels, IPAM: { Config: [{ Subnet: n.subnet }] } })),
        volumes: [...volumes.values()].filter((v) => matches(v.Labels, label)).map(clone),
      };
    },
    async createContainer(spec) {
      const id = `c${++seq}`;
      calls.push(['createContainer', spec.name, spec.labels['io.aircode.sim.role']]);
      for (const m of spec.mounts || []) {
        if ((m.type || 'volume') === 'volume' && !volumes.has(m.source)) volumes.set(m.source, { Name: m.source, Labels: { ...(m.labels || {}) } });
      }
      const nets = {};
      if (spec.network?.name) nets[spec.network.name] = { IPAddress: spec.network.ip, Aliases: spec.network.aliases || [] };
      containers.set(id, { id, name: spec.name, spec: clone(spec), state: 'created', networks: nets, files: [] });
      return id;
    },
    async connectNetwork(id, name, { ip, aliases } = {}) {
      calls.push(['connectNetwork', containers.get(id).name, name]);
      containers.get(id).networks[name] = { IPAddress: ip, Aliases: aliases || [] };
    },
    async putFiles(id, files, { path = '/' } = {}) {
      const c = containers.get(id);
      if (!c) throw missing(id);
      calls.push(['putFiles', c.name, path]);
      const mounted = (c.spec.mounts || []).some((m) => m.target === path);
      if (c.spec.readonlyRootfs && !mounted) {
        throw new HttpError(502, 'docker-error', '(HTTP code 400) client error, bad parameters - container rootfs is marked read-only', { engineStatus: 400 });
      }
      d.puts.push({ name: c.name, role: c.spec.labels['io.aircode.sim.role'], path, state: c.state, files: clone(files) });
      c.files.push(...files.map((f) => ({ ...f, dir: path })));
    },
    async start(id) {
      const c = containers.get(id);
      if (!c) throw missing(id);
      calls.push(['start', c.name]);
      c.state = 'running';
    },
    async stop(id) {
      const c = containers.get(id);
      calls.push(['stop', c?.name ?? id]);
      if (c) c.state = 'exited';
    },
    async remove(id) {
      calls.push(['remove', containers.get(id)?.name ?? id]);
      containers.delete(id);
    },
    async inspectContainer(id) {
      const c = containers.get(id);
      if (!c) throw missing(id);
      return {
        Id: c.id,
        Name: `/${c.name}`,
        RestartCount: 0,
        State: { Status: c.state, Running: c.state === 'running', Restarting: false, ExitCode: c.state === 'exited' ? 137 : 0 },
        HostConfig: { NetworkMode: c.spec.network?.name, PortBindings: {} },
        NetworkSettings: { Networks: clone(c.networks), Ports: {} },
      };
    },
    async logs() {
      return '';
    },
    subscriptions: [],
    async events(opts) {
      calls.push(['events', opts]);
      const stream = new PassThrough({ objectMode: true });
      d.subscriptions.push({ opts, stream });
      return stream;
    },
  };
  return d;
}

function fakeIngest(docker, store) {
  const ing = {
    revoked: [],
    sent: [],
    async issueToken(runId, serviceId) {
      await store.services.setTokenHash(runId, serviceId, `hash-${serviceId}`);
      return `tok-${serviceId}`;
    },
    async waitForProxyReady() {
      return true;
    },
    control: {
      connected: () => true,
      async send(runId, serviceId, command) {
        ing.sent.push({ runId, serviceId, command: clone(command) });
        return { ok: true };
      },
    },
    async revokeRun(runId) {
      ing.revoked.push(runId);
    },
  };
  return ing;
}


function setup({ config: serverConfig = {} } = {}) {
  const store = fakeStore();
  const docker = fakeDocker();
  const ingest = fakeIngest(docker, store);
  const frames = [];
  const audits = [];
  const ctx = {
    config: {
      proxyImage: 'aircode/air-proxy:0.1.0',
      exposeHost: '127.0.0.1',
      exposePortRange: [20000, 20010],
      ingestUrlForProxies: 'http://host.docker.internal:4310',
      subnetPool: '10.231.0.0/16',
      maxRuns: 10,
      allowedRegistries: [],
      registryAuth: {},
      dnsStub: false,
      egressAllowPrivate: false,
      serverPlatform: 'linux/arm64',
      ...serverConfig,
    },
    store,
    docker,
    ingest,
    hub: { publish(runId, type, data) { frames.push({ runId, type, data: clone(data) }); } },
    catalog: fakeCatalog(),
    images: { async markUsed() {} },
    team: { audit: { async record(r) { audits.push(clone(r)); } } },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    controllerOptions: { healthPollMs: 5, auditIntervalMs: 3600000, flushTimeoutMs: 100, proxyReadyTimeoutMs: 1000, dieVerifyMs: 20 },
  };
  const controller = createRunController(ctx);
  ctx.controller = controller;
  ctx.swap = createSwap(ctx);
  return { ctx, store, docker, ingest, frames, audits, controller };
}

// The CDN port must not be a serve port of another service (store serves 8443): the config validation rejects overlaps.
const DEFAULT_ALLOW = ['api.example.com', '*.cdn.example.net:9443', 'api.example.com:8080'];

/** web (http 3000, optional egress.allow) calls store (Online Store API 8443). */
function egressConfig({ allow = DEFAULT_ALLOW } = {}) {
  const raw = {
    apiVersion: 'airsim/v1',
    name: 'egress',
    protocols: [{ ref: 'Online Store API', version: '2.0.0' }],
    services: [
      { id: 'web', image: 'acme/web:1', serves: [{ protocol: 'http', port: 3000 }], ...(allow ? { egress: { allow } } : {}) },
      { id: 'store', image: 'acme/store:1', serves: [{ protocol: 'Online Store API', port: 8443 }] },
    ],
  };
  const r = parseConfig(raw);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  if (allow) assert.ok(r.warnings.some((w) => w.code === 'external-egress'));
  return r.config;
}

const OWNER = { kind: 'user', id: 'u1', email: 'dev@example.com' };

async function startRun(env, config) {
  const { runId } = await env.controller.createRun(config, { name: 'egress', owner: OWNER });
  const run = await env.controller.settled(runId);
  assert.equal(run.status, 'running', JSON.stringify(run.error));
  return runId;
}

const proxyOf = (env, runId, svc) => env.docker.byName(`airsim_${runId}_${svc}_proxy`);
const targetOf = (env, runId, svc) => env.docker.byName(`airsim_${runId}_${svc}`);
const svcProxyIp = (run, svc) => run.topology.services.find((t) => t.serviceId === svc).networks.svc.proxyIp;

/** Asserts a rejected promise / throwing call is the §S7 400 config-invalid at `path`. */
function isPrivateRejection(path) {
  return (err) => {
    assert.ok(err instanceof HttpError, String(err));
    assert.equal(err.status, 400);
    assert.equal(err.code, 'config-invalid');
    assert.equal(err.details.path, path);
    assert.equal(err.details.errors[0].path, path);
    assert.match(err.details.errors[0].message, /SIM_EGRESS_ALLOW_PRIVATE/);
    return true;
  };
}

// ── Helpers (prepare.js) ──────────────────────────────────────────────────────

test('externalEgressOf merges rules per host (default ports 80/443), keeps wildcards; null without egress.allow', () => {
  assert.deepEqual(externalEgressOf({ id: 'web', egress: { allow: DEFAULT_ALLOW } }), {
    allow: [
      { host: 'api.example.com', ports: [80, 443, 8080] },
      { host: '*.cdn.example.net', ports: [9443] },
    ],
    allowPrivate: false,
  });
  assert.deepEqual(externalEgressOf({ egress: { allow: ['host.docker.internal:9099'] } }, { allowPrivate: true }), {
    allow: [{ host: 'host.docker.internal', ports: [9099] }],
    allowPrivate: true,
  });
  assert.equal(externalEgressOf({ id: 'a' }), null);
  assert.equal(externalEgressOf({ id: 'a', egress: { allow: [] } }), null);
  assert.equal(externalEgressOf({ id: 'a', egress: {} }), null);

  assert.deepEqual(externalEgressSummary({ services: [{ id: 'a' }, { id: 'b', egress: { allow: ['x.example.com:443'] } }] }), [
    { serviceId: 'b', hosts: ['x.example.com:443'] },
  ]);
  assert.deepEqual(externalEgressSummary({ services: [{ id: 'a' }] }), []);
  assert.equal(dnsStubFor({ id: 'a' }, { dnsStub: false }), false);
  assert.equal(dnsStubFor({ id: 'a' }, { dnsStub: true }), true);
  assert.equal(dnsStubFor({ id: 'a', egress: { allow: ['x.example.com'] } }, { dnsStub: false }), true);
});

test('isPrivateEgressHost / validateExternalEgress: private names need allowPrivate (400 config-invalid with the path)', () => {
  for (const h of ['host.docker.internal', 'localhost', 'printer.local', 'db.corp.internal', '*.svc.internal', 'nas.home.arpa', 'app.localhost']) {
    assert.equal(isPrivateEgressHost(h), true, h);
  }
  for (const h of ['api.example.com', '*.example.com', 'internal.example.com', 'local.example.org']) {
    assert.equal(isPrivateEgressHost(h), false, h);
  }
  const cfg = { services: [{ id: 'a' }, { id: 'b', egress: { allow: ['api.example.com', 'host.docker.internal:9099'] } }] };
  assert.throws(() => validateExternalEgress(cfg), isPrivateRejection('services[1].egress.allow[1]'));
  assert.doesNotThrow(() => validateExternalEgress(cfg, { allowPrivate: true }));
  assert.doesNotThrow(() => validateExternalEgress({ services: [{ id: 'a' }] }));
  // Entries the schema rejects are refused by the server too (configs that skipped validation).
  assert.throws(() => validateExternalEgress({ services: [{ id: 'a', egress: { allow: ['10.0.0.1'] } }] }, { allowPrivate: true }), (err) => {
    assert.equal(err.status, 400);
    assert.equal(err.code, 'config-invalid');
    assert.equal(err.details.path, 'services[0].egress.allow[0]');
    return true;
  });
});

test('dnsStubNames adds allowed hosts (wildcards kept) to the service ids, all on the proxy svc IP', () => {
  const topo = planTopology({ runId: 'r1', services: [
    { id: 'web', serves: [{ protocol: 'http', port: 3000 }] },
    { id: 'store', serves: [{ protocol: 'rest', port: 8443 }] },
  ] });
  const ip = topo.services[0].networks.svc.proxyIp;
  assert.deepEqual(dnsStubNames(topo, 'web'), { web: ip, store: ip }, 'M3 shape without extra hosts');
  assert.deepEqual(dnsStubNames(topo, 'web', ['api.example.com', '*.cdn.example.net']), {
    web: ip, store: ip, 'api.example.com': ip, '*.cdn.example.net': ip,
  });
});

// ── Controller ────────────────────────────────────────────────────────────────

test('start: plan system fields, DNS names incl. wildcard, DNS stub without SIM_DNS_STUB, run doc and audit', async () => {
  const env = setup();
  const runId = await startRun(env, egressConfig());
  const run = await env.store.runs.get(runId);
  const ip = svcProxyIp(run, 'web');

  const web = await env.store.plans.latest(runId, 'web');
  assert.deepEqual(web.system.externalEgress, {
    allow: [
      { host: 'api.example.com', ports: [80, 443, 8080] },
      { host: '*.cdn.example.net', ports: [9443] },
    ],
    allowPrivate: false,
  });
  assert.deepEqual(web.system.dnsStub, {
    names: { web: ip, store: ip, 'api.example.com': ip, '*.cdn.example.net': ip },
  });
  // store has no egress.allow and SIM_DNS_STUB is off: M3 plan system.
  const store = await env.store.plans.latest(runId, 'store');
  assert.equal('externalEgress' in store.system, false);
  assert.equal('dnsStub' in store.system, false);

  // Proxy env and Target DNS: only the egress service gets the stub; no private flag without the server setting.
  const webProxy = proxyOf(env, runId, 'web').spec.env;
  assert.equal(webProxy.AIRSIM_DNS_STUB, '1');
  assert.equal('AIRSIM_EGRESS_ALLOW_PRIVATE' in webProxy, false);
  const storeProxy = proxyOf(env, runId, 'store').spec.env;
  assert.equal('AIRSIM_DNS_STUB' in storeProxy, false);
  assert.equal('AIRSIM_EGRESS_ALLOW_PRIVATE' in storeProxy, false);
  const driver = env.docker.byName(`airsim_${runId}_driver`).spec.env;
  assert.equal('AIRSIM_DNS_STUB' in driver, false);
  assert.deepEqual(targetOf(env, runId, 'web').spec.dns, [ip]);
  assert.equal('dns' in targetOf(env, runId, 'store').spec, false);

  // Run doc and audit.
  assert.deepEqual(run.externalEgress, [{ serviceId: 'web', hosts: DEFAULT_ALLOW }]);
  const audits = env.audits.filter((a) => a.action === 'run.external-egress');
  assert.equal(audits.length, 1);
  assert.deepEqual(audits[0], {
    actor: { userId: 'u1', email: 'dev@example.com' },
    action: 'run.external-egress',
    target: { kind: 'run', id: runId },
    detail: { services: [{ serviceId: 'web', hosts: DEFAULT_ALLOW }], allowPrivate: false },
    ip: null,
  });
  await env.controller.stopRun(runId);
});

test('SIM_DNS_STUB on: the egress service names include the hosts, other services keep the M3 names', async () => {
  const env = setup({ config: { dnsStub: true } });
  const runId = await startRun(env, egressConfig({ allow: ['*.example.org'] }));
  const run = await env.store.runs.get(runId);
  const webIp = svcProxyIp(run, 'web');
  const storeIp = svcProxyIp(run, 'store');
  assert.deepEqual((await env.store.plans.latest(runId, 'web')).system.dnsStub.names, { web: webIp, store: webIp, '*.example.org': webIp });
  const store = await env.store.plans.latest(runId, 'store');
  assert.deepEqual(store.system.dnsStub.names, { web: storeIp, store: storeIp });
  assert.equal('externalEgress' in store.system, false);
  assert.equal(proxyOf(env, runId, 'store').spec.env.AIRSIM_DNS_STUB, '1');
  assert.deepEqual(targetOf(env, runId, 'store').spec.dns, [storeIp]);
  await env.controller.stopRun(runId);
});

test('private names: 400 config-invalid before anything is stored (createRun and preview) unless SIM_EGRESS_ALLOW_PRIVATE', async () => {
  const env = setup();
  const cfg = egressConfig({ allow: ['api.example.com', 'host.docker.internal:9099'] });
  await assert.rejects(
    env.controller.createRun(cfg, { name: 'p', owner: OWNER }),
    isPrivateRejection('services[0].egress.allow[1]'),
  );
  assert.equal(env.store._runs.size, 0, 'no run created');
  assert.equal(env.audits.length, 0, 'no audit');
  assert.equal(env.docker.calls.filter((c) => c[0] === 'createContainer' || c[0] === 'createNetwork').length, 0);
  await assert.rejects(env.controller.prepare(cfg, { dryRun: true }), isPrivateRejection('services[0].egress.allow[1]'));
});

test('private names allowed with SIM_EGRESS_ALLOW_PRIVATE: allowPrivate in the plan, proxy env, DNS name and audit', async () => {
  const env = setup({ config: { egressAllowPrivate: true } });
  const runId = await startRun(env, egressConfig({ allow: ['host.docker.internal:9099'] }));
  const run = await env.store.runs.get(runId);
  const ip = svcProxyIp(run, 'web');
  const web = await env.store.plans.latest(runId, 'web');
  assert.deepEqual(web.system.externalEgress, { allow: [{ host: 'host.docker.internal', ports: [9099] }], allowPrivate: true });
  assert.equal(web.system.dnsStub.names['host.docker.internal'], ip);
  assert.equal(proxyOf(env, runId, 'web').spec.env.AIRSIM_EGRESS_ALLOW_PRIVATE, '1');
  assert.equal(proxyOf(env, runId, 'web').spec.env.AIRSIM_DNS_STUB, '1');
  // Only services with egress.allow get the private flag.
  assert.equal('AIRSIM_EGRESS_ALLOW_PRIVATE' in proxyOf(env, runId, 'store').spec.env, false);
  assert.deepEqual(run.externalEgress, [{ serviceId: 'web', hosts: ['host.docker.internal:9099'] }]);
  const audit = env.audits.find((a) => a.action === 'run.external-egress');
  assert.equal(audit.detail.allowPrivate, true);

  // Dry-run preview shows the same plan fields.
  const prev = await env.controller.prepare(egressConfig({ allow: ['host.docker.internal:9099'] }), { dryRun: true });
  const pweb = prev.services.find((s) => s.serviceId === 'web');
  assert.deepEqual(pweb.plan.system.externalEgress, { allow: [{ host: 'host.docker.internal', ports: [9099] }], allowPrivate: true });
  assert.equal(typeof pweb.plan.system.dnsStub.names['host.docker.internal'], 'string');
  await env.controller.stopRun(runId);
});

test('recompiles keep externalEgress and the DNS names (swap and the recompile route)', async () => {
  const env = setup();
  const runId = await startRun(env, egressConfig());
  const first = await env.store.plans.latest(runId, 'web');

  const { done } = await env.controller.swapService(runId, 'web', { image: 'acme/ext:1' }, { actor: { kind: 'user', id: 'u1' } });
  assert.equal((await done).status, 'done');
  const swapped = await env.store.plans.latest(runId, 'web');
  assert.ok(swapped.revision > first.revision);
  assert.deepEqual(swapped.system.externalEgress, first.system.externalEgress);
  assert.deepEqual(swapped.system.dnsStub, first.system.dnsStub);
  // The new Target keeps resolving through the stub.
  assert.deepEqual(targetOf(env, runId, 'web').spec.dns, [svcProxyIp(await env.store.runs.get(runId), 'web')]);

  const res = await recompileService(env.ctx, runId, 'web', {});
  assert.ok(res.revision > swapped.revision);
  const recompiled = await env.store.plans.latest(runId, 'web');
  assert.equal(recompiled.revision, res.revision);
  assert.deepEqual(recompiled.system.externalEgress, first.system.externalEgress);
  assert.deepEqual(recompiled.system.dnsStub, first.system.dnsStub);
  await env.controller.stopRun(runId);
});

test('runs without egress.allow are unchanged: no plan fields, no stub, no env, no run field, no audit', async () => {
  const env = setup();
  const runId = await startRun(env, egressConfig({ allow: null }));
  const run = await env.store.runs.get(runId);
  assert.equal('externalEgress' in run, false);
  for (const svc of ['web', 'store']) {
    const plan = await env.store.plans.latest(runId, svc);
    assert.equal('externalEgress' in plan.system, false, svc);
    assert.equal('dnsStub' in plan.system, false, svc);
    const penv = proxyOf(env, runId, svc).spec.env;
    assert.equal('AIRSIM_DNS_STUB' in penv, false);
    assert.equal('AIRSIM_EGRESS_ALLOW_PRIVATE' in penv, false);
    assert.equal('dns' in targetOf(env, runId, svc).spec, false);
  }
  assert.equal(env.audits.filter((a) => a.action === 'run.external-egress').length, 0);

  // The egress run's plan system equals this one apart from the two M4 fields.
  const env2 = setup();
  const runId2 = await startRun(env2, egressConfig());
  const withEgress = clone((await env2.store.plans.latest(runId2, 'web')).system);
  delete withEgress.externalEgress;
  delete withEgress.dnsStub;
  assert.deepEqual(withEgress, (await env.store.plans.latest(runId, 'web')).system);
  await env.controller.stopRun(runId);
  await env2.controller.stopRun(runId2);
});
