import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { compareSemver, parseSemver } from 'protocol-designer/versioning';
import { parseConfig } from '@airsim/shared/config-schema';
import { createRunController, willRestart, restartPolicy, WATCHED_EVENTS } from '../server/runs/controller.js';
import { decodeEvents } from '../server/runs/docker.js';
import { HttpError } from '../server/errors.js';
import { loadDesignerFixtures } from './helpers/designer-fixtures.js';

// ── Fakes (local copy of controller.test.js, the docker fake extended with events()) ───────────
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
  const subscriptions = [];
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
    subscriptions,
    failEvents: 0, // number of events() calls that reject
    byName: (name) => [...containers.values()].find((c) => c.name === name),
    live: () => subscriptions.filter((s) => !s.stream.destroyed),
    /** Delivers an event to every live subscription (filters are deliberately ignored). */
    emit(ev) {
      for (const s of d.live()) s.stream.write(ev);
    },
    async events(opts) {
      calls.push(['events', opts]);
      if (d.failEvents > 0) {
        d.failEvents -= 1;
        throw new HttpError(502, 'docker-error', 'events unavailable');
      }
      const stream = new PassThrough({ objectMode: true });
      subscriptions.push({ opts, stream });
      return stream;
    },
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
      containers.set(id, {
        id, name: spec.name, spec: clone(spec), state: 'created', networks: nets, files: [], health: null,
        restarting: false, restartCount: 0, exitCode: null,
      });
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
      calls.push(['inspectContainer', c?.name ?? id]);
      if (!c) throw new HttpError(502, 'docker-error', `no such container: ${id}`);
      return {
        Id: c.id,
        Name: `/${c.name}`,
        RestartCount: c.restartCount,
        State: {
          Status: c.restarting ? 'restarting' : c.state,
          Running: c.state === 'running',
          Restarting: c.restarting,
          ExitCode: c.exitCode ?? (c.state === 'exited' ? 137 : 0),
          ...(c.health ? { Health: { Status: c.health } } : {}),
        },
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
        return { ok: true };
      },
    },
    async revokeRun(runId) {
      ing.revoked.push(runId);
    },
  };
  return ing;
}

function setup({ options } = {}) {
  const store = fakeStore();
  const docker = fakeDocker();
  const ingest = fakeIngest(docker, store);
  const published = [];
  const hub = { publish: (runId, type, data) => published.push({ runId, type, data, at: Date.now() }) };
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
    controllerOptions: {
      healthPollMs: 5,
      auditIntervalMs: 3600000,
      flushTimeoutMs: 100,
      proxyReadyTimeoutMs: 1000,
      eventsRetryMs: 10,
      eventsRetryMaxMs: 40,
      dieVerifyMs: 30,
      ...(options || {}),
    },
  };
  const controller = createRunController(ctx);
  return { ctx, store, docker, ingest, hub, published, controller };
}

function config(mutate) {
  const raw = {
    apiVersion: 'airsim/v1',
    name: 'events',
    protocols: [{ ref: 'Online Store API', version: '2.0.0' }],
    services: [
      {
        id: 'store',
        image: 'acme/store:1',
        serves: [{ protocol: 'Online Store API', port: 8080 }],
        dependsOn: [{ service: 'db', condition: 'started' }],
        restart: 'on-failure:3',
      },
      { id: 'db', image: 'postgres:16', serves: [{ protocol: 'tcp', port: 5432 }], restart: 'no' },
      { id: 'ledger', virtual: true, serves: [{ protocol: 'Wallet Ledger RPC', port: 9000 }] },
    ],
  };
  if (mutate) mutate(raw);
  const r = parseConfig(raw);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return r.config;
}

async function startRunning(env, cfg = config()) {
  const { runId } = await env.controller.createRun(cfg, { name: 'events' });
  const run = await env.controller.settled(runId);
  assert.equal(run.status, 'running', JSON.stringify(run.error));
  return { runId, run };
}

const tick = (ms = 2) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeoutMs = 2000, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await tick();
  }
}

function event(c, action, attrs = {}) {
  return {
    Type: 'container',
    Action: action,
    status: action,
    id: c.id,
    Actor: { ID: c.id, Attributes: { ...c.spec.labels, name: c.name, image: c.spec.image, ...attrs } },
    time: Math.floor(Date.now() / 1000),
    timeNano: Date.now() * 1e6,
  };
}

const statusEvents = (env, serviceId, from = 0) =>
  env.published.slice(from).filter((e) => e.type === 'service.status' && e.data.serviceId === serviceId);

async function runStatus(env, runId) {
  return (await env.store.runs.get(runId)).status;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test('willRestart follows the engine restart policy semantics', () => {
  assert.equal(willRestart(restartPolicy('on-failure:3'), 1, 0), true);
  assert.equal(willRestart(restartPolicy('on-failure:3'), 1, 2), true);
  assert.equal(willRestart(restartPolicy('on-failure:3'), 1, 3), false);
  assert.equal(willRestart(restartPolicy('on-failure'), 137, 99), true);
  assert.equal(willRestart(restartPolicy('on-failure'), 0, 0), false);
  assert.equal(willRestart(restartPolicy('no'), 1, 0), false);
  assert.equal(willRestart(restartPolicy('on-failure'), null, 0), false);
});

test('decodeEvents: JSON lines split across chunks, blank/malformed lines skipped, errors mapped', async () => {
  const src = new PassThrough();
  const out = decodeEvents(src, { mapError: (e) => new HttpError(502, 'docker-error', e.message) });
  const got = [];
  out.on('data', (e) => got.push(e));
  src.write('{"Action":"die","Actor":{"ID":"a"}}\n{"Act');
  src.write(Buffer.from('ion":"start"}\n\nnot json\n'));
  src.write('{"Action":"oom"}');
  src.end();
  await new Promise((r) => out.on('end', r));
  assert.deepEqual(got.map((e) => e.Action), ['die', 'start', 'oom']);

  const src2 = new PassThrough();
  const out2 = decodeEvents(src2, { mapError: (e) => new HttpError(502, 'docker-error', e.message) });
  const err = new Promise((r) => out2.on('error', r));
  out2.resume();
  src2.destroy(new Error('socket hang up'));
  const e = await err;
  assert.equal(e.code, 'docker-error');
  assert.match(e.message, /socket hang up/);

  // async iteration + destroy propagates to the source
  const src3 = new PassThrough();
  const out3 = decodeEvents(src3);
  src3.write('{"Action":"start"}\n');
  for await (const ev of out3) {
    assert.equal(ev.Action, 'start');
    break;
  }
  assert.equal(src3.destroyed, true);
});

test('subscribes once per run with the run label filter while running', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  await tick(10);
  assert.equal(env.docker.subscriptions.length, 1);
  const { filters } = env.docker.subscriptions[0].opts;
  assert.deepEqual(filters.type, ['container']);
  assert.deepEqual(filters.label, [`io.aircode.sim.run=${runId}`]);
  assert.deepEqual([...filters.event].sort(), [...WATCHED_EVENTS].sort());
  for (const a of ['die', 'start', 'restart', 'health_status', 'oom']) assert.ok(filters.event.includes(a), a);
  await env.controller.stopRun(runId);
});

test('die with exit 1 + on-failure -> restarting within 100 ms, then start -> healthy', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const target = env.docker.byName(`airsim_${runId}_store`);
  const mark = env.published.length;

  // The engine marks the container restarting right away (restart backoff).
  target.state = 'exited';
  target.restarting = true;
  target.exitCode = 1;
  const t0 = Date.now();
  env.docker.emit(event(target, 'die', { exitCode: '1' }));
  const restarting = await waitFor(() => statusEvents(env, 'store', mark).find((e) => e.data.status === 'restarting'), { label: 'restarting' });
  assert.ok(restarting.at - t0 < 100, `restarting published after ${restarting.at - t0} ms`);
  assert.equal(restarting.data.reason, 'crashed');
  assert.equal(restarting.data.exitCode, 1);
  assert.equal(restarting.data.restartCount, 1);
  await waitFor(async () => (await runStatus(env, runId)) === 'degraded', { label: 'run degraded' });
  assert.equal((await env.store.services.get(runId, 'store')).status, 'restarting');

  // The delayed verification sees the engine still restarting: no 'exited' in between.
  await tick(60);
  assert.ok(!statusEvents(env, 'store', mark).some((e) => e.data.status === 'exited'));

  // Engine restarts it.
  target.restarting = false;
  target.state = 'running';
  target.restartCount = 1;
  target.exitCode = 0;
  const t1 = Date.now();
  env.docker.emit(event(target, 'start'));
  const healthy = await waitFor(() => statusEvents(env, 'store', mark).find((e) => e.data.status === 'healthy'), { label: 'healthy' });
  assert.ok(healthy.at - t1 < 100, `healthy published after ${healthy.at - t1} ms`);
  assert.equal(healthy.data.restartCount, 1);
  await waitFor(async () => (await runStatus(env, runId)) === 'running', { label: 'run running' });
  const seq = statusEvents(env, 'store', mark).map((e) => e.data.status);
  assert.deepEqual(seq, ['restarting', 'healthy']);
  await env.controller.stopRun(runId);
});

test('start of a Target with a proxy healthcheck: stays restarting until the health is known', async () => {
  const env = setup();
  let health = 'healthy';
  // Proxy-side health is reported through ingest into the service record.
  env.ingest.ready = async (runId, serviceId) => {
    if (serviceId === 'store') await env.store.services.upsert(runId, 'store', { 'proxy.health.status': health });
    return true;
  };
  const cfg = config((raw) => {
    raw.services[0].healthcheck = { http: { port: 8080, path: '/health' } };
  });
  const { runId } = await startRunning(env, cfg);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const target = env.docker.byName(`airsim_${runId}_store`);
  const mark = env.published.length;
  target.state = 'exited';
  target.restarting = true;
  env.docker.emit(event(target, 'die', { exitCode: '2' }));
  await waitFor(() => statusEvents(env, 'store', mark).some((e) => e.data.status === 'restarting'), { label: 'restarting' });

  health = 'starting';
  await env.store.services.upsert(runId, 'store', { 'proxy.health.status': 'starting' });
  target.restarting = false;
  target.state = 'running';
  target.restartCount = 1;
  env.docker.emit(event(target, 'start'));
  await tick(40);
  assert.equal((await env.store.services.get(runId, 'store')).status, 'restarting');
  assert.equal(await runStatus(env, runId), 'degraded');

  await env.store.services.upsert(runId, 'store', { 'proxy.health.status': 'healthy' });
  await waitFor(() => statusEvents(env, 'store', mark).some((e) => e.data.status === 'healthy'), { label: 'healthy', timeoutMs: 500 });
  await waitFor(async () => (await runStatus(env, runId)) === 'running', { label: 'run running' });
  await env.controller.stopRun(runId);
});

test('health_status events re-check the service immediately', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const target = env.docker.byName(`airsim_${runId}_store`);
  const mark = env.published.length;
  // The container vanished behind our back: a health event triggers an inspect -> exited.
  env.docker.containers.delete(target.id);
  env.docker.emit(event(target, 'health_status: unhealthy'));
  const ev = await waitFor(() => statusEvents(env, 'store', mark).find((e) => e.data.status === 'exited'), { label: 'exited' });
  assert.match(ev.data.reason, /container-missing/);
  await waitFor(async () => (await runStatus(env, runId)) === 'degraded', { label: 'run degraded' });
  await env.controller.stopRun(runId);
});

test('die with exit 0 (on-failure) or policy no -> exited and run degraded', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const store = env.docker.byName(`airsim_${runId}_store`);
  const db = env.docker.byName(`airsim_${runId}_db`);
  const mark = env.published.length;

  store.state = 'exited';
  store.exitCode = 0;
  env.docker.emit(event(store, 'die', { exitCode: '0' }));
  const e1 = await waitFor(() => statusEvents(env, 'store', mark).find((e) => e.data.status === 'exited'), { label: 'store exited' });
  assert.equal(e1.data.exitCode, 0);
  assert.ok(!statusEvents(env, 'store', mark).some((e) => e.data.status === 'restarting'));
  await waitFor(async () => (await runStatus(env, runId)) === 'degraded', { label: 'run degraded' });

  db.state = 'exited';
  db.exitCode = 1;
  env.docker.emit(event(db, 'oom'));
  env.docker.emit(event(db, 'die', { exitCode: '1' }));
  const e2 = await waitFor(() => statusEvents(env, 'db', mark).find((e) => e.data.status === 'exited'), { label: 'db exited' });
  assert.equal(e2.data.exitCode, 1);
  assert.equal(e2.data.oom, true);
  assert.equal((await env.store.services.get(runId, 'db')).status, 'exited');
  const run = await env.store.runs.get(runId);
  assert.equal(run.status, 'degraded');
  assert.match(run.statusHistory.at(-1).reason, /store:exited/);
  await env.controller.stopRun(runId);
});

test('retries exhausted -> exited, not restarting', async () => {
  const env = setup();
  const { runId } = await startRunning(env, config((raw) => { raw.services[0].restart = 'on-failure:1'; }));
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const target = env.docker.byName(`airsim_${runId}_store`);
  const mark = env.published.length;
  target.state = 'exited';
  target.restarting = true;
  env.docker.emit(event(target, 'die', { exitCode: '1' }));
  await waitFor(() => statusEvents(env, 'store', mark).some((e) => e.data.status === 'restarting'), { label: 'restarting' });
  target.restarting = false;
  target.state = 'running';
  target.restartCount = 1;
  env.docker.emit(event(target, 'start'));
  await waitFor(() => statusEvents(env, 'store', mark).some((e) => e.data.status === 'healthy'), { label: 'healthy' });
  target.state = 'exited';
  target.exitCode = 1;
  env.docker.emit(event(target, 'die', { exitCode: '1' }));
  const ex = await waitFor(() => statusEvents(env, 'store', mark).find((e) => e.data.status === 'exited'), { label: 'exited' });
  assert.equal(ex.data.restartCount, 1);
  assert.deepEqual(statusEvents(env, 'store', mark).map((e) => e.data.status), ['restarting', 'healthy', 'exited']);
  await env.controller.stopRun(runId);
});

test('a die announced as restarting that the engine does not restart is corrected to exited', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const target = env.docker.byName(`airsim_${runId}_store`);
  const mark = env.published.length;
  target.state = 'exited'; // e.g. stopped manually: the engine keeps it down
  target.exitCode = 137;
  env.docker.emit(event(target, 'die', { exitCode: '137' }));
  await waitFor(() => statusEvents(env, 'store', mark).some((e) => e.data.status === 'restarting'), { label: 'restarting' });
  const ex = await waitFor(() => statusEvents(env, 'store', mark).find((e) => e.data.status === 'exited'), { label: 'exited' });
  assert.equal(ex.data.exitCode, 137);
  assert.equal(await runStatus(env, runId), 'degraded');
  await env.controller.stopRun(runId);
});

test('events of other runs, unknown containers and stale containers are ignored', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const target = env.docker.byName(`airsim_${runId}_store`);
  const mark = env.published.length;
  const inspectsBefore = env.docker.calls.filter((c) => c[0] === 'inspectContainer').length;

  // Same service id, other run.
  const other = { id: 'other-1', name: 'airsim_r-20260101-zzzz_store', spec: { image: 'x', labels: { 'io.aircode.sim.run': 'r-20260101-zzzz', 'io.aircode.sim.service': 'store', 'io.aircode.sim.role': 'target' } } };
  env.docker.emit(event(other, 'die', { exitCode: '1' }));
  env.docker.emit(event(other, 'start'));
  // A container without labels that is not ours.
  env.docker.emit({ Type: 'container', Action: 'die', Actor: { ID: 'zzz', Attributes: { exitCode: '1' } } });
  // A previous container of our own store service (replaced): stale.
  env.docker.emit(event({ ...target, id: 'old-store' }, 'die', { exitCode: '1' }));
  // Non-container events.
  env.docker.emit({ Type: 'network', Action: 'connect', Actor: { ID: target.id, Attributes: {} } });
  await tick(40);
  assert.equal(statusEvents(env, 'store', mark).length, 0);
  assert.equal(env.published.slice(mark).filter((e) => e.type === 'run.status').length, 0);
  assert.equal(env.docker.calls.filter((c) => c[0] === 'inspectContainer').length, inspectsBefore);
  assert.equal(await runStatus(env, runId), 'running');
  await env.controller.stopRun(runId);
});

test('busy services (manual restart) are skipped', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const target = env.docker.byName(`airsim_${runId}_store`);
  let release;
  const gate = new Promise((r) => { release = r; });
  const origRemove = env.docker.remove;
  env.docker.remove = async (id, o) => {
    await gate;
    return origRemove(id, o);
  };
  const restart = env.controller.restartService(runId, 'store');
  await waitFor(() => env.docker.calls.some((c) => c[0] === 'stop' && c[1] === target.name), { label: 'stop' });
  const mark = env.published.length;
  env.docker.emit(event(target, 'die', { exitCode: '143' }));
  await tick(30);
  assert.ok(!statusEvents(env, 'store', mark).some((e) => e.data.reason === 'crashed'));
  release();
  await restart;
  env.docker.remove = origRemove;
  await env.controller.stopRun(runId);
});

test('proxy die/start of a virtual service', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const proxy = env.docker.byName(`airsim_${runId}_ledger_proxy`);
  const mark = env.published.length;
  env.docker.emit(event(proxy, 'die', { exitCode: '1' }));
  const r = await waitFor(() => statusEvents(env, 'ledger', mark).find((e) => e.data.status === 'restarting'), { label: 'restarting' });
  assert.equal(r.data.reason, 'proxy-crashed');
  await waitFor(async () => (await runStatus(env, runId)) === 'degraded', { label: 'run degraded' });
  env.docker.emit(event(proxy, 'start'));
  await waitFor(() => statusEvents(env, 'ledger', mark).some((e) => e.data.status === 'healthy'), { label: 'healthy' });
  await waitFor(async () => (await runStatus(env, runId)) === 'running', { label: 'run running' });
  await env.controller.stopRun(runId);
});

test('stream error -> resubscribe with backoff and catch up with an audit', async () => {
  const env = setup();
  env.docker.failEvents = 0;
  const { runId } = await startRunning(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const first = env.docker.subscriptions[0].stream;
  // The next two subscribe attempts fail, then it works again.
  env.docker.failEvents = 2;
  first.destroy(new Error('engine went away'));
  await waitFor(() => env.docker.live().length === 1 && env.docker.subscriptions.length === 2, { label: 'resubscribed', timeoutMs: 1000 });
  assert.equal(env.docker.calls.filter((c) => c[0] === 'events').length, 4);

  // The reconnect triggers an audit tick (the Target died while the stream was down).
  const target = env.docker.byName(`airsim_${runId}_store`);
  const mark = env.published.length;
  target.state = 'exited';
  target.exitCode = 3;
  env.docker.subscriptions[1].stream.end(); // a clean end is also a failure of the stream
  await waitFor(() => env.docker.subscriptions.length === 3 && env.docker.live().length === 1, { label: 'resubscribed again' });
  await waitFor(() => statusEvents(env, 'store', mark).some((e) => e.data.status === 'exited'), { label: 'exited via audit' });

  // Events still flow on the new stream.
  const db = env.docker.byName(`airsim_${runId}_db`);
  db.state = 'exited';
  env.docker.emit(event(db, 'die', { exitCode: '1' }));
  await waitFor(() => statusEvents(env, 'db', mark).some((e) => e.data.status === 'exited'), { label: 'db exited' });
  await env.controller.stopRun(runId);
});

test('unsubscribe on stop and delete, and on controller close', async () => {
  const env = setup();
  const { runId } = await startRunning(env);
  await waitFor(() => env.docker.live().length === 1, { label: 'subscription' });
  const sub = env.docker.subscriptions[0].stream;
  await env.controller.stopRun(runId);
  assert.equal(sub.destroyed, true);
  await tick(40);
  assert.equal(env.docker.live().length, 0);
  assert.equal(env.docker.subscriptions.length, 1, 'no resubscribe after stop');
  // Events after the stop change nothing.
  const mark = env.published.length;
  env.docker.emit({ Type: 'container', Action: 'die', Actor: { ID: 'c1', Attributes: { 'io.aircode.sim.run': runId, exitCode: '1' } } });
  await tick(20);
  assert.equal(env.published.length, mark);
  await env.controller.deleteRun(runId);

  // Controller close stops every subscription (a pending retry included) and never resubscribes.
  const env2 = setup();
  const a = await startRunning(env2);
  const b = await startRunning(env2);
  await waitFor(() => env2.docker.live().length === 2, { label: 'two subscriptions' });
  env2.docker.failEvents = 100;
  env2.docker.subscriptions[0].stream.destroy(new Error('boom')); // a retry is pending now
  env2.controller.close();
  await tick(80);
  assert.equal(env2.docker.live().length, 0);
  const before = env2.docker.calls.filter((c) => c[0] === 'events').length;
  await tick(80);
  assert.equal(env2.docker.calls.filter((c) => c[0] === 'events').length, before);
  assert.equal((await env2.store.runs.get(a.runId)).status, 'running');
  assert.equal((await env2.store.runs.get(b.runId)).status, 'running');
});

test('a docker adapter without events() keeps working (audit loop only)', async () => {
  const env = setup();
  delete env.docker.events;
  const { runId } = await startRunning(env);
  await tick(10);
  await env.controller.stopRun(runId);
});
