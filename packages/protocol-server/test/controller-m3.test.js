// Controller M3 (docs/m3-contracts.md §S5): Target tmpfs/user/labels/secretEnv, DNS stub, proxy spool volumes,
// registry pull decisions, image markUsed, plus serves[].scope / tcp capture reaching the compiler (prepare.js) and
// the docker.js additions (binds/mounts, pull, removeVolume) against a fake Engine API on a unix socket.
// The fakes are copied from controller.test.js and extended locally (volumes, pull, removeVolume).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareSemver, parseSemver } from 'protocol-designer/versioning';
import { parseConfig } from '@airsim/shared/config-schema';
import { createRunController, spoolVolumeName, targetEnv } from '../server/runs/controller.js';
import { pullDecision, registryOf, registryAuthFor, dnsStubNames } from '../server/runs/prepare.js';
import { createDocker, toEngineMounts, toAuthConfig } from '../server/runs/docker.js';
import { HttpError } from '../server/errors.js';
import { loadDesignerFixtures } from './helpers/designer-fixtures.js';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ── Fakes ─────────────────────────────────────────────────────────────────────

const clone = (v) => (v === undefined ? v : structuredClone(v));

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

function imageInspect(id, labels = {}, extra = {}) {
  return { Id: id, Os: 'linux', Architecture: 'arm64', RepoTags: [], Config: { Labels: labels, Env: [], ...(extra.Config || {}) } };
}

const STORE_LABELS = {
  'io.aircode.sim.server.name': 'store-api',
  'io.aircode.sim.server.version': '3.6.0',
  'io.aircode.sim.protocols': JSON.stringify([{ name: 'Online Store API', version: '1.1.0' }]),
};
const WEB_LABELS = { 'io.aircode.sim.server.name': 'web', 'io.aircode.sim.server.version': '1.0.0' };

function defaultImages() {
  return {
    'aircode/air-proxy:0.1.0': imageInspect('sha256:proxy'),
    'acme/store:1': imageInspect('sha256:store-v1', STORE_LABELS),
    'acme/web:1': imageInspect('sha256:web-v1', WEB_LABELS),
    'postgres:16': imageInspect('sha256:pg'),
  };
}

/**
 * Fake docker of controller.test.js extended with named volumes (auto-created by `mounts`, listed by label,
 * removeVolume) and `pull(ref, { auth })` served from `registry` (ref -> inspect).
 */
function fakeDocker({ images = defaultImages(), registry = {}, pullError = null } = {}) {
  const calls = [];
  const containers = new Map();
  const networks = new Map();
  const volumes = new Map();
  let seq = 0;
  const matches = (labels, filter) => {
    const [k, v] = filter.split('=');
    return labels && k in labels && (v === undefined || labels[k] === v);
  };
  const d = {
    calls,
    containers,
    networks,
    volumes,
    images,
    byName: (name) => [...containers.values()].find((c) => c.name === name),
    async imageInspect(ref) {
      calls.push(['imageInspect', ref]);
      return images[ref] ? clone(images[ref]) : null;
    },
    async pull(ref, opts = {}) {
      calls.push(['pull', ref, clone(opts)]);
      if (pullError) throw new HttpError(502, 'docker-error', pullError);
      if (!registry[ref]) throw new HttpError(502, 'docker-error', `manifest for ${ref} not found`);
      images[ref] = clone(registry[ref]);
      return { ref, imageId: registry[ref].Id };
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
        throw new HttpError(502, 'docker-error', `volume ${name} is in use`);
      }
      return volumes.delete(name);
    },
    async listByLabel(label) {
      return {
        containers: [...containers.values()]
          .filter((c) => matches(c.spec.labels, label))
          .map((c) => ({
            Id: c.id,
            Names: [`/${c.name}`],
            Labels: c.spec.labels,
            State: c.state,
            Ports: (c.spec.publish || []).map((p) => ({ PrivatePort: p.containerPort, PublicPort: p.hostPort, Type: 'tcp' })),
          })),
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
      containers.set(id, { id, name: spec.name, spec: clone(spec), state: 'created', networks: nets, files: [], health: null });
      return id;
    },
    async connectNetwork(id, name, { ip, aliases } = {}) {
      calls.push(['connectNetwork', containers.get(id).name, name]);
      containers.get(id).networks[name] = { IPAddress: ip, Aliases: aliases || [] };
    },
    async putFiles(id, files) {
      calls.push(['putFiles', containers.get(id).name]);
      containers.get(id).files.push(...files);
    },
    async start(id) {
      calls.push(['start', containers.get(id).name]);
      containers.get(id).state = 'running';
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
      if (!c) throw new HttpError(502, 'docker-error', `no such container: ${id}`);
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
      return 'proxy: ingest-unreachable';
    },
  };
  return d;
}

function fakeIngest(docker, store) {
  const ing = {
    revoked: [],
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
        docker.calls.push(['control', serviceId, command.type]);
        return { ok: true };
      },
    },
    async revokeRun(runId) {
      ing.revoked.push(runId);
    },
  };
  return ing;
}

function setup({ images, registry, pullError, config: serverConfig, secrets, imagesSvc } = {}) {
  const store = fakeStore();
  const docker = fakeDocker({ images, registry, pullError });
  const ingest = fakeIngest(docker, store);
  const marked = [];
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
      ...(serverConfig || {}),
    },
    store,
    docker,
    ingest,
    hub: { publish() {} },
    catalog: fakeCatalog(),
    secrets,
    images: imagesSvc === undefined ? { async markUsed(id) { marked.push(id); } } : imagesSvc,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    controllerOptions: { healthPollMs: 5, auditIntervalMs: 3600000, flushTimeoutMs: 100, proxyReadyTimeoutMs: 1000 },
  };
  const controller = createRunController(ctx);
  return { ctx, store, docker, ingest, marked, controller };
}

function m3Config(mutate) {
  const raw = {
    apiVersion: 'airsim/v1',
    name: 'm3',
    protocols: [{ ref: 'Online Store API', version: '2.0.0' }],
    services: [
      { id: 'web', image: 'acme/web:1', serves: [{ protocol: 'http', port: 3000 }], dependsOn: [{ service: 'store', condition: 'started' }] },
      {
        id: 'store',
        image: 'acme/store:1',
        serves: [{ protocol: 'Online Store API', port: 8080 }],
        env: { LOG_LEVEL: 'debug', DB_PASSWORD: 'enc:v1:c2VjcmV0LXB3' },
        secretEnv: { API_TOKEN: 'enc:v1:dG9rLTEyMw==', PLAIN_SECRET: 'plain', LOG_LEVEL: 'info' },
        tmpfs: { '/var/cache/store': 'rw,size=16m', '/run': 'rw' },
        user: '1000:1000',
        labels: { team: 'orders', 'com.example.tier': 'backend' },
      },
      { id: 'db', image: 'postgres:16', serves: [{ protocol: 'tcp', port: 5432 }] },
      { id: 'ledger', virtual: true, serves: [{ protocol: 'Wallet Ledger RPC', port: 9000 }] },
    ],
  };
  if (mutate) mutate(raw);
  const r = parseConfig(raw);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return r.config;
}

/** Fake secrets service: 'enc:v1:<base64>' -> decoded text. */
const fakeSecrets = () => ({
  decrypt: (v) => Buffer.from(String(v).slice('enc:v1:'.length), 'base64').toString('utf8'),
});

async function startRunning(env, config = m3Config()) {
  const { runId } = await env.controller.createRun(config, { name: 'm3', owner: { kind: 'user', id: 'u1' } });
  const run = await env.controller.settled(runId);
  return { runId, run };
}

const kinds = (calls, kind) => calls.filter((c) => c[0] === kind);
const specOf = (env, name) => env.docker.byName(name)?.spec;

// ── Container specs ──────────────────────────────────────────────────────────

test('target spec: tmpfs, user, labels under the controller labels, env + decrypted secretEnv', async () => {
  const env = setup({ secrets: fakeSecrets() });
  const { runId, run } = await startRunning(env);
  assert.equal(run.status, 'running', JSON.stringify(run.error));
  const store = specOf(env, `airsim_${runId}_store`);
  assert.deepEqual(store.tmpfs, { '/var/cache/store': 'rw,size=16m', '/run': 'rw' });
  assert.equal(store.user, '1000:1000');
  assert.deepEqual(store.labels, {
    team: 'orders',
    'com.example.tier': 'backend',
    'io.aircode.sim.run': runId,
    'io.aircode.sim.service': 'store',
    'io.aircode.sim.role': 'target',
  });
  // env + secretEnv (secretEnv wins), encrypted values decrypted, plain values untouched.
  assert.deepEqual(store.env, {
    LOG_LEVEL: 'info',
    DB_PASSWORD: 'secret-pw',
    API_TOKEN: 'tok-123',
    PLAIN_SECRET: 'plain',
  });
  assert.equal(store.image, 'sha256:store-v1', 'target image stays pinned to the image id');
  // Services without the new keys keep the M2 spec shape.
  const db = specOf(env, `airsim_${runId}_db`);
  assert.equal(db.user, undefined);
  assert.equal(db.tmpfs, undefined);
  assert.equal(db.dns, undefined, 'no DNS stub unless the server enables it');
  assert.deepEqual(db.labels, { 'io.aircode.sim.run': runId, 'io.aircode.sim.service': 'db', 'io.aircode.sim.role': 'target' });
  assert.deepEqual(db.env, {});
  await env.controller.stopRun(runId);
});

test('targetEnv: without a secrets service values pass through; decrypt failures name the key only', () => {
  const svc = { id: 'x', env: { A: '1' }, secretEnv: { B: 'enc:v1:Zm9v' } };
  assert.deepEqual(targetEnv(svc, undefined), { A: '1', B: 'enc:v1:Zm9v' });
  assert.deepEqual(targetEnv(svc, fakeSecrets()), { A: '1', B: 'foo' });
  assert.throws(() => targetEnv(svc, { decrypt() { throw new Error('bad tag'); } }), (err) => {
    assert.equal(err.code, 'secret-decrypt-failed');
    assert.match(err.message, /could not decrypt B/);
    assert.ok(!err.message.includes('Zm9v'));
    return true;
  });
});

test('proxies: spool env + named volume per proxy (driver included); markUsed on Target start', async () => {
  const env = setup();
  const { runId, run } = await startRunning(env);
  assert.equal(run.status, 'running', JSON.stringify(run.error));
  for (const sid of ['web', 'store', 'db', 'ledger', 'driver']) {
    const name = sid === 'driver' ? `airsim_${runId}_driver` : `airsim_${runId}_${sid}_proxy`;
    const spec = specOf(env, name);
    assert.ok(spec, name);
    assert.equal(spec.env.AIRSIM_SPOOL_DIR, '/spool');
    assert.equal(spec.env.AIRSIM_DNS_STUB, undefined);
    assert.deepEqual(spec.mounts, [{
      type: 'volume',
      source: `airsim_${runId}_${sid}_spool`,
      target: '/spool',
      labels: { 'io.aircode.sim.run': runId, 'io.aircode.sim.service': sid },
    }]);
    assert.equal(spoolVolumeName(runId, sid), `airsim_${runId}_${sid}_spool`);
    assert.equal(spec.readonlyRootfs, true, 'proxy hardening unchanged');
  }
  assert.equal(env.docker.volumes.size, 5);
  // Image GC input: every started Target marks its pinned image id.
  assert.deepEqual([...env.marked].sort(), ['sha256:pg', 'sha256:store-v1', 'sha256:web-v1']);
  // A plan without the DNS stub has no system.dnsStub.
  const plan = await env.store.plans.latest(runId, 'store');
  assert.equal(plan.system.dnsStub, undefined);
  await env.controller.stopRun(runId);
});

test('markUsed: falls back to ctx.imageGc; a failing markUsed never fails the run', async () => {
  const env = setup({ imagesSvc: { async markUsed() { throw new Error('db down'); } } });
  const { runId, run } = await startRunning(env);
  assert.equal(run.status, 'running');
  await env.controller.stopRun(runId);

  const gcMarked = [];
  const env2 = setup({ imagesSvc: null });
  env2.ctx.imageGc = { async markUsed(id) { gcMarked.push(id); } };
  const r2 = await startRunning(env2);
  assert.equal(r2.run.status, 'running');
  assert.ok(gcMarked.includes('sha256:store-v1'));
  await env2.controller.stopRun(r2.runId);
});

// ── DNS stub ─────────────────────────────────────────────────────────────────

test('DNS stub: proxies AIRSIM_DNS_STUB=1, Targets dns = own proxy svc IP, plan names map every service', async () => {
  const env = setup({ config: { dnsStub: true } });
  const { runId, run } = await startRunning(env);
  assert.equal(run.status, 'running', JSON.stringify(run.error));
  const services = ['web', 'store', 'db', 'ledger'];
  const records = new Map((await env.store.services.listByRun(runId)).map((r) => [r.serviceId, r]));
  for (const sid of services) {
    const proxy = specOf(env, `airsim_${runId}_${sid}_proxy`);
    assert.equal(proxy.env.AIRSIM_DNS_STUB, '1', sid);
  }
  assert.equal(specOf(env, `airsim_${runId}_driver`).env.AIRSIM_DNS_STUB, undefined, 'the driver has no Target');
  const topo = run.topology.services;
  for (const sid of ['web', 'store', 'db']) {
    const t = topo.find((x) => x.serviceId === sid);
    const proxyIp = t.networks.svc.proxyIp;
    assert.deepEqual(specOf(env, `airsim_${runId}_${sid}`).dns, [proxyIp], sid);
    // The proxy really owns that IP on the svc network.
    assert.equal(env.docker.byName(`airsim_${runId}_${sid}_proxy`).networks[t.networks.svc.name].IPAddress, proxyIp);
    const plan = await env.store.plans.latest(runId, sid);
    assert.deepEqual(plan.system.dnsStub, { names: Object.fromEntries(services.map((s) => [s, proxyIp])) }, sid);
    assert.ok(records.get(sid));
  }
  // Virtual services (no svc network) map to their sim IP.
  const ledgerPlan = await env.store.plans.latest(runId, 'ledger');
  const ledgerSim = topo.find((x) => x.serviceId === 'ledger').networks.sim.ip;
  assert.deepEqual(Object.values(ledgerPlan.system.dnsStub.names), services.map(() => ledgerSim));
  // dnsStubNames helper used by prepare.
  assert.deepEqual(dnsStubNames(run.topology, 'store'), (await env.store.plans.latest(runId, 'store')).system.dnsStub.names);
  assert.deepEqual(dnsStubNames(run.topology, 'nope'), {});
  await env.controller.stopRun(runId);
});

test('DNS stub: the dry-run preview carries plan dnsStub names too', async () => {
  const env = setup({ config: { dnsStub: true } });
  const prep = await env.controller.prepare(m3Config(), { dryRun: true });
  const web = prep.services.find((s) => s.serviceId === 'web');
  const ip = prep.topology.services.find((t) => t.serviceId === 'web').networks.svc.proxyIp;
  assert.deepEqual(Object.keys(web.plan.system.dnsStub.names).sort(), ['db', 'ledger', 'store', 'web']);
  assert.ok(Object.values(web.plan.system.dnsStub.names).every((v) => v === ip));
});

// ── Pull decisions ───────────────────────────────────────────────────────────

test('pullDecision / registryOf / registryAuthFor', () => {
  assert.equal(registryOf('postgres:16'), 'docker.io');
  assert.equal(registryOf('acme/web:1'), 'docker.io');
  assert.equal(registryOf('registry.acme.io/team/web:1'), 'registry.acme.io');
  assert.equal(registryOf('localhost:5000/web:1'), 'localhost:5000');
  assert.equal(registryOf('localhost/web'), 'localhost');

  const cfg = {
    allowedRegistries: ['registry.acme.io/team', 'localhost:5000', 'docker.io/library'],
    registryAuth: { 'https://registry.acme.io': { username: 'bot', password: 'pw' }, 'index.docker.io': { username: 'hub', password: 'hp' } },
  };
  assert.deepEqual(pullDecision('registry.acme.io/team/web:1', 'never', cfg), { pull: false, reason: 'policy-never', registry: 'registry.acme.io' });
  assert.deepEqual(pullDecision('registry.acme.io/team/web:1', undefined, cfg).reason, 'policy-never');
  assert.deepEqual(pullDecision('registry.acme.io/team/web:1', 'ifNotPresent', cfg), {
    pull: true,
    reason: 'allowed',
    registry: 'registry.acme.io',
    auth: { username: 'bot', password: 'pw', serveraddress: 'registry.acme.io' },
  });
  // Prefix boundaries: 'registry.acme.io/team' does not allow 'registry.acme.io/teamx/...'.
  assert.equal(pullDecision('registry.acme.io/teamx/web:1', 'ifNotPresent', cfg).reason, 'registry-not-allowed');
  assert.equal(pullDecision('registry.acme.io/other/web:1', 'ifNotPresent', cfg).reason, 'registry-not-allowed');
  assert.equal(pullDecision('evil.io/registry.acme.io/team/web', 'ifNotPresent', cfg).pull, false);
  const local = pullDecision('localhost:5000/web:1', 'ifNotPresent', cfg);
  assert.equal(local.pull, true);
  assert.equal(local.auth, undefined, 'no credentials configured for this registry');
  // Docker Hub short refs match their qualified form; hub credentials use the index address.
  const pg = pullDecision('postgres:16', 'ifNotPresent', cfg);
  assert.equal(pg.pull, true);
  assert.deepEqual(pg.auth, { username: 'hub', password: 'hp', serveraddress: 'https://index.docker.io/v1/' });
  assert.equal(pullDecision('acme/web:1', 'ifNotPresent', cfg).pull, false);
  // Comma string form and empty list.
  assert.equal(pullDecision('localhost:5000/web:1', 'ifNotPresent', { allowedRegistries: 'a.io, localhost:5000' }).pull, true);
  assert.equal(pullDecision('localhost:5000/web:1', 'ifNotPresent', {}).reason, 'registry-not-allowed');
  assert.equal(registryAuthFor('x.io/a', null), undefined);
});

const REG_REF = 'registry.acme.io/team/store:1';

function pullConfig(pullPolicy) {
  return m3Config((raw) => {
    const store = raw.services.find((s) => s.id === 'store');
    store.image = REG_REF;
    if (pullPolicy) store.pullPolicy = pullPolicy;
  });
}

test('pull: ifNotPresent + allowed registry pulls the missing image (with auth) and the run starts', async () => {
  const env = setup({
    config: { allowedRegistries: ['registry.acme.io/team'], registryAuth: { 'registry.acme.io': { username: 'bot', password: 'pw' } } },
    registry: { [REG_REF]: imageInspect('sha256:store-pulled', STORE_LABELS) },
  });
  const { runId, run } = await startRunning(env, pullConfig('ifNotPresent'));
  assert.equal(run.status, 'running', JSON.stringify(run.error));
  const pulls = kinds(env.docker.calls, 'pull');
  assert.equal(pulls.length, 1);
  assert.equal(pulls[0][1], REG_REF);
  assert.deepEqual(pulls[0][2], { auth: { username: 'bot', password: 'pw', serveraddress: 'registry.acme.io' } });
  assert.equal(specOf(env, `airsim_${runId}_store`).image, 'sha256:store-pulled');
  const rec = await env.store.services.get(runId, 'store');
  assert.equal(rec.image.id, 'sha256:store-pulled');
  assert.equal(rec.image.pulled, true);
  assert.equal((await env.store.services.get(runId, 'web')).image.pulled, undefined, 'present images are not pulled');
  // Present images are never pulled, whatever the policy.
  const env2 = setup({ config: { allowedRegistries: ['docker.io'] } });
  const r2 = await startRunning(env2, m3Config((raw) => { raw.defaults = { pullPolicy: 'ifNotPresent' }; }));
  assert.equal(r2.run.status, 'running');
  assert.equal(kinds(env2.docker.calls, 'pull').length, 0);
  await env.controller.stopRun(runId);
  await env2.controller.stopRun(r2.runId);
});

test('pull: policy never / registry not allowed / pull failure keep images-missing', async () => {
  const registry = { [REG_REF]: imageInspect('sha256:store-pulled', STORE_LABELS) };
  // Default policy 'never': no pull even though the registry is allowed.
  const env = setup({ config: { allowedRegistries: ['registry.acme.io'] }, registry });
  await assert.rejects(env.controller.prepare(pullConfig(), { dryRun: true }), (err) => {
    assert.equal(err.code, 'images-missing');
    assert.deepEqual(err.details.missing, [{ ref: REG_REF, serviceId: 'store' }]);
    return true;
  });
  assert.equal(kinds(env.docker.calls, 'pull').length, 0);

  // ifNotPresent but the registry is not under SIM_ALLOWED_REGISTRIES.
  const env2 = setup({ config: { allowedRegistries: ['other.io'] }, registry });
  const r2 = await startRunning(env2, pullConfig('ifNotPresent'));
  assert.equal(r2.run.status, 'failed');
  assert.equal(r2.run.error.code, 'images-missing');
  assert.deepEqual(r2.run.error.details.missing, [{ ref: REG_REF, serviceId: 'store', pull: 'registry-not-allowed' }]);
  assert.equal(kinds(env2.docker.calls, 'pull').length, 0);
  assert.equal(kinds(env2.docker.calls, 'createContainer').length, 0);

  // Allowed, but the pull fails.
  const env3 = setup({ config: { allowedRegistries: ['registry.acme.io'] }, registry, pullError: 'unauthorized: authentication required' });
  await assert.rejects(env3.controller.prepare(pullConfig('ifNotPresent'), { dryRun: true }), (err) => {
    assert.equal(err.code, 'images-missing');
    assert.deepEqual(err.details.images, [REG_REF]);
    assert.match(err.details.missing[0].pullError, /unauthorized/);
    return true;
  });
  assert.equal(kinds(env3.docker.calls, 'pull').length, 1);
});

// ── Spool volume cleanup ─────────────────────────────────────────────────────

test('volumes: stop removes every spool volume after the proxies', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  assert.equal(env.docker.volumes.size, 5);
  const mark = env.docker.calls.length;
  const res = await env.controller.stopRun(runId);
  assert.equal(res.cleanup, 'done');
  assert.deepEqual(res.leftovers, []);
  const calls = env.docker.calls.slice(mark);
  const removedVolumes = kinds(calls, 'removeVolume').map((c) => c[1]).sort();
  assert.deepEqual(removedVolumes, ['db', 'driver', 'ledger', 'store', 'web'].map((s) => spoolVolumeName(runId, s)));
  const lastRemove = calls.map((c) => c[0]).lastIndexOf('remove');
  const firstVolume = calls.findIndex((c) => c[0] === 'removeVolume');
  assert.ok(firstVolume > lastRemove, 'volumes are removed after the containers');
  assert.equal(env.docker.volumes.size, 0);
  assert.equal(env.docker.containers.size, 0);
});

test('volumes: keepContainers keeps them as leftovers; prune(runId) and prune() remove them', async () => {
  const env = setup();
  const { runId } = await startRunning(env, m3Config((raw) => { raw.run = { keepContainers: true }; }));
  const res = await env.controller.stopRun(runId);
  assert.equal(res.cleanup, 'skipped');
  const volLeft = res.leftovers.filter((l) => l.kind === 'volume').map((l) => l.name).sort();
  assert.deepEqual(volLeft, ['db', 'driver', 'ledger', 'store', 'web'].map((s) => spoolVolumeName(runId, s)));
  assert.equal(env.docker.volumes.size, 5);
  const pr = await env.controller.prune(runId);
  assert.equal(pr.failed.length, 0, JSON.stringify(pr.failed));
  assert.equal(pr.removed.volumes, 5);
  assert.equal(env.docker.volumes.size, 0);
  assert.equal(env.docker.containers.size, 0);

  // Orphans (run doc gone): grouped with their labelled volumes and removed by prune().
  const env2 = setup();
  const r2 = await startRunning(env2, m3Config((raw) => { raw.run = { keepContainers: true }; }));
  await env2.controller.stopRun(r2.runId);
  env2.store._runs.delete(r2.runId);
  const orphans = await env2.controller.orphans();
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].volumes.length, 5);
  const all = await env2.controller.prune();
  assert.equal(all.removed.volumes, 5);
  assert.equal(env2.docker.volumes.size, 0);
});

test('volumes: deleteRun removes leftover spool volumes; a failed teardown reports a volume leftover', async () => {
  const env = setup();
  const { runId } = await startRunning(env, m3Config((raw) => { raw.run = { keepContainers: true }; }));
  await env.controller.stopRun(runId);
  await env.controller.deleteRun(runId);
  assert.equal(env.docker.volumes.size, 0);
  assert.equal(env.docker.containers.size, 0);

  // A proxy that cannot be removed keeps its volume in use: both are leftovers.
  const env2 = setup();
  const r2 = await startRunning(env2);
  const origRemove = env2.docker.remove;
  env2.docker.remove = async (id) => {
    if (env2.docker.containers.get(id)?.name === `airsim_${r2.runId}_store_proxy`) throw new HttpError(502, 'docker-error', 'busy');
    return origRemove(id);
  };
  const res = await env2.controller.stopRun(r2.runId);
  assert.equal(res.cleanup, 'partial');
  assert.ok(res.leftovers.some((l) => l.kind === 'container' && l.name === `airsim_${r2.runId}_store_proxy`));
  assert.ok(res.leftovers.some((l) => l.kind === 'volume' && l.name === spoolVolumeName(r2.runId, 'store')));
  assert.equal(env2.docker.volumes.size, 1);
});

// ── prepare.js → compiler: serves[].scope and tcp capture ────────────────────

test('prepare: serves[].scope and tcp serves capture reach the compiler', async () => {
  const env = setup();
  const config = m3Config((raw) => {
    raw.services.find((s) => s.id === 'store').serves[0].scope = { include: ['tag:Orders'], exclude: ['POST /orders/{orderId}/cancel'] };
    raw.services.find((s) => s.id === 'db').serves[0].capture = { payload: true, maxBytesPerDirection: 1024 };
  });
  const prep = await env.controller.prepare(config, { dryRun: true });
  const store = prep.services.find((s) => s.serviceId === 'store').plan.protocols[0];
  assert.ok(store.scope, 'protocol scope block present');
  assert.deepEqual(store.scope.include, ['tag:Orders']);
  assert.deepEqual(store.scope.exclude, ['POST /orders/{orderId}/cancel']);
  assert.ok(store.scope.outOfScope.includes('POST /orders/{orderId}/cancel'));
  assert.ok(store.scope.outOfScope.length > 0);
  assert.ok(store.operations.length > 0);
  assert.ok(store.operations.every((o) => !store.scope.outOfScope.includes(o.key)));

  const db = prep.services.find((s) => s.serviceId === 'db').plan;
  const tcp = db.ingress.find((l) => l.mode === 'tcp' && l.port === 5432);
  assert.ok(tcp, JSON.stringify(db.ingress));
  assert.deepEqual(tcp.capture, { payload: true, maxBytesPerDirection: 1024, decoder: null });
  // Without serves capture the tcp listener gets the defaults and the protocol no scope block.
  const plain = await env.controller.prepare(m3Config(), { dryRun: true });
  const plainDb = plain.services.find((s) => s.serviceId === 'db').plan;
  assert.deepEqual(plainDb.ingress.find((l) => l.mode === 'tcp').capture, { payload: false, maxBytesPerDirection: 65536, decoder: null });
  assert.equal(plain.services.find((s) => s.serviceId === 'store').plan.protocols[0].scope, undefined);
});

// ── docker.js: binds/mounts, pull, removeVolume against a fake Engine API ──────

test('docker.js helpers: toEngineMounts / toAuthConfig', () => {
  assert.equal(toEngineMounts(undefined), undefined);
  assert.equal(toEngineMounts([]), undefined);
  assert.deepEqual(toEngineMounts([
    { type: 'volume', source: 'v1', target: '/spool', labels: { a: 'b' } },
    { type: 'bind', source: '/host', target: '/in', readOnly: true },
    { source: 'v2', target: '/x' },
  ]), [
    { Type: 'volume', Source: 'v1', Target: '/spool', ReadOnly: false, VolumeOptions: { Labels: { a: 'b' } } },
    { Type: 'bind', Source: '/host', Target: '/in', ReadOnly: true },
    { Type: 'volume', Source: 'v2', Target: '/x', ReadOnly: false },
  ]);
  assert.equal(toAuthConfig(undefined), undefined);
  assert.deepEqual(toAuthConfig({ username: 'u', password: 'p', serveraddress: 'r.io' }), { username: 'u', password: 'p', serveraddress: 'r.io' });
});

/** Minimal Engine API on a unix socket: records requests and answers the endpoints the adapter uses. */
async function fakeEngine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'airsim-eng-'));
  const socketPath = path.join(dir, 'docker.sock');
  const requests = [];
  const volumes = new Map([['airsim_r1_store_spool', { Name: 'airsim_r1_store_spool', Labels: { 'io.aircode.sim.run': 'r1' } }]]);
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://engine');
      const p = url.pathname.replace(/^\/v[\d.]+/, '');
      requests.push({ method: req.method, path: p, query: Object.fromEntries(url.searchParams), headers: req.headers, body: body ? JSON.parse(body) : null });
      const json = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(obj === undefined ? '' : JSON.stringify(obj));
      };
      if (req.method === 'POST' && p === '/containers/create') return json(201, { Id: 'cid-1', Warnings: [] });
      if (req.method === 'POST' && p === '/images/create') {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (url.searchParams.get('fromImage') === 'registry.acme.io/team/bad') {
          res.end(`${JSON.stringify({ status: 'Pulling' })}\n${JSON.stringify({ errorDetail: { message: 'denied' }, error: 'denied' })}\n`);
        } else {
          res.end(`${JSON.stringify({ status: 'Pulling from team/store' })}\n${JSON.stringify({ status: 'Downloaded newer image' })}\n`);
        }
        return undefined;
      }
      if (req.method === 'GET' && /^\/images\/.+\/json$/.test(p)) return json(200, { Id: 'sha256:pulled' });
      if (req.method === 'DELETE' && p.startsWith('/volumes/')) {
        const name = decodeURIComponent(p.slice('/volumes/'.length));
        if (!volumes.has(name)) return json(404, { message: 'no such volume' });
        volumes.delete(name);
        return json(204);
      }
      if (req.method === 'GET' && p === '/volumes') return json(200, { Volumes: [...volumes.values()], Warnings: [] });
      if (req.method === 'GET' && p === '/containers/json') return json(200, []);
      if (req.method === 'GET' && p === '/networks') return json(200, []);
      return json(404, { message: `unexpected ${req.method} ${p}` });
    });
  });
  await new Promise((r) => server.listen(socketPath, r));
  return {
    socketPath,
    requests,
    async close() {
      await new Promise((r) => server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('docker.js: createContainer binds/mounts, pull(ref, { auth }), removeVolume, listByLabel volumes', async () => {
  const engine = await fakeEngine();
  try {
    const docker = createDocker({ socketPath: engine.socketPath });
    const id = await docker.createContainer({
      name: 'airsim_r1_store_proxy',
      image: 'sha256:proxy',
      env: { AIRSIM_SPOOL_DIR: '/spool' },
      labels: { 'io.aircode.sim.run': 'r1' },
      binds: ['/host/data:/data:ro'],
      mounts: [{ type: 'volume', source: 'airsim_r1_store_spool', target: '/spool', labels: { 'io.aircode.sim.run': 'r1' } }],
      tmpfs: { '/tmp': 'rw' },
      user: '1000',
      dns: ['10.0.0.2'],
    });
    assert.equal(id, 'cid-1');
    const create = engine.requests.find((r) => r.path === '/containers/create');
    assert.equal(create.query.name, 'airsim_r1_store_proxy');
    assert.deepEqual(create.body.HostConfig.Binds, ['/host/data:/data:ro']);
    assert.deepEqual(create.body.HostConfig.Mounts, [
      { Type: 'volume', Source: 'airsim_r1_store_spool', Target: '/spool', ReadOnly: false, VolumeOptions: { Labels: { 'io.aircode.sim.run': 'r1' } } },
    ]);
    assert.deepEqual(create.body.HostConfig.Tmpfs, { '/tmp': 'rw' });
    assert.deepEqual(create.body.HostConfig.Dns, ['10.0.0.2']);
    assert.equal(create.body.User, '1000');
    assert.deepEqual(create.body.Env, ['AIRSIM_SPOOL_DIR=/spool']);

    // Without binds/mounts the body keeps the M2 shape (no Binds / Mounts keys sent).
    await docker.createContainer({ name: 'plain', image: 'x' });
    const plain = engine.requests.filter((r) => r.path === '/containers/create')[1];
    assert.equal(plain.body.HostConfig.Binds, undefined);
    assert.equal(plain.body.HostConfig.Mounts, undefined);

    const pulled = await docker.pull('registry.acme.io/team/store:1', { auth: { username: 'bot', password: 'pw', serveraddress: 'registry.acme.io' } });
    assert.deepEqual(pulled, { ref: 'registry.acme.io/team/store:1', imageId: 'sha256:pulled' });
    const pullReq = engine.requests.find((r) => r.path === '/images/create');
    assert.equal(pullReq.query.fromImage, 'registry.acme.io/team/store');
    assert.equal(pullReq.query.tag, '1');
    const auth = JSON.parse(Buffer.from(pullReq.headers['x-registry-auth'], 'base64').toString('utf8'));
    assert.deepEqual(auth, { username: 'bot', password: 'pw', serveraddress: 'registry.acme.io' });
    await assert.rejects(docker.pull('registry.acme.io/team/bad:1'), (err) => {
      assert.equal(err.code, 'image-pull-failed');
      assert.match(err.message, /denied/);
      return true;
    });

    const listed = await docker.listByLabel('io.aircode.sim.run=r1');
    assert.deepEqual(listed.volumes.map((v) => v.Name), ['airsim_r1_store_spool']);
    const volReq = engine.requests.find((r) => r.path === '/volumes');
    assert.deepEqual(JSON.parse(volReq.query.filters), { label: ['io.aircode.sim.run=r1'] });

    assert.equal(await docker.removeVolume('airsim_r1_store_spool'), true);
    assert.equal(await docker.removeVolume('airsim_r1_store_spool'), false, 'missing volume is ignored');
  } finally {
    await engine.close();
  }
});
