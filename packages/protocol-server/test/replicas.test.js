// Target replicas (docs/m4-contracts.md §S5, §C services[].replicas): N Targets with names/IPs/aliases, proxy env
// AIRSIM_TARGET_HOSTS, health aggregation healthy/degraded/unhealthy, restartService, stop/prune remove every
// replica, capacity reservation × replicas, container logs of every replica, swap 422 and reconcile adoption.
// The fakes are copied from swap.test.js (store, catalog, docker, ingest) and extended locally: containers that
// crash by name, the Docker event stream of controller-events.test.js and the real 404 inspect error shape.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { PassThrough } from 'node:stream';
import { MongoClient } from 'mongodb';
import { compareSemver, parseSemver } from 'protocol-designer/versioning';
import { parseConfig } from '@airsim/shared/config-schema';
import { createRunController } from '../server/runs/controller.js';
import { createSwap } from '../server/runs/swap.js';
import { planTopology, applyReplicas, replicaTargets, replicaCountOf } from '../server/runs/topology.js';
import {
  createCapacity,
  reservationOfConfig,
  DEFAULT_TARGET_RESERVATION,
  PROXY_RESERVATION,
  DRIVER_RESERVATION,
} from '../server/runs/capacity.js';
import { createLogs } from '../server/logs/index.js';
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
      const c = containers.get(id);
      // Images listed in d.crashImages exit right after the start (swap rollback tests).
      c.state = d.crashImages?.has(c.spec.image) || d.crashName?.(c.name) ? 'exited' : 'running';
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
      if (!c) throw new HttpError(502, 'docker-error', `no such container: ${id}`, { engineStatus: 404 });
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
    // Docker event stream (copied from controller-events.test.js): emit() delivers to every live subscription.
    subscriptions: [],
    live: () => d.subscriptions.filter((s) => !s.stream.destroyed),
    emit(ev) {
      for (const s of d.live()) s.stream.write(ev);
    },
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
        docker.calls.push(['control', serviceId, command.type]);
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

function setup() {
  const store = fakeStore();
  const docker = fakeDocker();
  const ingest = fakeIngest(docker, store);
  const frames = [];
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
      serverPlatform: 'linux/arm64',
    },
    store,
    docker,
    ingest,
    hub: { publish(runId, type, data) { frames.push({ runId, type, data: clone(data) }); } },
    catalog: fakeCatalog(),
    images: { async markUsed() {} },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    controllerOptions: { healthPollMs: 5, auditIntervalMs: 3600000, flushTimeoutMs: 100, proxyReadyTimeoutMs: 1000, dieVerifyMs: 20 },
  };
  const controller = createRunController(ctx);
  ctx.controller = controller;
  ctx.swap = createSwap(ctx);
  return { ctx, store, docker, ingest, frames, controller };
}

/** web (1 Target) -> store (3 replicas) + ledger (virtual). */
function replicasConfig(mutate) {
  const raw = {
    apiVersion: 'airsim/v1',
    name: 'replicas',
    protocols: [{ ref: 'Online Store API', version: '2.0.0' }],
    services: [
      { id: 'web', image: 'acme/web:1', serves: [{ protocol: 'http', port: 3000 }], dependsOn: [{ service: 'store', condition: 'started' }] },
      {
        id: 'store',
        image: 'acme/store:1',
        replicas: 3,
        serves: [{ protocol: 'Online Store API', port: 8080 }],
        env: { LOG_LEVEL: 'debug' },
        files: [{ path: '/etc/store/app.yaml', content: 'mode: test\n' }],
      },
      { id: 'ledger', virtual: true, serves: [{ protocol: 'Wallet Ledger RPC', port: 9000 }] },
    ],
  };
  if (mutate) mutate(raw);
  const r = parseConfig(raw);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return r.config;
}

async function startRun(env, config = replicasConfig(), expected = 'running') {
  const { runId } = await env.controller.createRun(config, { name: 'replicas', owner: { kind: 'user', id: 'u1', email: 'dev@example.com' } });
  const run = await env.controller.settled(runId);
  assert.equal(run.status, expected, JSON.stringify(run.error));
  return runId;
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 2000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await tick(5);
  }
}

const storeNames = (runId) => [`airsim_${runId}_store`, `airsim_${runId}_store-r1`, `airsim_${runId}_store-r2`];
const targetsOf = (env, runId) => [...env.docker.containers.values()]
  .filter((c) => c.spec.labels['io.aircode.sim.role'] === 'target' && c.spec.labels['io.aircode.sim.run'] === runId);
const ipPlus = (ip, n) => {
  const p = ip.split('.').map(Number);
  p[3] += n;
  return p.join('.');
};
const svcDoc = (env, runId, serviceId) => env.store.services.get(runId, serviceId);
const runDoc = (env, runId) => env.store.runs.get(runId);

// ── Topology ──────────────────────────────────────────────────────────────────

test('planTopology: replicas > 1 get names -r<i>, IPs svc start+3+i; replicas 1 keeps the M3 shape', () => {
  const base = [
    { id: 'a', virtual: false, serves: [{ protocol: 'rest', port: 8080 }] },
    { id: 'b', virtual: false, serves: [{ protocol: 'rest', port: 9000 }] },
  ];
  const m3 = planTopology({ runId: 'r1', services: base });
  const one = planTopology({ runId: 'r1', services: base.map((s) => ({ ...s, replicas: 1 })) });
  assert.deepEqual(one, m3, 'replicas 1 adds nothing');
  assert.equal('replicas' in m3.services[0], false);
  assert.equal('targets' in m3.services[0].containers, false);
  assert.equal('targetIps' in m3.services[0].networks.svc, false);

  const t = planTopology({ runId: 'r1', services: [{ ...base[0], replicas: 3 }, base[1]] });
  const a = t.services[0];
  assert.equal(a.replicas, 3);
  assert.equal(a.containers.target, 'airsim_r1_a');
  assert.deepEqual(a.containers.targets, ['airsim_r1_a', 'airsim_r1_a-r1', 'airsim_r1_a-r2']);
  assert.equal(a.networks.svc.targetIp, '10.231.0.131');
  assert.deepEqual(a.networks.svc.targetIps, ['10.231.0.131', '10.231.0.132', '10.231.0.133']);
  assert.deepEqual(t.services[1], m3.services[1], 'other services unchanged');
  assert.deepEqual(t.networks, m3.networks);
  assert.deepEqual(replicaTargets(a), [
    { replica: 0, name: 'airsim_r1_a', ip: '10.231.0.131', aliases: ['target'] },
    { replica: 1, name: 'airsim_r1_a-r1', ip: '10.231.0.132', aliases: ['target-r1'] },
    { replica: 2, name: 'airsim_r1_a-r2', ip: '10.231.0.133', aliases: ['target-r2'] },
  ]);
  assert.deepEqual(replicaTargets(m3.services[1]), [{ replica: 0, name: 'airsim_r1_b', ip: '10.231.0.195', aliases: ['target'] }]);

  // applyReplicas on a topology planned without replicas (prepare.js) gives the same result; idempotent.
  const cfgs = [{ id: 'a', replicas: 3 }, { id: 'b' }];
  assert.deepEqual(applyReplicas(m3, cfgs), t);
  assert.deepEqual(applyReplicas(applyReplicas(m3, cfgs), cfgs), t);
  assert.equal(applyReplicas(m3, [{ id: 'a' }, { id: 'b', replicas: 1 }]), m3);
  assert.equal(replicaCountOf({ replicas: 8 }), 8);
  assert.equal(replicaCountOf({ replicas: 3, virtual: true }), 1);
  assert.equal(replicaCountOf({}), 1);
});

// ── Start ─────────────────────────────────────────────────────────────────────

test('start: 3 store Targets with names, IPs, aliases, files; proxy gets AIRSIM_TARGET_HOSTS; records', async () => {
  const env = setup();
  const runId = await startRun(env);
  const run = await runDoc(env, runId);
  const storeTopo = run.topology.services.find((t) => t.serviceId === 'store');
  const webTopo = run.topology.services.find((t) => t.serviceId === 'web');
  assert.equal(storeTopo.replicas, 3);
  assert.deepEqual(storeTopo.containers.targets, storeNames(runId));
  assert.equal('replicas' in webTopo, false);
  const ip0 = storeTopo.networks.svc.targetIp;
  const ips = [ip0, ipPlus(ip0, 1), ipPlus(ip0, 2)];
  assert.deepEqual(storeTopo.networks.svc.targetIps, ips);

  const svcNet = `airsim_${runId}_svc_store`;
  const names = storeNames(runId);
  const ids = [];
  names.forEach((name, i) => {
    const c = env.docker.byName(name);
    assert.ok(c, name);
    ids.push(c.id);
    assert.equal(c.state, 'running');
    assert.equal(c.spec.image, 'sha256:store-v1');
    assert.equal(c.spec.labels['io.aircode.sim.service'], 'store');
    assert.equal(c.spec.labels['io.aircode.sim.role'], 'target');
    assert.deepEqual(c.spec.network, { name: svcNet, ip: ips[i], aliases: [i === 0 ? 'target' : `target-r${i}`] });
    assert.equal(c.spec.env.LOG_LEVEL, 'debug');
    assert.deepEqual(c.files.map((f) => f.path), ['/etc/store/app.yaml']);
  });
  assert.equal(targetsOf(env, runId).length, 4, 'web + 3 store replicas');

  // Proxy env: only the replicated service's proxy gets the Target IP list.
  const storeProxy = env.docker.byName(`airsim_${runId}_store_proxy`);
  assert.deepEqual(JSON.parse(storeProxy.spec.env.AIRSIM_TARGET_HOSTS), ips);
  assert.equal('AIRSIM_TARGET_HOSTS' in env.docker.byName(`airsim_${runId}_web_proxy`).spec.env, false);
  assert.equal('AIRSIM_TARGET_HOSTS' in env.docker.byName(`airsim_${runId}_ledger_proxy`).spec.env, false);

  // Service records: targetIds (+ targetId = replica 0) and replicas[].
  const store = await svcDoc(env, runId, 'store');
  assert.equal(store.status, 'healthy');
  assert.equal(store.docker.targetId, ids[0]);
  assert.deepEqual(store.docker.targetIds, ids);
  assert.deepEqual(store.replicas, ids.map((containerId, replica) => ({ replica, containerId, ip: ips[replica], state: 'healthy', restarts: 0 })));
  // replicas 1: exactly the M3 shape (no replicas / targetIds).
  const web = await svcDoc(env, runId, 'web');
  assert.equal('replicas' in web, false);
  assert.equal('targetIds' in web.docker, false);
  assert.deepEqual(env.docker.byName(`airsim_${runId}_web`).spec.network.aliases, ['target']);
  const ledger = await svcDoc(env, runId, 'ledger');
  assert.equal('replicas' in ledger, false);

  const res = await env.controller.stopRun(runId);
  assert.equal(res.cleanup, 'done');
});

test('a replica that exits at start makes the service degraded (run degraded, not failed)', async () => {
  const env = setup();
  env.docker.crashName = (name) => name.endsWith('_store-r2');
  const runId = await startRun(env, replicasConfig(), 'degraded');
  const store = await svcDoc(env, runId, 'store');
  assert.equal(store.status, 'degraded');
  assert.deepEqual(store.replicas.map((r) => r.state), ['healthy', 'healthy', 'exited']);
  await env.controller.stopRun(runId);
});

test('every replica exiting at start: the service is exited and failFast fails the run', async () => {
  const env = setup();
  env.docker.crashName = (name) => /_store(-r\d)?$/.test(name);
  const runId = await startRun(env, replicasConfig(), 'failed');
  const store = await svcDoc(env, runId, 'store');
  assert.equal(store.status, 'exited');
  assert.deepEqual(store.replicas.map((r) => r.state), ['exited', 'exited', 'exited']);
  assert.equal(targetsOf(env, runId).length, 0, 'cleanup removed every replica');
});

// ── Health aggregation, events, restart ───────────────────────────────────────

test('health aggregation: healthy -> degraded -> unhealthy, restartService recreates every replica', async () => {
  const env = setup();
  const runId = await startRun(env);
  const names = storeNames(runId);

  env.docker.byName(names[1]).state = 'exited';
  await env.controller.audit(runId);
  let store = await svcDoc(env, runId, 'store');
  assert.equal(store.status, 'degraded');
  assert.deepEqual(store.replicas.map((r) => r.state), ['healthy', 'exited', 'healthy']);
  assert.equal((await runDoc(env, runId)).status, 'degraded');

  for (const n of names) env.docker.byName(n).state = 'exited';
  await env.controller.audit(runId);
  store = await svcDoc(env, runId, 'store');
  assert.equal(store.status, 'unhealthy');
  assert.deepEqual(store.replicas.map((r) => r.state), ['exited', 'exited', 'exited']);
  assert.equal((await runDoc(env, runId)).status, 'degraded');

  const oldIds = names.map((n) => env.docker.byName(n).id);
  const mark = env.docker.calls.length;
  const r = await env.controller.restartService(runId, 'store');
  const newIds = names.map((n) => env.docker.byName(n).id);
  assert.equal(r.containerId, newIds[0]);
  assert.deepEqual(r.containerIds, newIds);
  for (const id of oldIds) assert.equal(env.docker.containers.has(id), false, `old replica ${id} removed`);
  const calls = env.docker.calls.slice(mark);
  for (const n of names) {
    assert.ok(calls.some((c) => c[0] === 'remove' && c[1] === n), `remove ${n}`);
    assert.ok(calls.some((c) => c[0] === 'createContainer' && c[1] === n), `create ${n}`);
    assert.ok(calls.some((c) => c[0] === 'putFiles' && c[1] === n), `files ${n}`);
  }
  assert.equal(calls.filter((c) => c[0] === 'createContainer').length, 3, 'only the store replicas');
  await waitFor(async () => (await runDoc(env, runId)).status === 'running', { label: 'run running again' });
  store = await svcDoc(env, runId, 'store');
  assert.equal(store.status, 'healthy');
  assert.deepEqual(store.docker.targetIds, newIds);
  assert.equal(store.restarts, 1);
  await env.controller.stopRun(runId);
});

test('docker events of any replica re-aggregate the service health', async () => {
  const env = setup();
  const runId = await startRun(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'event subscription' });
  const r2 = env.docker.byName(storeNames(runId)[2]);
  const event = (c, action, attrs = {}) => ({
    Type: 'container',
    Action: action,
    Actor: { ID: c.id, Attributes: { ...c.spec.labels, name: c.name, ...attrs } },
  });

  r2.state = 'exited';
  env.docker.emit(event(r2, 'die', { exitCode: '1' }));
  await waitFor(async () => (await svcDoc(env, runId, 'store')).status === 'degraded', { label: 'degraded' });
  assert.deepEqual((await svcDoc(env, runId, 'store')).replicas.map((r) => r.state), ['healthy', 'healthy', 'exited']);
  await waitFor(async () => (await runDoc(env, runId)).status === 'degraded', { label: 'run degraded' });

  r2.state = 'running';
  env.docker.emit(event(r2, 'start'));
  await waitFor(async () => (await svcDoc(env, runId, 'store')).status === 'healthy', { label: 'healthy again' });
  await waitFor(async () => (await runDoc(env, runId)).status === 'running', { label: 'run running' });
  await env.controller.stopRun(runId);
});

test('audit violations of one replica mark the service violation and stop that replica', async () => {
  const env = setup();
  const runId = await startRun(env);
  const r1 = env.docker.byName(storeNames(runId)[1]);
  r1.networks[`airsim_${runId}_sim`] = { IPAddress: '10.0.0.9', Aliases: [] };
  await env.controller.audit(runId);
  const store = await svcDoc(env, runId, 'store');
  assert.equal(store.status, 'violation');
  assert.deepEqual(store.violations.map((v) => [v.code, v.replica]), [['unexpected-network', 1]]);
  assert.equal(r1.state, 'exited');
  assert.equal(env.docker.byName(storeNames(runId)[0]).state, 'running');
  await env.controller.stopRun(runId);
});

// ── Stop / prune ──────────────────────────────────────────────────────────────

test('stopRun stops and removes every replica; prune removes kept replicas', async () => {
  const env = setup();
  const runId = await startRun(env);
  const mark = env.docker.calls.length;
  const res = await env.controller.stopRun(runId);
  assert.equal(res.cleanup, 'done');
  const calls = env.docker.calls.slice(mark);
  for (const n of storeNames(runId)) {
    assert.ok(calls.some((c) => c[0] === 'stop' && c[1] === n), `stop ${n}`);
    assert.ok(calls.some((c) => c[0] === 'remove' && c[1] === n), `remove ${n}`);
  }
  assert.equal(targetsOf(env, runId).length, 0);

  // keepContainers: replicas stay until prune.
  const env2 = setup();
  const kept = await startRun(env2, replicasConfig((raw) => {
    raw.run = { keepContainers: true };
  }));
  const stopped = await env2.controller.stopRun(kept);
  assert.equal(stopped.cleanup, 'skipped');
  for (const n of storeNames(kept)) assert.ok(stopped.leftovers.some((l) => l.name === n), `leftover ${n}`);
  assert.equal(targetsOf(env2, kept).length, 4);
  const pruned = await env2.controller.prune(kept);
  assert.equal(pruned.failed.length, 0);
  assert.equal(targetsOf(env2, kept).length, 0);
  assert.equal([...env2.docker.containers.values()].filter((c) => c.spec.labels['io.aircode.sim.run'] === kept).length, 0);
});

// ── Swap ──────────────────────────────────────────────────────────────────────

test('swap of a service with replicas > 1 answers 422 swap-replicas-unsupported and changes nothing', async () => {
  const env = setup();
  const runId = await startRun(env);
  const before = { run: await runDoc(env, runId), store: await svcDoc(env, runId, 'store') };
  const mark = env.docker.calls.length;
  const framesBefore = env.frames.length;
  await assert.rejects(env.ctx.swap.swap(runId, 'store', { image: 'acme/store:1' }, { actor: { kind: 'user', id: 'u1' } }), (err) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 422);
    assert.equal(err.code, 'swap-replicas-unsupported');
    assert.equal(err.details.replicas, 3);
    return true;
  });
  assert.deepEqual(env.docker.calls.slice(mark), [], 'no docker call');
  assert.equal(env.frames.length, framesBefore, 'no SSE frame');
  assert.equal(env.ingest.sent.filter((s) => s.command.type === 'swap.begin').length, 0);
  assert.deepEqual(await runDoc(env, runId), before.run);
  assert.deepEqual(await svcDoc(env, runId, 'store'), before.store);
  // The service lock was released: restartService still works; the single-Target web can still be swapped.
  await env.controller.restartService(runId, 'store');
  const { done } = await env.controller.swapService(runId, 'web', { image: 'acme/web:1' }, { actor: { kind: 'user', id: 'u1' } });
  assert.equal((await done).status, 'done');
  await env.controller.stopRun(runId);
});

// ── Reconcile ─────────────────────────────────────────────────────────────────

test('reconcile after a server restart adopts every replica (audit and stop use all of them)', async () => {
  const env = setup();
  const runId = await startRun(env);
  const ids = storeNames(runId).map((n) => env.docker.byName(n).id);
  env.controller.close();

  // A new controller on the same store and docker (server restart).
  const ctx2 = { ...env.ctx, controller: null };
  const controller2 = createRunController(ctx2);
  ctx2.controller = controller2;
  const report = await controller2.reconcile();
  assert.deepEqual(report.adopted, [runId]);

  env.docker.byName(storeNames(runId)[2]).state = 'exited';
  await controller2.audit(runId);
  const store = await svcDoc(env, runId, 'store');
  assert.equal(store.status, 'degraded');
  assert.deepEqual(store.replicas.map((r) => r.containerId), ids);
  assert.deepEqual(store.replicas.map((r) => r.state), ['healthy', 'healthy', 'exited']);

  const mark = env.docker.calls.length;
  const res = await controller2.stopRun(runId);
  assert.equal(res.cleanup, 'done');
  for (const n of storeNames(runId)) assert.ok(env.docker.calls.slice(mark).some((c) => c[0] === 'remove' && c[1] === n), `remove ${n}`);
  assert.equal(targetsOf(env, runId).length, 0);
  controller2.close();
});

// ── Capacity ──────────────────────────────────────────────────────────────────

test('capacity: Target reservation × replicas, usage measures every replica', async () => {
  const MiB = 1024 * 1024;
  const base = DRIVER_RESERVATION + 3 * PROXY_RESERVATION;
  assert.equal(
    reservationOfConfig({ services: [{ id: 'a', replicas: 3 }, { id: 'b' }, { id: 'v', virtual: true }] }),
    base + 4 * DEFAULT_TARGET_RESERVATION,
  );
  assert.equal(
    reservationOfConfig({ services: [{ id: 'a', replicas: 2, resources: { memoryReservation: '512m' } }, { id: 'b', replicas: 1 }, { id: 'v', virtual: true }] }),
    base + 2 * 512 * MiB + DEFAULT_TARGET_RESERVATION,
  );
  // Normalized config of the replicas fixture: web 1 + store 3 Targets.
  assert.equal(reservationOfConfig(replicasConfig()), base + 4 * DEFAULT_TARGET_RESERVATION);

  const statsCalls = [];
  const run = { _id: 'r-rep', status: 'running', reservationBytes: 123 };
  const cap = createCapacity({
    config: {},
    store: {
      runs: { async list() { return { items: [run], nextCursor: null }; } },
      services: {
        async listByRun() {
          return [
            { serviceId: 'store', docker: { targetId: 't0', targetIds: ['t0', 't1', 't2'], proxyId: 'p1' } },
            { serviceId: 'web', docker: { targetId: 'w0', proxyId: 'p2' } },
          ];
        },
      },
    },
    docker: {
      async info() { return { memTotal: 8 * 1024 * MiB }; },
      async stats(id) {
        statsCalls.push(id);
        return { memBytes: 10 * MiB, cpuPercent: 1 };
      },
    },
  });
  const sum = await cap.summary();
  assert.deepEqual(statsCalls.sort(), ['p1', 'p2', 't0', 't1', 't2', 'w0']);
  assert.deepEqual(sum.usage, { memBytes: 60 * MiB, cpuPercent: 6 });
});

// ── Container logs ────────────────────────────────────────────────────────────

describe('container logs of replicas (test MongoDB)', () => {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
  const dbName = `airsim_test_${crypto.randomBytes(5).toString('hex')}`;
  let client;
  let db;
  before(async () => {
    client = await MongoClient.connect(uri);
    db = client.db(dbName);
  });
  after(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  test('every replica is collected and tagged; replicas 1 rows keep the M3 shape; 404/409 stop polling', async () => {
    const runId = `r${crypto.randomBytes(3).toString('hex')}`;
    await db.collection('services').insertMany([
      { _id: `${runId}/store`, runId, serviceId: 'store', status: 'healthy', docker: { targetId: 'S0', targetIds: ['S0', 'S1', 'S2'], proxyId: 'SP' } },
      { _id: `${runId}/web`, runId, serviceId: 'web', status: 'healthy', docker: { targetId: 'W0', proxyId: 'WP' } },
    ]);
    const out = new Map([['S0', 'zero\n'], ['S1', 'one\n'], ['WP', 'web proxy\n'], ['W0', 'web\n'], ['SP', 'store proxy\n']]);
    const calls = [];
    const warns = [];
    const docker = {
      async logs(id) {
        calls.push(id);
        // S2 was removed: the real adapter error shape (HttpError 502 + details.engineStatus).
        if (id === 'S2') throw new HttpError(502, 'docker-error', 'no such container', { engineStatus: 404 });
        return out.get(id) ?? '';
      },
    };
    const logs = createLogs({ db, docker, config: { retentionDays: 1 }, log: { warn: (...a) => warns.push(a) } });
    await logs.pollOnce();
    await logs.pollOnce();
    assert.equal(calls.filter((c) => c === 'S2').length, 1, 'removed replica polled once');
    assert.equal(warns.length, 0);

    const target = await logs.list(runId, 'store', { container: 'target' });
    assert.deepEqual(target.items.map((i) => [i.line, i.replica]).sort(), [['one', 1], ['zero', 0]]);
    const proxy = await logs.list(runId, 'store', { container: 'proxy' });
    assert.deepEqual(proxy.items.map((i) => i.line), ['store proxy']);
    assert.equal('replica' in proxy.items[0], false);
    const web = await logs.list(runId, 'web', { container: 'target' });
    assert.deepEqual(web.items.map((i) => Object.keys(i).sort()), [['line', 'stream', 'ts']]);
    const rows = await db.collection('container_logs').find({ runId, serviceId: 'web', container: 'target' }).toArray();
    assert.equal('replica' in rows[0], false);
  });
});
