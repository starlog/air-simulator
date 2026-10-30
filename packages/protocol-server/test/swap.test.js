// Run-time image swap (docs/m3-contracts.md §S6, PRD FR-1.12b, AC-P1-12): validation changes nothing, order of
// operations, plan revision +1, rollback when the new Target is unhealthy, other services untouched,
// virtual -> real (service network + proxy connect) and real -> virtual, plus the POST .../swap route.
// The fakes are copied from controller-m3.test.js (itself based on controller.test.js) and extended locally:
// images that crash on start, recorded control commands and hub frames.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import { compareSemver, parseSemver } from 'protocol-designer/versioning';
import { parseConfig } from '@airsim/shared/config-schema';
import { createRunController } from '../server/runs/controller.js';
import { createSwap, normalizeSwapTarget } from '../server/runs/swap.js';
import { createSwapRouter } from '../server/routes/swap.js';
import { HttpError, errorMiddleware } from '../server/errors.js';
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
      c.state = d.crashImages?.has(c.spec.image) ? 'exited' : 'running';
    },
    async stop(id) {
      const c = containers.get(id);
      calls.push(['stop', c?.name ?? id]);
      // d.stopError(container) -> error to throw (real adapter shapes), undefined to stop normally.
      const err = d.stopError?.(c);
      if (err) throw err;
      if (c) c.state = 'exited';
    },
    async remove(id) {
      calls.push(['remove', containers.get(id)?.name ?? id]);
      containers.delete(id);
    },
    async inspectContainer(id) {
      const c = containers.get(id);
      // Real adapter shape (docker.js toHttpError): engine 404 -> HttpError 502 docker-error + details.engineStatus.
      if (!c) throw new HttpError(502, 'docker-error', `(HTTP code 404) no such container - No such container: ${id}`, { engineStatus: 404 });
      // d.inspectError(container) -> error to throw, undefined to answer normally.
      const failure = d.inspectError?.(c);
      if (failure) throw failure;
      return {
        Id: c.id,
        Name: `/${c.name}`,
        Config: { Env: Object.entries(c.spec.env || {}).map(([k, v]) => `${k}=${v}`), Labels: clone(c.spec.labels) },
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

const STORE_V2_LABELS = {
  'io.aircode.sim.server.name': 'store-api',
  'io.aircode.sim.server.version': '3.7.0',
  'io.aircode.sim.protocols': JSON.stringify([{ name: 'Online Store API', version: '2.0.0' }]),
};
const LEDGER_LABELS = {
  'io.aircode.sim.server.name': 'ledger',
  'io.aircode.sim.server.version': '1.0.0',
  'io.aircode.sim.protocols': JSON.stringify([{ name: 'Wallet Ledger RPC', version: '1.0.0' }]),
};

function swapImages() {
  return {
    ...defaultImages(),
    'acme/store:2': imageInspect('sha256:store-v2', STORE_V2_LABELS),
    'acme/store:bad': imageInspect('sha256:store-bad', STORE_V2_LABELS),
    'acme/store:amd64': { ...imageInspect('sha256:store-amd64', STORE_V2_LABELS), Architecture: 'amd64' },
    'acme/nometa:1': imageInspect('sha256:nometa'),
    'acme/ledger:1': imageInspect('sha256:ledger-v1', LEDGER_LABELS),
  };
}

function setup({ serverConfig } = {}) {
  const store = fakeStore();
  const docker = fakeDocker({ images: swapImages() });
  docker.crashImages = new Set(['sha256:store-bad']);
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
      ...(serverConfig || {}),
    },
    store,
    docker,
    ingest,
    hub: { publish(runId, type, data) { frames.push({ runId, type, data: clone(data) }); } },
    catalog: fakeCatalog(),
    images: { async markUsed() {} },
    log: { info() {}, warn() {}, error() {}, debug() {} },
    controllerOptions: { healthPollMs: 5, auditIntervalMs: 3600000, flushTimeoutMs: 100, proxyReadyTimeoutMs: 1000 },
  };
  const controller = createRunController(ctx);
  ctx.controller = controller;
  ctx.swap = createSwap(ctx);
  return { ctx, store, docker, ingest, frames, controller };
}

function swapConfig(mutate) {
  const raw = {
    apiVersion: 'airsim/v1',
    name: 'swap',
    protocols: [{ ref: 'Online Store API', version: '2.0.0' }],
    services: [
      { id: 'web', image: 'acme/web:1', serves: [{ protocol: 'http', port: 3000 }], dependsOn: [{ service: 'store', condition: 'started' }] },
      {
        id: 'store',
        image: 'acme/store:1',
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

async function startRunning(env, config = swapConfig()) {
  const { runId } = await env.controller.createRun(config, { name: 'swap', owner: { kind: 'user', id: 'u1', email: 'dev@example.com' } });
  const run = await env.controller.settled(runId);
  assert.equal(run.status, 'running', JSON.stringify(run.error));
  return runId;
}

const ACTOR = { kind: 'user', id: 'u1', email: 'dev@example.com', name: 'Dev' };
const containerOf = (env, name) => env.docker.byName(name);
const planOf = (env, runId, serviceId, revision) => env.store._plans.get(`${runId}:${serviceId}:${revision}`);
const revisionsOf = (env, runId, serviceId) => [...env.store._plans.values()]
  .filter((p) => p.runId === runId && p.serviceId === serviceId)
  .map((p) => p.revision)
  .sort((a, b) => a - b);
/** Docker / control calls about service `sid` (its serviceId, or a container / network name `..._<sid>[_...]`). */
const callsAbout = (calls, sid) => calls.filter((c) => c.slice(1).some((x) => typeof x === 'string' && (x === sid || new RegExp(`_${sid}(_|$)`).test(x))));

/** Snapshot of everything a failed validation must leave untouched. */
async function stateOf(env, runId) {
  const run = await env.store.runs.get(runId);
  const services = await env.store.services.listByRun(runId);
  return {
    swaps: run.swaps,
    config: run.config,
    topology: run.topology,
    status: run.status,
    services: services.map((s) => ({ id: s.serviceId, status: s.status, planRevision: s.planRevision, image: s.image, docker: s.docker })),
    plans: [...env.store._plans.keys()].sort(),
    containers: [...env.docker.containers.values()].map((c) => [c.id, c.name, c.state, c.spec.image]),
    networks: [...env.docker.networks.keys()].sort(),
  };
}

// ── normalizeSwapTarget ───────────────────────────────────────────────────────

test('normalizeSwapTarget accepts { image } or { virtual: true } only', () => {
  assert.deepEqual(normalizeSwapTarget({ image: ' acme/store:2 ' }), { image: 'acme/store:2' });
  assert.deepEqual(normalizeSwapTarget({ virtual: true }), { virtual: true });
  assert.deepEqual(normalizeSwapTarget({ image: 'acme/store:2', virtual: false }), { image: 'acme/store:2' });
  for (const bad of [null, [], {}, { image: '' }, { image: 3 }, { virtual: 'yes' }, { image: 'a b' }, { image: 'x:1', virtual: true }, { virtual: false }]) {
    assert.throws(() => normalizeSwapTarget(bad), (err) => err instanceof HttpError && err.status === 400 && err.code === 'bad-request', JSON.stringify(bad));
  }
});

// ── Validation failures change nothing ────────────────────────────────────────

test('validation failures answer 404/409/422 and change nothing (no control command, no container touched)', async () => {
  const env = setup();
  const runId = await startRunning(env);
  const before = await stateOf(env, runId);
  const mark = env.docker.calls.length;
  const framesBefore = env.frames.length;
  const cases = [
    [{ image: 'acme/missing:1' }, 'store', 404, 'image-not-found'],
    [{ image: 'acme/nometa:1' }, 'store', 422, 'metadata-missing'],
    [{ image: 'acme/store:amd64' }, 'store', 422, 'platform-mismatch'],
    [{ virtual: true }, 'ledger', 409, 'service-already-virtual'],
    [{ image: 'acme/store:2' }, 'nope', 404, 'service-not-found'],
    [{ image: 'acme/store:2' }, 'driver', 404, 'service-not-found'],
    [{ bogus: 1 }, 'store', 400, 'bad-request'],
  ];
  for (const [to, serviceId, status, code] of cases) {
    await assert.rejects(env.ctx.swap.swap(runId, serviceId, to, { actor: ACTOR }), (err) => {
      assert.equal(err.status, status, `${JSON.stringify(to)} ${serviceId}: ${err.message}`);
      assert.equal(err.code, code);
      return true;
    });
  }
  await assert.rejects(env.ctx.swap.swap('r-nope', 'store', { image: 'acme/store:2' }), { code: 'run-not-found' });
  // Only image inspections happened: no stop/remove/create, no control command to any proxy.
  const after = env.docker.calls.slice(mark);
  assert.deepEqual([...new Set(after.map((c) => c[0]))], ['imageInspect']);
  assert.deepEqual(await stateOf(env, runId), before);
  assert.equal(env.frames.slice(framesBefore).length, 0, 'no SSE frame (swap, service.status, plan.updated)');
  // The lock was released: a valid swap still goes through.
  const { done } = await env.controller.swapService(runId, 'store', { image: 'acme/store:2' }, { actor: ACTOR });
  assert.equal((await done).status, 'done');
  await env.controller.stopRun(runId);
});

test('a stopped run and a busy service refuse the swap', async () => {
  const env = setup();
  const runId = await startRunning(env);
  const [a, b] = await Promise.allSettled([
    env.controller.swapService(runId, 'store', { image: 'acme/store:2' }, { actor: ACTOR }),
    env.controller.swapService(runId, 'store', { image: 'acme/store:2' }, { actor: ACTOR }),
  ]);
  assert.equal(a.status, 'fulfilled');
  assert.equal(b.status, 'rejected');
  assert.equal(b.reason.code, 'service-busy');
  await assert.rejects(env.controller.restartService(runId, 'store'), { code: 'service-busy' });
  await a.value.done;
  await env.controller.stopRun(runId);
  await assert.rejects(env.controller.swapService(runId, 'store', { image: 'acme/store:2' }), { status: 409, code: 'run-not-running' });
});

// ── Success ──────────────────────────────────────────────────────────────────

test('swap image: FR-1.12b order, plan revision +1, history, SSE, files re-injected, other services untouched', async () => {
  const env = setup();
  const runId = await startRunning(env);
  const targetName = `airsim_${runId}_store`;
  const oldTarget = containerOf(env, targetName);
  const others = Object.fromEntries(['web', 'ledger'].map((sid) => [sid, {
    target: containerOf(env, `airsim_${runId}_${sid}`)?.id ?? null,
    proxy: containerOf(env, `airsim_${runId}_${sid}_proxy`).id,
  }]));
  const otherRecords = Object.fromEntries(await Promise.all(['web', 'ledger', 'driver'].map(async (sid) => [sid, await env.store.services.get(runId, sid)])));
  const mark = env.docker.calls.length;
  const frameMark = env.frames.length;

  const { swapId, done } = await env.ctx.swap.swap(runId, 'store', { image: 'acme/store:2' }, { actor: ACTOR });
  assert.match(swapId, /^sw-/);
  const final = await done;
  assert.equal(final.status, 'done', JSON.stringify(final.error));

  // Order of operations (validation first: only an image inspection before swap.begin).
  const calls = env.docker.calls.slice(mark).filter((c) => c[0] !== 'imageInspect');
  assert.deepEqual(calls, [
    ['control', 'store', 'swap.begin'],
    ['stop', targetName],
    ['remove', targetName],
    ['control', 'store', 'plan.updated'],
    ['createContainer', targetName, 'target'],
    ['putFiles', targetName],
    ['start', targetName],
    ['control', 'store', 'swap.end'],
  ]);
  const begin = env.ingest.sent.find((s) => s.command.type === 'swap.begin');
  assert.equal(begin.command.swapId, swapId);
  assert.deepEqual(env.ingest.sent.find((s) => s.command.type === 'plan.updated').command, { type: 'plan.updated', revision: 2 });

  // New Target: new image id, same name / network / files.
  assert.equal(env.docker.containers.has(oldTarget.id), false);
  const t = containerOf(env, targetName);
  assert.notEqual(t.id, oldTarget.id);
  assert.equal(t.spec.image, 'sha256:store-v2');
  assert.deepEqual(t.spec.network, oldTarget.spec.network);
  assert.deepEqual(t.files.map((f) => [f.path, f.content]), [['/etc/store/app.yaml', 'mode: test\n']]);
  assert.equal(t.state, 'running');

  // Plan revision +1 with the new S; revision 1 is kept.
  assert.deepEqual(revisionsOf(env, runId, 'store'), [1, 2]);
  const plan = planOf(env, runId, 'store', 2);
  assert.equal(plan.revision, 2);
  assert.equal(plan.protocols[0].supported.version, '2.0.0');
  assert.equal(plan.protocols[0].target.version, '2.0.0');
  assert.equal(planOf(env, runId, 'store', 1).protocols[0].supported.version, '1.1.0');
  assert.deepEqual(plan.ingress, planOf(env, runId, 'store', 1).ingress);
  assert.deepEqual(plan.egress, planOf(env, runId, 'store', 1).egress);

  // Service record + run doc.
  const rec = await env.store.services.get(runId, 'store');
  assert.equal(rec.status, 'healthy');
  assert.equal(rec.planRevision, 2);
  assert.equal(rec.image.id, 'sha256:store-v2');
  assert.equal(rec.image.ref, 'acme/store:2');
  assert.equal(rec.metadata.releaseVersion, '3.7.0');
  assert.equal(rec.serves[0].supportedVersion, '2.0.0');
  assert.equal(rec.serves[0].targetVersion, '2.0.0');
  assert.equal(rec.docker.targetId, t.id);
  const run = await env.store.runs.get(runId);
  assert.equal(run.status, 'running');
  assert.equal(run.config.services.find((s) => s.id === 'store').image, 'acme/store:2');
  assert.equal(run.swaps.length, 1);
  const sw = run.swaps[0];
  assert.equal(sw.swapId, swapId);
  assert.equal(sw.serviceId, 'store');
  assert.equal(sw.status, 'done');
  assert.deepEqual(sw.from, { image: 'acme/store:1', imageId: 'sha256:store-v1', planRevision: 1, virtual: false });
  assert.deepEqual(sw.to, { image: 'acme/store:2', imageId: 'sha256:store-v2', planRevision: 2, virtual: false });
  assert.deepEqual(sw.actor, ACTOR);
  assert.ok(sw.startedAt instanceof Date && sw.finishedAt instanceof Date && sw.finishedAt >= sw.startedAt);
  assert.equal(sw.error, undefined);

  // SSE: swap running -> done, service swapping -> healthy, plan.updated revision 2.
  const frames = env.frames.slice(frameMark);
  assert.deepEqual(frames.filter((f) => f.type === 'swap').map((f) => f.data), [
    { serviceId: 'store', swapId, status: 'running' },
    { serviceId: 'store', swapId, status: 'done' },
  ]);
  assert.deepEqual(frames.filter((f) => f.type === 'service.status').map((f) => [f.data.serviceId, f.data.status]), [
    ['store', 'swapping'],
    ['store', 'healthy'],
  ]);
  assert.deepEqual(frames.filter((f) => f.type === 'plan.updated').map((f) => f.data), [{ serviceId: 'store', revision: 2 }]);

  // Other services, their proxies and the store proxy are untouched.
  for (const sid of ['web', 'ledger']) {
    assert.equal(containerOf(env, `airsim_${runId}_${sid}_proxy`).id, others[sid].proxy);
    assert.equal(containerOf(env, `airsim_${runId}_${sid}`)?.id ?? null, others[sid].target);
    assert.deepEqual(callsAbout(env.docker.calls.slice(mark), sid), [], `no call about ${sid}`);
    assert.deepEqual(revisionsOf(env, runId, sid), [1]);
  }
  for (const sid of ['web', 'ledger', 'driver']) {
    assert.deepEqual(await env.store.services.get(runId, sid), otherRecords[sid], `${sid} record unchanged`);
  }
  assert.equal(containerOf(env, `airsim_${runId}_store_proxy`).state, 'running');
  assert.equal(env.docker.calls.slice(mark).some((c) => c[0] === 'connectNetwork' || c[0] === 'createNetwork'), false);

  // The controller keeps working with the swapped Target (restart uses the new pinned image id).
  const r = await env.controller.restartService(runId, 'store');
  assert.equal(r.imageId, 'sha256:store-v2');
  assert.equal(containerOf(env, targetName).spec.image, 'sha256:store-v2');
  await env.controller.stopRun(runId);
});

// ── Rollback ─────────────────────────────────────────────────────────────────

test('new Target health failure rolls back to the previous image id and plan (new revision)', async () => {
  const env = setup();
  const runId = await startRunning(env);
  const targetName = `airsim_${runId}_store`;
  const mark = env.docker.calls.length;
  const frameMark = env.frames.length;
  const { swapId, done } = await env.controller.swapService(runId, 'store', { image: 'acme/store:bad' }, { actor: ACTOR });
  const final = await done;
  assert.equal(final.status, 'rolled-back');
  assert.equal(final.error.code, 'swap-unhealthy');

  const calls = env.docker.calls.slice(mark).filter((c) => c[0] !== 'imageInspect');
  assert.deepEqual(calls, [
    ['control', 'store', 'swap.begin'],
    ['stop', targetName],
    ['remove', targetName],
    ['control', 'store', 'plan.updated'],
    ['createContainer', targetName, 'target'],
    ['putFiles', targetName],
    ['start', targetName],
    // rollback
    ['stop', targetName],
    ['remove', targetName],
    ['control', 'store', 'plan.updated'],
    ['createContainer', targetName, 'target'],
    ['putFiles', targetName],
    ['start', targetName],
    ['control', 'store', 'swap.end'],
  ]);
  // Revision 2 = new plan, revision 3 = the previous plan again.
  assert.deepEqual(revisionsOf(env, runId, 'store'), [1, 2, 3]);
  assert.equal(planOf(env, runId, 'store', 2).protocols[0].supported.version, '2.0.0');
  const p3 = planOf(env, runId, 'store', 3);
  const p1 = planOf(env, runId, 'store', 1);
  assert.equal(p3.revision, 3);
  assert.deepEqual(p3.protocols, p1.protocols);
  assert.deepEqual(p3.policies, p1.policies);
  assert.deepEqual(env.ingest.sent.filter((s) => s.command.type === 'plan.updated').map((s) => s.command.revision), [2, 3]);

  const t = containerOf(env, targetName);
  assert.equal(t.spec.image, 'sha256:store-v1', 'previous pinned image id');
  assert.equal(t.state, 'running');
  const rec = await env.store.services.get(runId, 'store');
  assert.equal(rec.status, 'healthy');
  assert.equal(rec.planRevision, 3);
  assert.equal(rec.image.id, 'sha256:store-v1');
  assert.equal(rec.serves[0].supportedVersion, '1.1.0');
  const run = await env.store.runs.get(runId);
  assert.equal(run.status, 'running');
  assert.equal(run.config.services.find((s) => s.id === 'store').image, 'acme/store:1');
  assert.equal(run.swaps[0].status, 'rolled-back');
  assert.equal(run.swaps[0].error.code, 'swap-unhealthy');
  assert.equal(run.swaps[0].rollbackPlanRevision, 3);
  assert.deepEqual(env.frames.slice(frameMark).filter((f) => f.type === 'swap').map((f) => f.data.status), ['running', 'rolled-back']);
  assert.equal(env.frames.slice(frameMark).filter((f) => f.type === 'swap')[1].data.swapId, swapId);
  for (const sid of ['web', 'ledger']) assert.deepEqual(callsAbout(env.docker.calls.slice(mark), sid), []);
  await env.controller.stopRun(runId);
});

// ── virtual <-> real ─────────────────────────────────────────────────────────

/**
 * Makes waitForProxyReady observable: records ['ready', serviceId] in the docker calls and, like the real ingest
 * (handleReady), marks the service record ready. `fail(serviceId)` -> rejection message (never ready).
 */
function observeReady(env, { fail } = {}) {
  env.ingest.waitForProxyReady = async (runId, serviceId) => {
    env.docker.calls.push(['ready', serviceId]);
    const msg = fail?.(serviceId);
    if (msg) throw new Error(msg);
    await env.store.services.upsert(runId, serviceId, { 'proxy.ready': true, 'proxy.status': 'ready' });
    return true;
  };
}

const envOf = (c) => c.spec.env || {};

test('virtual -> real: creates the service network, recreates the proxy with the svc subnet, waits ready, then starts the Target', async () => {
  const env = setup();
  const runId = await startRunning(env);
  observeReady(env);
  const before = await env.store.runs.get(runId);
  const ledgerTopo = before.topology.services.find((t) => t.serviceId === 'ledger');
  assert.equal(ledgerTopo.networks.svc, undefined);
  const proxyName = `airsim_${runId}_ledger_proxy`;
  const oldProxy = clone(containerOf(env, proxyName));
  const oldSubnets = JSON.parse(envOf(oldProxy).AIRSIM_SUBNETS);
  assert.equal(oldSubnets.svc, undefined, 'the virtual proxy starts without a svc subnet');
  const tokenHash = (await env.store.services.get(runId, 'ledger')).tokenHash;
  const netName = `airsim_${runId}_svc_ledger`;
  const targetName = `airsim_${runId}_ledger`;
  const mark = env.docker.calls.length;
  const sentMark = env.ingest.sent.length;

  const { swapId, done } = await env.controller.swapService(runId, 'ledger', { image: 'acme/ledger:1' }, { actor: ACTOR });
  const final = await done;
  assert.equal(final.status, 'done', JSON.stringify(final.error));
  assert.deepEqual(final.from, { image: null, imageId: null, planRevision: 1, virtual: true });
  assert.deepEqual(final.to, { image: 'acme/ledger:1', imageId: 'sha256:ledger-v1', planRevision: 2, virtual: false });

  // Order: network, proxy recreated (old one stopped + removed first, same name), ready awaited, swap.begin again
  // to the new proxy, and only then plan.updated, the Target and swap.end.
  const calls = env.docker.calls.slice(mark).filter((c) => c[0] !== 'imageInspect');
  assert.deepEqual(calls, [
    ['control', 'ledger', 'swap.begin'],
    ['createNetwork', netName],
    ['connectNetwork', proxyName, netName],
    ['stop', proxyName],
    ['remove', proxyName],
    ['createContainer', proxyName, 'proxy'],
    ['connectNetwork', proxyName, ledgerTopo.networks.sim.name],
    ['connectNetwork', proxyName, netName],
    ['start', proxyName],
    ['ready', 'ledger'],
    ['control', 'ledger', 'swap.begin'],
    ['control', 'ledger', 'plan.updated'],
    ['createContainer', targetName, 'target'],
    ['start', targetName],
    ['control', 'ledger', 'swap.end'],
  ]);
  assert.deepEqual(env.ingest.sent.slice(sentMark).filter((x) => x.command.type === 'swap.begin').map((x) => x.command.swapId), [swapId, swapId]);
  // The new network is an internal /26 inside the run /20 that no other network uses.
  const net = env.docker.networks.get(netName);
  assert.equal(net.internal, true);
  assert.deepEqual(net.labels, { 'io.aircode.sim.run': runId, 'io.aircode.sim.network': 'svc', 'io.aircode.sim.service': 'ledger' });
  const others = before.topology.networks.map((n) => n.subnet);
  assert.equal(others.includes(net.subnet), false);
  const base = before.topology.subnet.split('/')[0].split('.').slice(0, 2).join('.');
  assert.ok(net.subnet.startsWith(`${base}.`) && net.subnet.endsWith('/26'), net.subnet);
  // New proxy: AIRSIM_SUBNETS with the svc subnet, same token / env / volumes / labels / ctl + sim addresses,
  // connected to the svc network with the other services as aliases. Target on the new network.
  assert.equal(env.docker.containers.has(oldProxy.id), false, 'old proxy removed');
  const proxy = containerOf(env, proxyName);
  assert.notEqual(proxy.id, oldProxy.id);
  assert.equal(proxy.state, 'running');
  const run = await env.store.runs.get(runId);
  const topo = run.topology.services.find((t) => t.serviceId === 'ledger');
  assert.deepEqual(JSON.parse(envOf(proxy).AIRSIM_SUBNETS), { ...oldSubnets, svc: net.subnet });
  const { AIRSIM_SUBNETS: _n, ...newRest } = envOf(proxy);
  const { AIRSIM_SUBNETS: _o, ...oldRest } = envOf(oldProxy);
  assert.deepEqual(newRest, oldRest, 'same env apart from AIRSIM_SUBNETS (ingest token kept)');
  assert.equal(envOf(proxy).AIRSIM_TOKEN, 'tok-ledger');
  assert.equal((await env.store.services.get(runId, 'ledger')).tokenHash, tokenHash, 'no new token issued');
  assert.deepEqual(proxy.spec.mounts, oldProxy.spec.mounts, 'same spool volume');
  assert.ok(proxy.spec.mounts.some((m) => m.source === `airsim_${runId}_ledger_spool`));
  assert.deepEqual(proxy.spec.labels, oldProxy.spec.labels);
  assert.deepEqual(proxy.spec.network, oldProxy.spec.network);
  assert.deepEqual(proxy.spec.publish, oldProxy.spec.publish);
  assert.equal(proxy.networks[ledgerTopo.networks.sim.name].IPAddress, ledgerTopo.networks.sim.ip);
  assert.equal(proxy.networks[netName].IPAddress, topo.networks.svc.proxyIp);
  assert.deepEqual(proxy.networks[netName].Aliases.sort(), ['store', 'web']);
  const target = containerOf(env, targetName);
  assert.equal(target.spec.image, 'sha256:ledger-v1');
  assert.deepEqual(target.spec.network, { name: netName, ip: topo.networks.svc.targetIp, aliases: ['target'] });
  assert.equal(topo.virtual, false);
  assert.equal(topo.containers.target, targetName);
  assert.ok(run.topology.networks.some((n) => n.name === netName && n.kind === 'svc'));
  assert.equal(run.network.services.ledger, net.subnet);
  const cfg = run.config.services.find((s) => s.id === 'ledger');
  assert.equal(cfg.image, 'acme/ledger:1');
  assert.notEqual(cfg.virtual, true);

  const rec = await env.store.services.get(runId, 'ledger');
  assert.equal(rec.virtual, false);
  assert.equal(rec.status, 'healthy');
  assert.equal(rec.image.id, 'sha256:ledger-v1');
  assert.equal(rec.docker.targetId, target.id);
  assert.equal(rec.docker.targetIp, topo.networks.svc.targetIp);
  assert.equal(rec.docker.proxyId, proxy.id, 'services doc follows the new proxy');
  assert.equal(rec.proxy.ready, true);
  assert.equal(rec.serves[0].supportedVersion, '1.0.0');
  const plan = planOf(env, runId, 'ledger', 2);
  assert.equal(plan.protocols[0].supported.version, '1.0.0');
  assert.equal(planOf(env, runId, 'ledger', 1).protocols[0].supported, null);
  for (const sid of ['web', 'store']) assert.deepEqual(callsAbout(env.docker.calls.slice(mark), sid), []);

  // Docker events of the replaced proxy are ignored; the new one is the tracked proxy of the service.
  const ctlRun = await env.controller.getRun(runId);
  assert.equal(ctlRun.status, 'running');

  // Teardown removes the new network and the new proxy with the run.
  await env.controller.stopRun(runId);
  assert.equal(env.docker.networks.has(netName), false);
  assert.equal(containerOf(env, proxyName), undefined);
});

test('virtual -> real: the new proxy never becomes ready -> failed, proxy-failed, no plan.updated and no Target', async () => {
  const env = setup();
  const runId = await startRunning(env);
  observeReady(env, { fail: (sid) => (sid === 'ledger' ? 'proxy not ready within 1000ms' : null) });
  const proxyName = `airsim_${runId}_ledger_proxy`;
  const targetName = `airsim_${runId}_ledger`;
  const mark = env.docker.calls.length;
  const frameMark = env.frames.length;
  const { done } = await env.controller.swapService(runId, 'ledger', { image: 'acme/ledger:1' }, { actor: ACTOR });
  const final = await done;
  assert.equal(final.status, 'failed');
  assert.equal(final.error.code, 'proxy-not-ready');
  assert.equal(final.error.details.serviceId, 'ledger');
  assert.match(final.error.details.logs, /ingest-unreachable/);
  assert.equal(final.error.rollback.code, 'rollback-unhealthy');

  const calls = env.docker.calls.slice(mark).filter((c) => c[0] !== 'imageInspect');
  const at = (c) => calls.findIndex((x) => JSON.stringify(x) === JSON.stringify(c));
  assert.ok(at(['ready', 'ledger']) > at(['start', proxyName]), JSON.stringify(calls));
  assert.equal(calls.some((c) => c[0] === 'control' && c[2] === 'plan.updated'), false, 'no plan.updated');
  assert.equal(containerOf(env, targetName), undefined, 'no Target created');
  assert.deepEqual(calls[calls.length - 1], ['control', 'ledger', 'swap.end']);
  assert.deepEqual(revisionsOf(env, runId, 'ledger'), [1]);
  const rec = await env.store.services.get(runId, 'ledger');
  assert.equal(rec.status, 'proxy-failed');
  assert.equal(rec.virtual, true, 'still virtual');
  assert.equal(rec.planRevision, 1);
  assert.equal(rec.docker.proxyId, containerOf(env, proxyName).id);
  const run = await env.store.runs.get(runId);
  assert.equal(run.config.services.find((s) => s.id === 'ledger').virtual, true);
  assert.equal(run.swaps[0].status, 'failed');
  assert.deepEqual(env.frames.slice(frameMark).filter((f) => f.type === 'swap').map((f) => f.data.status), ['running', 'failed']);
  assert.equal(env.frames.slice(frameMark).some((f) => f.type === 'plan.updated'), false);
  await env.controller.stopRun(runId);
});

test('virtual -> real: engine errors on the old proxy (real adapter shapes) still end with a recreated proxy', async () => {
  const env = setup();
  const runId = await startRunning(env);
  observeReady(env);
  const proxyName = `airsim_${runId}_ledger_proxy`;
  const oldId = containerOf(env, proxyName).id;
  const netName = `airsim_${runId}_svc_ledger`;
  // inspect and stop fail like docker.js toHttpError: HttpError 502 docker-error + details.engineStatus.
  env.docker.inspectError = (c) => (c.id === oldId ? new HttpError(502, 'docker-error', '(HTTP code 500) server error - inspect failed', { engineStatus: 500 }) : undefined);
  env.docker.stopError = (c) => (c?.id === oldId ? new HttpError(502, 'docker-error', '(HTTP code 500) server error - stop failed', { engineStatus: 500 }) : undefined);
  const issued = [];
  const issue = env.ingest.issueToken;
  env.ingest.issueToken = async (rid, sid) => {
    issued.push(sid);
    return issue(rid, sid);
  };
  const { done } = await env.controller.swapService(runId, 'ledger', { image: 'acme/ledger:1' }, { actor: ACTOR });
  const final = await done;
  env.docker.inspectError = null;
  env.docker.stopError = null;
  assert.equal(final.status, 'done', JSON.stringify(final.error));
  const proxy = containerOf(env, proxyName);
  assert.notEqual(proxy.id, oldId);
  assert.equal(env.docker.containers.has(oldId), false);
  const net = env.docker.networks.get(netName);
  assert.equal(JSON.parse(envOf(proxy).AIRSIM_SUBNETS).svc, net.subnet);
  // The old env was unreadable: a new ingest token was issued for the new proxy.
  assert.deepEqual(issued, ['ledger']);
  assert.equal(envOf(proxy).AIRSIM_TOKEN, 'tok-ledger');
  assert.equal((await env.store.services.get(runId, 'ledger')).docker.proxyId, proxy.id);
  assert.equal((await env.store.services.get(runId, 'ledger')).status, 'healthy');
  await env.controller.stopRun(runId);
});

test('real -> virtual: removes the Target, compiles an all-simulate plan, no new container', async () => {
  const env = setup();
  const runId = await startRunning(env);
  const targetName = `airsim_${runId}_store`;
  const mark = env.docker.calls.length;
  const { done } = await env.controller.swapService(runId, 'store', { virtual: true }, { actor: ACTOR });
  const final = await done;
  assert.equal(final.status, 'done', JSON.stringify(final.error));
  assert.deepEqual(final.to, { image: null, imageId: null, planRevision: 2, virtual: true });
  const calls = env.docker.calls.slice(mark);
  assert.deepEqual(calls, [
    ['control', 'store', 'swap.begin'],
    ['stop', targetName],
    ['remove', targetName],
    ['control', 'store', 'plan.updated'],
    ['control', 'store', 'swap.end'],
  ]);
  assert.equal(containerOf(env, targetName), undefined);
  const plan = planOf(env, runId, 'store', 2);
  assert.equal(plan.protocols[0].supported, null);
  assert.ok(plan.protocols[0].operations.every((op) => op.decision === 'simulate'), 'virtual = simulate everything');
  const rec = await env.store.services.get(runId, 'store');
  assert.equal(rec.virtual, true);
  assert.equal(rec.status, 'healthy');
  assert.equal(rec.image, null);
  const run = await env.store.runs.get(runId);
  assert.equal(run.config.services.find((s) => s.id === 'store').virtual, true);
  assert.equal(run.topology.services.find((t) => t.serviceId === 'store').containers.target, null);
  // The audit tick ignores the (now virtual) service and the run stays running.
  await env.controller.audit(runId);
  assert.equal((await env.store.runs.get(runId)).status, 'running');
  // ...and it can be swapped back to a real image on the kept service network; its proxy already has the svc
  // subnet, so it is neither recreated nor reconnected.
  const proxyId = containerOf(env, `airsim_${runId}_store_proxy`).id;
  const backMark = env.docker.calls.length;
  const back = await env.controller.swapService(runId, 'store', { image: 'acme/store:1' }, { actor: ACTOR });
  assert.equal((await back.done).status, 'done');
  assert.equal(containerOf(env, `airsim_${runId}_store_proxy`).id, proxyId);
  assert.deepEqual(env.docker.calls.slice(backMark).filter((c) => c[0] !== 'imageInspect'), [
    ['control', 'store', 'swap.begin'],
    ['control', 'store', 'plan.updated'],
    ['createContainer', targetName, 'target'],
    ['putFiles', targetName],
    ['start', targetName],
    ['control', 'store', 'swap.end'],
  ]);
  assert.equal(containerOf(env, targetName).spec.image, 'sha256:store-v1');
  assert.deepEqual(revisionsOf(env, runId, 'store'), [1, 2, 3]);
  await env.controller.stopRun(runId);
});

test('the DNS stub names of the previous plan are kept on the swapped plan', async () => {
  const env = setup({ serverConfig: { dnsStub: true } });
  const runId = await startRunning(env);
  const { done } = await env.controller.swapService(runId, 'store', { image: 'acme/store:2' }, { actor: ACTOR });
  assert.equal((await done).status, 'done');
  assert.deepEqual(planOf(env, runId, 'store', 2).system.dnsStub, planOf(env, runId, 'store', 1).system.dnsStub);
  assert.ok(Object.keys(planOf(env, runId, 'store', 2).system.dnsStub.names).length > 0);
  await env.controller.stopRun(runId);
});

test('stopping the run during a swap ends it without a rollback', async () => {
  const env = setup();
  const runId = await startRunning(env);
  // Hold the swap in its health wait: the new Target never becomes healthy (http healthcheck, no proxy report).
  const svc = env.controller;
  const cfgRun = await env.store.runs.get(runId);
  cfgRun.config.services.find((s) => s.id === 'store').healthcheck = { http: { path: '/health', port: 8080 } };
  await env.store.runs.update(runId, { config: cfgRun.config });
  // Fresh controller adopts the run with the healthcheck config.
  svc.close();
  const ctl = createRunController(env.ctx);
  env.ctx.controller = ctl;
  await ctl.reconcile();
  const { done } = await ctl.swapService(runId, 'store', { image: 'acme/store:2' }, { actor: ACTOR });
  await new Promise((r) => setTimeout(r, 30));
  const stopped = await ctl.stopRun(runId);
  assert.equal(stopped.status, 'stopped');
  const final = await done;
  assert.equal(final.status, 'failed');
  assert.equal(final.error.code, 'run-stopping');
  assert.deepEqual(revisionsOf(env, runId, 'store'), [1, 2], 'no rollback revision');
  assert.equal([...env.docker.containers.values()].filter((c) => c.name.startsWith(`airsim_${runId}`)).length, 0);
  ctl.close();
});

test('reconcile after a restart fails interrupted swaps and releases the swapping state', async () => {
  const env = setup();
  const runId = await startRunning(env);
  // Simulate a crash in the middle of a swap: the persisted state says "swapping" / "running".
  const run = await env.store.runs.get(runId);
  await env.store.runs.update(runId, { swaps: [...(run.swaps || []), { swapId: 'sw-x', serviceId: 'store', status: 'running', startedAt: new Date() }] });
  await env.store.services.upsert(runId, 'store', { status: 'swapping' });
  env.controller.close();
  const ctl = createRunController(env.ctx);
  env.ctx.controller = ctl;
  await ctl.reconcile();
  const after = await env.store.runs.get(runId);
  const rec = after.swaps.find((w) => w.swapId === 'sw-x');
  assert.equal(rec.status, 'failed');
  assert.equal(rec.error.code, 'interrupted');
  assert.notEqual((await env.store.services.get(runId, 'store')).status, 'swapping');
  ctl.close();
});

// ── Route ────────────────────────────────────────────────────────────────────

async function listen(app) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('POST /api/sim/runs/:runId/services/:serviceId/swap: owner/admin, 202 { swapId }, audit run.swap', async () => {
  const env = setup();
  const runId = await startRunning(env);
  const audits = [];
  env.ctx.auth = {
    canControlRun: (user, run) => user?.role === 'admin' || user?.id === run.owner?.id,
    async audit(req, action, target, detail) {
      audits.push({ user: req.user.id, action, target, detail });
    },
  };
  const users = { owner: { id: 'u1', email: 'dev@example.com', name: 'Dev', role: 'member' }, other: { id: 'u2', role: 'member' } };
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = users[req.headers['x-user']] ?? null;
    next();
  });
  app.use('/api/sim/runs', createSwapRouter(env.ctx));
  app.use(errorMiddleware);
  const { server, base } = await listen(app);
  const post = async (user, p, body) => {
    const res = await fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-user': user }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  try {
    const url = `/api/sim/runs/${runId}/services/store/swap`;
    let r = await post('other', url, { image: 'acme/store:2' });
    assert.equal(r.status, 403);
    assert.equal(r.body.code, 'forbidden');
    r = await post('owner', url, { image: 'acme/store:2', virtual: true });
    assert.equal(r.status, 400);
    r = await post('owner', `/api/sim/runs/r-nope/services/store/swap`, { image: 'acme/store:2' });
    assert.equal(r.status, 404);
    assert.equal(r.body.code, 'run-not-found');
    r = await post('owner', url, { image: 'acme/missing:1' });
    assert.equal(r.status, 404);
    assert.equal(r.body.code, 'image-not-found');
    assert.equal(audits.length, 0, 'refused swaps are not audited');
    assert.equal((await env.store.runs.get(runId)).swaps.length, 0);

    r = await post('owner', url, { image: 'acme/store:2' });
    assert.equal(r.status, 202);
    assert.deepEqual(Object.keys(r.body), ['swapId']);
    assert.match(r.body.swapId, /^sw-/);
    assert.deepEqual(audits, [{ user: 'u1', action: 'run.swap', target: { kind: 'run', id: runId }, detail: { serviceId: 'store', swapId: r.body.swapId, image: 'acme/store:2' } }]);
    await env.controller.settled(runId);
    for (let i = 0; i < 200; i += 1) {
      const run = await env.store.runs.get(runId);
      if (run.swaps[0]?.status !== 'running') break;
      await new Promise((res) => setTimeout(res, 5));
    }
    const run = await env.store.runs.get(runId);
    assert.equal(run.swaps[0].status, 'done');
    assert.deepEqual(run.swaps[0].actor, { kind: 'user', id: 'u1', email: 'dev@example.com', name: 'Dev' });
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
  await env.controller.stopRun(runId);
});
