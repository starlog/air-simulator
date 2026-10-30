import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compareSemver, parseSemver } from 'protocol-designer/versioning';
import { parseConfig } from '@airsim/shared/config-schema';
import { createRunController, startOrder, restartPolicy, newRunId } from '../server/runs/controller.js';
import { auditTarget } from '../server/runs/audit.js';
import { HttpError } from '../server/errors.js';
import { loadDesignerFixtures } from './helpers/designer-fixtures.js';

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

function fakeDocker({ images = defaultImages() } = {}) {
  const calls = [];
  const containers = new Map();
  const networks = new Map();
  let seq = 0;
  const matches = (labels, filter) => {
    const [k, v] = filter.split('=');
    return labels && k in labels && (v === undefined || labels[k] === v);
  };
  const d = {
    calls,
    containers,
    networks,
    images,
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
      };
    },
    async createContainer(spec) {
      const id = `c${++seq}`;
      calls.push(['createContainer', spec.name, spec.labels['io.aircode.sim.role']]);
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
        State: { Status: c.state, Running: c.state === 'running', Restarting: false, ExitCode: c.state === 'exited' ? 137 : 0, ...(c.health ? { Health: { Status: c.health } } : {}) },
        HostConfig: { NetworkMode: c.hostMode ? 'host' : c.spec.network?.name, PortBindings: c.portBindings || {} },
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
    sent: [],
    revoked: [],
    ready: async () => true,
    async issueToken(runId, serviceId) {
      await store.services.setTokenHash(runId, serviceId, `hash-${serviceId}`);
      return `tok-${serviceId}`;
    },
    waitForProxyReady(runId, serviceId, timeoutMs) {
      return ing.ready(runId, serviceId, timeoutMs);
    },
    control: {
      connected: () => true,
      async send(runId, serviceId, command) {
        ing.sent.push({ runId, serviceId, command });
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

function setup({ images, options } = {}) {
  const store = fakeStore();
  const docker = fakeDocker({ images });
  const ingest = fakeIngest(docker, store);
  const published = [];
  const hub = { publish: (runId, type, data) => published.push({ runId, type, data }) };
  const ctx = {
    config: {
      proxyImage: 'aircode/air-proxy:0.1.0',
      exposeHost: '127.0.0.1',
      exposePortRange: [20000, 20010],
      ingestUrlForProxies: 'http://host.docker.internal:4310',
      subnetPool: '10.231.0.0/16',
      maxRuns: 10,
    },
    store,
    docker,
    ingest,
    hub,
    catalog: fakeCatalog(),
    log: { info() {}, warn() {}, error() {}, debug() {} },
    controllerOptions: { healthPollMs: 5, auditIntervalMs: 3600000, flushTimeoutMs: 100, proxyReadyTimeoutMs: 1000, ...(options || {}) },
  };
  const controller = createRunController(ctx);
  return { ctx, store, docker, ingest, hub, published, controller };
}

function goldenConfig(mutate) {
  const raw = {
    apiVersion: 'airsim/v1',
    name: 'golden',
    protocols: [{ ref: 'Online Store API', version: '2.0.0' }],
    services: [
      // Deliberately listed out of dependency order.
      { id: 'web', image: 'acme/web:1', serves: [{ protocol: 'http', port: 3000 }], dependsOn: [{ service: 'store', condition: 'healthy' }], expose: [{ port: 3000 }] },
      {
        id: 'store',
        image: 'acme/store:1',
        serves: [{ protocol: 'Online Store API', port: 8080 }],
        dependsOn: [{ service: 'db', condition: 'started' }],
        files: [{ path: '/etc/store/config.json', content: '{"a":1}', mode: '0644' }],
        env: { LOG_LEVEL: 'debug' },
        resources: { cpus: 1, memory: '512m' },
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

async function startRunning(env, config = goldenConfig()) {
  const { runId } = await env.controller.createRun(config, { name: 'golden', owner: { kind: 'user', id: 'u1' } });
  const run = await env.controller.settled(runId);
  return { runId, run };
}

const kinds = (calls, kind) => calls.filter((c) => c[0] === kind);

// ── Tests ─────────────────────────────────────────────────────────────────────

test('helpers: start order, restart policy, run id format', () => {
  const order = startOrder([
    { id: 'a', dependsOn: [{ service: 'b' }] },
    { id: 'b', dependsOn: [{ service: 'c' }] },
    { id: 'c' },
    { id: 'd' },
  ]).map((s) => s.id);
  assert.deepEqual(order, ['c', 'b', 'a', 'd']);
  assert.deepEqual(restartPolicy('no'), { name: 'no', maximumRetryCount: 0 });
  assert.deepEqual(restartPolicy('on-failure:3'), { name: 'on-failure', maximumRetryCount: 3 });
  assert.match(newRunId(new Date('2026-10-29T10:00:00Z')), /^r-20261029-[a-z0-9]{4}$/);
});

test('audit helper flags extra networks, published ports and host mode', () => {
  const ok = { HostConfig: { NetworkMode: 'svc' }, NetworkSettings: { Networks: { svc: {} } } };
  assert.deepEqual(auditTarget(ok, 'svc'), []);
  const bad = { HostConfig: { NetworkMode: 'svc', PortBindings: { '80/tcp': [{ HostPort: '8080' }] } }, NetworkSettings: { Networks: { svc: {}, bridge: {} } } };
  assert.deepEqual(auditTarget(bad, 'svc').map((v) => v.code).sort(), ['published-ports', 'unexpected-network']);
  assert.ok(auditTarget({ HostConfig: { NetworkMode: 'host' }, NetworkSettings: { Networks: { host: {} } } }, 'svc').some((v) => v.code === 'host-network'));
});

test('prepare: missing images are all reported', async () => {
  const images = defaultImages();
  delete images['acme/store:1'];
  delete images['acme/web:1'];
  const env = setup({ images });
  await assert.rejects(env.controller.prepare(goldenConfig(), { dryRun: true }), (err) => {
    assert.equal(err.code, 'images-missing');
    assert.equal(err.status, 422);
    assert.deepEqual(err.details.images.sort(), ['acme/store:1', 'acme/web:1']);
    assert.match(err.message, /airsim image push/);
    return true;
  });
  // A real run fails in preparing with the same error and nothing created.
  const { run } = await startRunning(env);
  assert.equal(run.status, 'failed');
  assert.equal(run.error.code, 'images-missing');
  assert.equal(kinds(env.docker.calls, 'createContainer').length, 0);
  assert.equal(kinds(env.docker.calls, 'createNetwork').length, 0);
});

test('prepare: dry-run returns plans without touching docker create', async () => {
  const env = setup();
  const prep = await env.controller.prepare(goldenConfig(), { dryRun: true });
  assert.equal(prep.runId, undefined);
  assert.deepEqual(prep.services.map((s) => s.serviceId), ['web', 'store', 'db', 'ledger']);
  const store = prep.services.find((s) => s.serviceId === 'store');
  assert.equal(store.metadata.serverName, 'store-api');
  assert.equal(store.image.id, 'sha256:store-v1');
  assert.equal(store.serves[0].supportedVersion, '1.1.0');
  assert.equal(store.serves[0].supportedResolvedBy, 'metadata');
  assert.equal(store.serves[0].targetVersion, '2.0.0');
  assert.equal(store.plan.revision, 1);
  assert.equal(store.plan.protocols[0].supported.version, '1.1.0');
  assert.equal(store.plan.protocols[0].target.version, '2.0.0');
  assert.ok(store.plan.protocols[0].operations.length > 0);
  const ledger = prep.services.find((s) => s.serviceId === 'ledger');
  assert.equal(ledger.plan.protocols[0].supported, null);
  assert.ok(ledger.plan.protocols[0].operations.every((o) => o.decision === 'simulate'));
  assert.ok(prep.warnings.some((w) => w.serviceId === 'ledger' && w.code === 'target-latest'));
  // peers include the driver sim IP
  assert.ok(Object.values(store.plan.peers).includes('driver'));
  for (const kind of ['createContainer', 'createNetwork', 'start', 'connectNetwork']) {
    assert.equal(kinds(env.docker.calls, kind).length, 0, kind);
  }
});

test('start: proxies first, targets in dependsOn order, run running', async () => {
  const env = setup();
  const { runId, run } = await startRunning(env);
  assert.match(runId, /^r-\d{8}-[a-z0-9]{4}$/);
  assert.equal(run.status, 'running', JSON.stringify(run.error));
  assert.deepEqual(run.statusHistory.map((h) => h.status), ['pending', 'preparing', 'starting', 'running']);

  const created = kinds(env.docker.calls, 'createContainer');
  const roles = created.map((c) => c[2]);
  const firstTarget = roles.indexOf('target');
  assert.ok(roles.slice(0, firstTarget).every((r) => r === 'proxy' || r === 'driver'));
  assert.equal(roles.filter((r) => r === 'proxy').length, 4);
  assert.deepEqual(created.filter((c) => c[2] === 'target').map((c) => c[1]), [`airsim_${runId}_db`, `airsim_${runId}_store`, `airsim_${runId}_web`]);
  assert.equal(kinds(env.docker.calls, 'createNetwork').length, 2 + 3);
  for (const n of env.docker.networks.values()) assert.equal(n.labels['io.aircode.sim.run'], runId);
  assert.equal(env.docker.networks.get(`airsim_${runId}_ctl`).internal, false);
  assert.equal(env.docker.networks.get(`airsim_${runId}_sim`).internal, true);

  // Proxy spec
  const proxy = env.docker.byName(`airsim_${runId}_store_proxy`);
  assert.equal(proxy.spec.image, 'sha256:proxy');
  assert.equal(proxy.spec.env.AIRSIM_RUN_ID, runId);
  assert.equal(proxy.spec.env.AIRSIM_SERVICE_ID, 'store');
  assert.equal(proxy.spec.env.AIRSIM_TOKEN, 'tok-store');
  assert.equal(proxy.spec.env.AIRSIM_INGEST_URL, 'http://host.docker.internal:4310');
  assert.ok(JSON.parse(proxy.spec.env.AIRSIM_SUBNETS).svc);
  assert.deepEqual(proxy.spec.restart, { name: 'on-failure', maximumRetryCount: 5 });
  assert.equal(proxy.spec.readonlyRootfs, true);
  assert.deepEqual(proxy.spec.capDrop, ['ALL']);
  assert.ok(proxy.spec.securityOpt.some((o) => o.startsWith('no-new-privileges')));
  assert.equal(proxy.spec.labels['io.aircode.sim.role'], 'proxy');
  assert.deepEqual(Object.keys(proxy.networks).sort(), [`airsim_${runId}_ctl`, `airsim_${runId}_sim`, `airsim_${runId}_svc_store`].sort());
  assert.deepEqual(proxy.networks[`airsim_${runId}_svc_store`].Aliases.sort(), ['db', 'ledger', 'web']);

  // Expose on the web proxy
  const webProxy = env.docker.byName(`airsim_${runId}_web_proxy`);
  assert.equal(webProxy.spec.publish[0].containerPort, 3000);
  assert.equal(webProxy.spec.publish[0].hostIp, '127.0.0.1');
  assert.ok(webProxy.spec.publish[0].hostPort >= 20000 && webProxy.spec.publish[0].hostPort <= 20010);
  assert.equal(run.expose[0].serviceId, 'web');

  // Target spec
  const target = env.docker.byName(`airsim_${runId}_store`);
  assert.equal(target.spec.image, 'sha256:store-v1');
  assert.deepEqual(Object.keys(target.networks), [`airsim_${runId}_svc_store`]);
  assert.deepEqual(target.spec.network.aliases, ['target']);
  assert.equal(target.spec.resources.nanoCpus, 1e9);
  assert.equal(target.spec.resources.memory, 512 * 1024 ** 2);
  assert.equal(target.spec.labels['io.aircode.sim.role'], 'target');
  assert.equal(target.files[0].path, '/etc/store/config.json');
  assert.equal(target.files[0].mode, 0o644);
  const putIdx = env.docker.calls.findIndex((c) => c[0] === 'putFiles' && c[1] === target.name);
  const startIdx = env.docker.calls.findIndex((c) => c[0] === 'start' && c[1] === target.name);
  assert.ok(putIdx >= 0 && putIdx < startIdx);

  // Virtual service: proxy only
  assert.equal(env.docker.byName(`airsim_${runId}_ledger`), undefined);
  assert.ok(env.docker.byName(`airsim_${runId}_ledger_proxy`));

  // Driver
  const driver = env.docker.byName(`airsim_${runId}_driver`);
  assert.equal(driver.spec.env.AIRSIM_MODE, 'driver');
  assert.deepEqual(Object.keys(driver.networks).sort(), [`airsim_${runId}_ctl`, `airsim_${runId}_sim`]);
  const driverPlan = await env.store.plans.latest(runId, 'driver');
  assert.equal(driverPlan.mode, 'driver');
  assert.deepEqual(driverPlan.ingress, []);
  assert.equal(Object.values(driverPlan.peers).length, 4);

  // Records, plans, events
  const full = await env.controller.getRun(runId);
  const svcStatus = Object.fromEntries(full.services.map((s) => [s.serviceId, s.status]));
  assert.equal(svcStatus.store, 'healthy');
  assert.equal(svcStatus.ledger, 'healthy');
  assert.ok(full.services.every((s) => s.tokenHash === undefined));
  assert.equal((await env.store.plans.latest(runId, 'store')).revision, 1);
  assert.equal((await env.store.services.get(runId, 'store')).image.id, 'sha256:store-v1');
  assert.ok(env.published.some((e) => e.type === 'run.status' && e.data.status === 'running'));
  assert.ok(env.published.some((e) => e.type === 'service.status' && e.data.serviceId === 'store'));

  await env.controller.stopRun(runId);
});

test('failFast: unhealthy service fails the run and cleans up', async () => {
  const env = setup();
  const config = goldenConfig((raw) => {
    const store = raw.services.find((s) => s.id === 'store');
    store.healthcheck = { http: { port: 8080, path: '/health' } };
    store.startupTimeout = '60ms';
  });
  const { runId, run } = await startRunning(env, config);
  assert.equal(run.status, 'failed');
  assert.equal(run.error.code, 'service-unhealthy');
  assert.equal(run.cleanup, 'done');
  assert.deepEqual(run.leftovers, []);
  // web depends on store (healthy): never created
  assert.equal(kinds(env.docker.calls, 'createContainer').filter((c) => c[1] === `airsim_${runId}_web`).length, 0);
  assert.equal(env.docker.containers.size, 0);
  assert.equal(env.docker.networks.size, 0);
  assert.deepEqual(env.ingest.revoked, [runId]);
  assert.equal((await env.store.services.get(runId, 'store')).status, 'unhealthy');
  assert.ok(env.published.some((e) => e.type === 'run.status' && e.data.status === 'failed'));
});

test('failFast false: run degraded; cleanupOnFailure false keeps resources', async () => {
  const env = setup();
  const config = goldenConfig((raw) => {
    const store = raw.services.find((s) => s.id === 'store');
    store.healthcheck = { tcp: { port: 8080 } };
    store.startupTimeout = '40ms';
    store.failFast = false;
    raw.services = raw.services.filter((s) => s.id !== 'web');
  });
  const { runId, run } = await startRunning(env, config);
  assert.equal(run.status, 'degraded');
  await env.controller.stopRun(runId);

  const env2 = setup();
  env2.ingest.ready = async (runId2, serviceId) => {
    if (serviceId === 'db') throw new Error('timeout');
    return true;
  };
  const config2 = goldenConfig((raw) => {
    raw.run = { cleanupOnFailure: false };
  });
  const r2 = await startRunning(env2, config2);
  assert.equal(r2.run.status, 'failed');
  assert.equal(r2.run.error.code, 'proxy-not-ready');
  assert.match(r2.run.error.details.logs, /ingest-unreachable/);
  assert.equal(r2.run.cleanup, 'skipped');
  assert.ok(r2.run.leftovers.length > 0);
  assert.ok(env2.docker.containers.size > 0);
  // no target is started before all proxies are ready
  assert.equal(kinds(env2.docker.calls, 'createContainer').filter((c) => c[2] === 'target').length, 0);
  const pruned = await env2.controller.prune(r2.runId);
  assert.equal(pruned.failed.length, 0);
  assert.equal(env2.docker.containers.size, 0);
  assert.equal(env2.docker.networks.size, 0);
  assert.equal((await env2.store.runs.get(r2.runId)).cleanup, 'done');
});

test('stop: reverse dependsOn order, then flush, then proxies and networks', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  const mark = env.docker.calls.length;
  const res = await env.controller.stopRun(runId);
  assert.equal(res.status, 'stopped');
  const calls = env.docker.calls.slice(mark);
  const targetStops = calls.filter((c) => c[0] === 'stop' && !/_proxy$|_driver$/.test(c[1])).map((c) => c[1]);
  assert.deepEqual(targetStops, [`airsim_${runId}_web`, `airsim_${runId}_store`, `airsim_${runId}_db`]);
  const lastTargetStop = calls.findIndex((c) => c[0] === 'stop' && c[1] === `airsim_${runId}_db`);
  const flushes = calls.map((c, i) => [c, i]).filter(([c]) => c[0] === 'control');
  assert.deepEqual(flushes.map(([c]) => c[1]).sort(), ['db', 'driver', 'ledger', 'store', 'web']);
  assert.ok(flushes.every(([c, i]) => c[2] === 'flush' && i > lastTargetStop));
  const firstProxyStop = calls.findIndex((c) => c[0] === 'stop' && /_proxy$/.test(c[1]));
  assert.ok(firstProxyStop > Math.max(...flushes.map(([, i]) => i)));
  const firstNetRemove = calls.findIndex((c) => c[0] === 'removeNetwork');
  const lastRemove = calls.map((c) => c[0]).lastIndexOf('remove');
  assert.ok(firstNetRemove > lastRemove);
  assert.equal(env.docker.containers.size, 0);
  assert.equal(env.docker.networks.size, 0);
  const run = await env.store.runs.get(runId);
  assert.equal(run.status, 'stopped');
  assert.equal(run.cleanup, 'done');
  assert.deepEqual(run.statusHistory.map((h) => h.status).slice(-2), ['stopping', 'stopped']);
  assert.deepEqual(env.ingest.revoked, [runId]);
  // idempotent
  assert.equal((await env.controller.stopRun(runId)).status, 'stopped');
  // delete only when finished
  assert.deepEqual(await env.controller.deleteRun(runId), { runId, deleted: true });
  assert.equal(await env.store.runs.get(runId), null);
});

test('stop: keepContainers keeps containers and networks', async () => {
  const env = setup();
  const { runId } = await startRunning(env, goldenConfig((raw) => { raw.run = { keepContainers: true }; }));
  const res = await env.controller.stopRun(runId);
  assert.equal(res.cleanup, 'skipped');
  assert.equal(kinds(env.docker.calls, 'remove').length, 0);
  assert.equal(kinds(env.docker.calls, 'removeNetwork').length, 0);
  assert.ok(res.leftovers.length > 0);
  await assert.rejects(env.controller.restartService(runId, 'store'), { code: 'run-not-running' });
});

test('audit: violation stops the target and degrades the run', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  const target = env.docker.byName(`airsim_${runId}_store`);
  target.networks.bridge = { IPAddress: '172.17.0.5' };
  const mark = env.docker.calls.length;
  const after = await env.controller.audit(runId);
  assert.equal(after.status, 'degraded');
  const svc = after.services.find((s) => s.serviceId === 'store');
  assert.equal(svc.status, 'violation');
  assert.ok(svc.violations.some((v) => v.code === 'unexpected-network'));
  assert.ok(env.docker.calls.slice(mark).some((c) => c[0] === 'stop' && c[1] === target.name));
  assert.ok(env.published.some((e) => e.type === 'alert' && e.data.serviceId === 'store'));
  // other services keep running
  assert.equal(after.services.find((s) => s.serviceId === 'db').status, 'healthy');

  // onViolation warn: no stop
  const env2 = setup();
  const r2 = await startRunning(env2, goldenConfig((raw) => { raw.run = { audit: { onViolation: 'warn' } }; }));
  const t2 = env2.docker.byName(`airsim_${r2.runId}_db`);
  t2.portBindings = { '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '5432' }] };
  const mark2 = env2.docker.calls.length;
  const a2 = await env2.controller.audit(r2.runId);
  assert.equal(a2.status, 'degraded');
  assert.equal(a2.services.find((s) => s.serviceId === 'db').status, 'violation');
  assert.ok(!env2.docker.calls.slice(mark2).some((c) => c[0] === 'stop'));
  await env.controller.stopRun(runId);
  await env2.controller.stopRun(r2.runId);
});

test('restartService recreates the target from the pinned image ID with files', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  const old = env.docker.byName(`airsim_${runId}_store`);
  // The tag moves to a new image after Prepare.
  env.docker.images['acme/store:1'] = imageInspect('sha256:store-v2', STORE_LABELS);
  const res = await env.controller.restartService(runId, 'store');
  assert.equal(res.imageId, 'sha256:store-v1');
  assert.equal(env.docker.containers.has(old.id), false);
  const fresh = env.docker.byName(`airsim_${runId}_store`);
  assert.notEqual(fresh.id, old.id);
  assert.equal(fresh.spec.image, 'sha256:store-v1');
  assert.equal(fresh.files.length, 1);
  assert.equal(fresh.files[0].content, '{"a":1}');
  assert.deepEqual(Object.keys(fresh.networks), [`airsim_${runId}_svc_store`]);
  await env.controller.settled(runId);
  const rec = await env.store.services.get(runId, 'store');
  assert.equal(rec.restarts, 1);
  assert.equal(rec.docker.targetId, fresh.id);
  await assert.rejects(env.controller.restartService(runId, 'ledger'), { code: 'service-virtual' });
  await assert.rejects(env.controller.restartService(runId, 'nope'), { code: 'service-not-found' });
  await env.controller.stopRun(runId);
});

test('reconcile: vanished runs fail, orphans are reported and pruned', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  // Simulate a server restart: a fresh controller over the same store and docker.
  const ctx2 = { ...env.ctx };
  const c2 = createRunController(ctx2);
  // Resources of another run without a DB record (orphan).
  await env.docker.createNetwork({ name: 'airsim_r-20260101-zzzz_ctl', subnet: '10.231.240.0/26', labels: { 'io.aircode.sim.run': 'r-20260101-zzzz' } });
  await env.docker.createContainer({ name: 'airsim_r-20260101-zzzz_a_proxy', labels: { 'io.aircode.sim.run': 'r-20260101-zzzz', 'io.aircode.sim.role': 'proxy' } });
  // A DB run whose resources vanished.
  await env.store.runs.create({ _id: 'r-20260101-gone', status: 'running', config: goldenConfig() });

  const rep = await c2.reconcile();
  assert.deepEqual(rep.adopted, [runId]);
  assert.deepEqual(rep.failed, ['r-20260101-gone']);
  assert.deepEqual(rep.orphans.map((o) => o.runId), ['r-20260101-zzzz']);
  const gone = await env.store.runs.get('r-20260101-gone');
  assert.equal(gone.status, 'failed');
  assert.equal(gone.error.code, 'resources-vanished');

  const orphans = await c2.orphans();
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].containers.length, 1);
  await assert.rejects(c2.prune(runId), { code: 'run-active' });
  const pr = await c2.prune();
  assert.deepEqual(pr.runIds, ['r-20260101-zzzz']);
  assert.equal(pr.removed.containers, 1);
  assert.equal(pr.removed.networks, 1);
  assert.equal((await c2.orphans()).length, 0);

  // The adopted run can still be stopped by the new controller (state rebuilt from DB + labels).
  const stopped = await c2.stopRun(runId);
  assert.equal(stopped.status, 'stopped');
  assert.equal(env.docker.containers.size, 0);
  assert.equal(env.docker.networks.size, 0);
});

test('stop while starting aborts the start and cleans up', async () => {
  const env = setup();
  let release;
  const gate = new Promise((r) => { release = r; });
  env.ingest.ready = () => gate;
  const { runId } = await env.controller.createRun(goldenConfig(), { name: 'x' });
  // wait until the proxies are being awaited
  for (let i = 0; i < 100 && kinds(env.docker.calls, 'start').length < 5; i += 1) await new Promise((r) => setTimeout(r, 2));
  const res = await env.controller.stopRun(runId);
  release(true);
  assert.equal(res.status, 'stopped');
  assert.equal(kinds(env.docker.calls, 'createContainer').filter((c) => c[2] === 'target').length, 0);
  assert.equal(env.docker.containers.size, 0);
  assert.equal(env.docker.networks.size, 0);
  const run = await env.store.runs.get(runId);
  assert.deepEqual(run.statusHistory.map((h) => h.status), ['pending', 'preparing', 'starting', 'stopping', 'stopped']);
});

test('concurrent runs get distinct subnets', async () => {
  const env = setup();
  const [a, b, c] = await Promise.all([1, 2, 3].map(() => env.controller.createRun(goldenConfig(), { name: 'x' })));
  const runs = await Promise.all([a, b, c].map((r) => env.controller.settled(r.runId)));
  for (const run of runs) assert.equal(run.status, 'running', JSON.stringify(run.error));
  const subnets = runs.map((run) => run.network?.subnet);
  assert.equal(new Set(subnets).size, 3, `subnets must differ: ${subnets.join(', ')}`);
});

test('createRun stores the baseline in the run document before execution starts', async () => {
  const env = setup({ images: {} });
  const { runId } = await env.controller.createRun(goldenConfig(), { name: 'b', owner: { kind: 'user', id: 'u1' }, baseline: { name: 'store', revision: 3 } });
  // Read right away: the run may already be failing (no images), the baseline must be there.
  assert.deepEqual((await env.store.runs.get(runId)).baseline, { name: 'store', revision: 3 });
  await env.controller.settled?.(runId).catch?.(() => {});
  env.controller.close?.();
});
