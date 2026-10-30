#!/usr/bin/env node
// Records the real API responses and SSE frames rendered by the M3 run dashboard tests (dashboard-m3.test.js):
// live Target swap (§S6), Designer target-update + approve via plan recompile (§S7) and layout overrides (§S13).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-dashboard-m3.mjs
//
// Real server modules in-process on a throwaway test database: store, catalog (seeded Designer DB), run
// controller, swap service, Designer watcher, layout service, hub and the real admin app (createAdminApp).
// Only Docker and the proxy control channel are faked (copied from test/swap.test.js). The run is owned by the
// recorded user of fixtures/me.json, which is also the request identity, so owner-only routes answer as they
// would for that user. Output: fixtures/dashboard-m3.json
//   { "_recorded": { at, runId, ... }, "responses": { "<METHOD path>": { status, body } }, "frames": [{ type, data }] }
// Keys whose path depends on the clock (metrics from=) are stored with the query 'groupBy=...' only.
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { parseConfig } from '@airsim/shared/config-schema';
import { createStore } from '../../server/store/index.js';
import { createCatalog } from '../../server/catalog/index.js';
import { createHub } from '../../server/stream/hub.js';
import { createRunController } from '../../server/runs/controller.js';
import { createSwap } from '../../server/runs/swap.js';
import { createDesignerWatch } from '../../server/catalog/watcher.js';
import { createLayoutService } from '../../server/layout/index.js';
import { createAuth } from '../../server/auth/index.js';
import { createAdminApp } from '../../server/app.js';
import { HttpError } from '../../server/errors.js';
import { seedDesignerDb } from '../helpers/designer-fixtures.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/dashboard-m3.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const designerDbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-dashboard-m3]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clone = (v) => (v === undefined ? v : structuredClone(v));

const ME = JSON.parse(readFileSync(resolve(here, 'fixtures/me.json'), 'utf8')).body.user;
const STORE = 'Online Store API';

// ── Fakes (Docker + proxy control), copied from test/swap.test.js ─────────────

function imageInspect(id, labels = {}) {
  return { Id: id, Os: 'linux', Architecture: 'arm64', RepoTags: [], Config: { Labels: labels, Env: [] } };
}
const labels = (version, protocolVersion) => ({
  'io.aircode.sim.server.name': 'store-api',
  'io.aircode.sim.server.version': version,
  'io.aircode.sim.protocols': JSON.stringify([{ name: STORE, version: protocolVersion }]),
});
const IMAGES = {
  'aircode/air-proxy:0.1.0': imageInspect('sha256:proxy'),
  'aircode/store-api:3.4.1': imageInspect(`sha256:${randomBytes(32).toString('hex')}`, labels('3.4.1', '1.1.0')),
  'aircode/store-api:3.6.0': imageInspect(`sha256:${randomBytes(32).toString('hex')}`, labels('3.6.0', '2.0.0')),
  'aircode/store-api:3.7.0-bad': imageInspect(`sha256:${randomBytes(32).toString('hex')}`, labels('3.7.0', '2.0.0')),
  'aircode/store-api:nometa': imageInspect(`sha256:${randomBytes(32).toString('hex')}`),
  'aircode/web-client:1.0.0': imageInspect(`sha256:${randomBytes(32).toString('hex')}`, { 'io.aircode.sim.server.name': 'web', 'io.aircode.sim.server.version': '1.0.0' }),
  'postgres:16': imageInspect(`sha256:${randomBytes(32).toString('hex')}`),
};
const CRASH = new Set([IMAGES['aircode/store-api:3.7.0-bad'].Id]);

function fakeDocker() {
  const containers = new Map();
  const networks = new Map();
  const volumes = new Map();
  let seq = 0;
  const matches = (l, filter) => {
    const [k, v] = filter.split('=');
    return l && k in l && (v === undefined || l[k] === v);
  };
  return {
    async imageInspect(ref) {
      return IMAGES[ref] ? clone(IMAGES[ref]) : null;
    },
    async pull(ref) {
      throw new HttpError(502, 'docker-error', `manifest for ${ref} not found`);
    },
    async createNetwork(spec) {
      networks.set(spec.name, { ...spec, id: `net-${spec.name}` });
      return `net-${spec.name}`;
    },
    async removeNetwork(name) {
      networks.delete(name);
    },
    async removeVolume(name) {
      return volumes.delete(name);
    },
    async listByLabel(label) {
      return {
        containers: [...containers.values()].filter((c) => matches(c.spec.labels, label)).map((c) => ({
          Id: c.id, Names: [`/${c.name}`], Labels: c.spec.labels, State: c.state,
          Ports: (c.spec.publish || []).map((p) => ({ PrivatePort: p.containerPort, PublicPort: p.hostPort, Type: 'tcp' })),
        })),
        networks: [...networks.values()].filter((n) => matches(n.labels, label))
          .map((n) => ({ Id: n.id, Name: n.name, Labels: n.labels, IPAM: { Config: [{ Subnet: n.subnet }] } })),
        volumes: [...volumes.values()].filter((v) => matches(v.Labels, label)).map(clone),
      };
    },
    async createContainer(spec) {
      const id = `c${++seq}`;
      for (const m of spec.mounts || []) {
        if ((m.type || 'volume') === 'volume' && !volumes.has(m.source)) volumes.set(m.source, { Name: m.source, Labels: { ...(m.labels || {}) } });
      }
      const nets = {};
      if (spec.network?.name) nets[spec.network.name] = { IPAddress: spec.network.ip, Aliases: spec.network.aliases || [] };
      containers.set(id, { id, name: spec.name, spec: clone(spec), state: 'created', networks: nets });
      return id;
    },
    async connectNetwork(id, name, { ip, aliases } = {}) {
      containers.get(id).networks[name] = { IPAddress: ip, Aliases: aliases || [] };
    },
    async putFiles() {},
    async start(id) {
      const c = containers.get(id);
      c.state = CRASH.has(c.spec.image) ? 'exited' : 'running';
    },
    async stop(id) {
      const c = containers.get(id);
      if (c) c.state = 'exited';
    },
    async remove(id) {
      containers.delete(id);
    },
    async inspectContainer(id) {
      const c = containers.get(id);
      if (!c) throw new HttpError(502, 'docker-error', `no such container: ${id}`);
      return {
        Id: c.id, Name: `/${c.name}`, RestartCount: 0,
        State: { Status: c.state, Running: c.state === 'running', Restarting: false, ExitCode: c.state === 'exited' ? 137 : 0 },
        HostConfig: { NetworkMode: c.spec.network?.name, PortBindings: {} },
        NetworkSettings: { Networks: clone(c.networks), Ports: {} },
      };
    },
    async logs() {
      return '';
    },
  };
}

function fakeIngest(store) {
  return {
    async issueToken(runId, serviceId) {
      await store.services.setTokenHash(runId, serviceId, `hash-${serviceId}`);
      return `tok-${serviceId}`;
    },
    async waitForProxyReady() {
      return true;
    },
    control: {
      connected: () => true,
      async send(_runId, _serviceId, command) {
        return { ok: true, revision: command.revision };
      },
    },
    async revokeRun() {},
  };
}

// ── Recording ────────────────────────────────────────────────────────────────

function runConfig() {
  const r = parseConfig({
    apiVersion: 'airsim/v1',
    name: 'store-swap',
    protocols: [{ ref: STORE, version: '2.0.0' }],
    services: [
      { id: 'store-db', image: 'postgres:16', serves: [{ protocol: 'tcp', port: 5432 }] },
      { id: 'store-api', image: 'aircode/store-api:3.4.1', serves: [{ protocol: STORE, port: 8080 }], dependsOn: [{ service: 'store-db', condition: 'started' }] },
      { id: 'ledger', virtual: true, serves: [{ protocol: 'Wallet Ledger RPC', port: 7000 }] },
      { id: 'store-web', image: 'aircode/web-client:1.0.0', serves: [{ protocol: 'http', port: 3000 }], consumes: ['store-api'] },
    ],
  });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.config;
}

/** Inserts a released version of a protocol copied from 2.0.0 (the Designer releasing a new version). */
async function addVersion(designerDb, name, version, mutate) {
  const p = await designerDb.collection('protocols').findOne({ name });
  const src = await designerDb.collection('versions').findOne({ protocolId: p._id, version: '2.0.0' });
  const spec = structuredClone(src.spec);
  mutate?.(spec);
  await designerDb.collection('versions').insertOne({
    _id: randomUUID(), protocolId: p._id, version, name, type: p.type, description: src.description, spec, notes: '', createdAt: new Date(),
  });
  return p._id;
}

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  let server;
  let controller;
  let watch;
  let layout;
  let hub;
  try {
    const db = client.db(dbName);
    const designerDb = client.db(designerDbName);
    await seedDesignerDb(designerDb);
    const store = createStore(db);
    await store.ensureIndexes();
    hub = createHub();
    const frames = [];
    const realPublish = hub.publish;
    hub.publish = (runId, type, data) => {
      frames.push({ runId, type, data: clone(data) });
      return realPublish(runId, type, data);
    };
    const ctx = {
      config: {
        proxyImage: 'aircode/air-proxy:0.1.0',
        exposeHost: '127.0.0.1',
        exposePortRange: [20000, 20010],
        ingestUrlForProxies: 'http://host.docker.internal:4310',
        subnetPool: '10.233.0.0/16',
        maxRuns: 10,
        allowedRegistries: [],
        registryAuth: {},
        dnsStub: false,
        serverPlatform: 'linux/arm64',
        designerPollMs: 3600000,
      },
      db,
      store,
      docker: fakeDocker(),
      hub,
      catalog: createCatalog(designerDb),
      images: { async markUsed() {} },
      log: { info() {}, warn() {}, error() {}, debug() {} },
      controllerOptions: { healthPollMs: 5, auditIntervalMs: 3600000, flushTimeoutMs: 100, proxyReadyTimeoutMs: 1000 },
      clientDist: '/nonexistent',
    };
    ctx.ingest = fakeIngest(store);
    controller = createRunController(ctx);
    ctx.controller = controller;
    ctx.swap = createSwap(ctx);
    watch = createDesignerWatch(ctx);
    ctx.designerWatch = watch;
    layout = createLayoutService(ctx);
    layout.attach();
    ctx.layout = layout;
    ctx.auth = createAuth(ctx);
    // The request identity is the recorded user (fixtures/me.json), the owner of the run.
    ctx.auth.middleware = (req, _res, next) => {
      req.user = { ...ME };
      next();
    };
    ctx.auth.canControlRun = (user, run) => user?.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user?.id);

    const app = createAdminApp(ctx);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const responses = {};
    const call = async (method, path, body, { key, expect } = {}) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      const json = text ? JSON.parse(text) : null;
      if (expect !== undefined && res.status !== expect) throw new Error(`${method} ${path}: HTTP ${res.status} ${text}`);
      responses[key || `${method} ${path}`] = { status: res.status, body: json };
      log(res.status, method, key || path);
      return json;
    };

    const { runId } = await controller.createRun(runConfig(), {
      name: 'store-swap',
      owner: { kind: 'user', id: ME.id, email: ME.email },
    });
    const settled = await controller.settled(runId);
    if (settled.status !== 'running') throw new Error(`run ${runId} is ${settled.status}: ${JSON.stringify(settled.error)}`);
    const R = `/api/sim/runs/${runId}`;
    await layout.idle?.();

    // Before any change.
    await call('GET', R, undefined, { key: 'GET run (initial)', expect: 200 });
    await call('GET', `${R}/layout`, undefined, { key: 'GET layout (initial)', expect: 200 });
    await call('GET', `${R}/metrics?step=5s&groupBy=serviceId,operationKey,decision,statusClass,direction`, undefined, { key: 'GET metrics ops', expect: 200 });
    await call('GET', `${R}/metrics?step=5s&groupBy=serviceId,peer,direction`, undefined, { key: 'GET metrics peers', expect: 200 });
    await call('GET', `${R}/coverage`, undefined, { key: 'GET coverage', expect: 200 });

    // Swap: refused validation (no metadata) changes nothing.
    await call('POST', `${R}/services/store-api/swap`, { image: 'aircode/store-api:nometa' }, { key: 'POST swap (metadata-missing)' });

    const waitSwap = async (swapId) => {
      for (let i = 0; i < 400; i += 1) {
        const run = await store.runs.get(runId);
        const s = (run.swaps || []).find((x) => x.swapId === swapId);
        if (s && s.status !== 'running') return s;
        await sleep(10);
      }
      throw new Error(`swap ${swapId} did not finish`);
    };
    // Swap image: done.
    const ok = await call('POST', `${R}/services/store-api/swap`, { image: 'aircode/store-api:3.6.0' }, { key: 'POST swap (image)', expect: 202 });
    // While it runs (the run doc carries status 'running').
    await call('GET', R, undefined, { key: 'GET run (swap running)', expect: 200 });
    await waitSwap(ok.swapId);
    // Swap image that crashes: rolled back.
    const bad = await call('POST', `${R}/services/store-api/swap`, { image: 'aircode/store-api:3.7.0-bad' }, { key: 'POST swap (crashing image)', expect: 202 });
    await waitSwap(bad.swapId);
    // Real -> virtual of the web client... keep store-web; ledger virtual -> refused (already virtual).
    await call('POST', `${R}/services/ledger/swap`, { virtual: true }, { key: 'POST swap (already virtual)' });
    await call('POST', `${R}/services/store-db/swap`, { virtual: true }, { key: 'POST swap (virtual)' });
    const virt = responses['POST swap (virtual)'];
    if (virt.status === 202) await waitSwap(virt.body.swapId);
    await controller.settled(runId);

    // Designer releases Online Store API 2.1.0: the watcher publishes alert target-update and stores it.
    await addVersion(designerDb, STORE, '2.1.0', (spec) => {
      const ep = structuredClone(spec.endpoints.find((e) => e.method === 'GET'));
      spec.endpoints.push({ ...ep, id: randomUUID(), path: '/gift-cards', operationId: 'listGiftCards', summary: 'List gift cards' });
    });
    const { alerts } = await watch.checkOnce();
    log('alerts', JSON.stringify(alerts));
    await layout.idle?.();
    await call('GET', R, undefined, { key: 'GET run (target update)', expect: 200 });
    await call('GET', `${R}/layout`, undefined, { key: 'GET layout (target update)', expect: 200 });

    // Approve = recompile with the available version.
    const svc = await store.services.get(runId, 'store-api');
    const upd = svc.targetUpdate;
    if (!upd) throw new Error('no targetUpdate stored');
    await call('POST', `${R}/services/store-api/plan/recompile`, { targetVersions: { [upd.protocolId]: upd.available } }, { key: 'POST recompile (approve)', expect: 200 });
    await call('POST', `${R}/services/store-api/plan/recompile`, { targetVersions: { [upd.protocolId]: '9.9.9' } }, { key: 'POST recompile (version-not-found)' });
    await layout.idle?.();
    await call('GET', R, undefined, { key: 'GET run (approved)', expect: 200 });

    // Layout overrides: store-api large and first, store-db hidden, reused for the config name.
    const overrides = { cards: { 'store-api': { size: 'l', order: 1 }, 'store-web': { order: 2 }, 'store-db': { hidden: true } }, reuseForName: true };
    await call('PUT', `${R}/layout/overrides`, overrides, { key: 'PUT layout overrides', expect: 200 });
    await call('PUT', `${R}/layout/overrides`, { cards: { 'store-api': { size: 'xl' } } }, { key: 'PUT layout overrides (invalid)' });
    await layout.idle?.();
    await call('GET', R, undefined, { key: 'GET run (overrides)', expect: 200 });
    await call('GET', `${R}/layout`, undefined, { key: 'GET layout (overrides)', expect: 200 });

    const keep = new Set(['swap', 'alert', 'layout.updated', 'plan.updated', 'service.status']);
    const out = {
      _recorded: {
        at: new Date().toISOString(),
        runId,
        user: ME.id,
        note: 'record-dashboard-m3.mjs: real store/catalog/controller/swap/watcher/layout/admin app, fake Docker + proxy control',
      },
      responses,
      frames: frames.filter((f) => f.runId === runId && keep.has(f.type)).map(({ type, data }) => ({ type, data })),
    };
    writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
    log('wrote', OUT, `${Object.keys(responses).length} responses, ${out.frames.length} frames`);
    await controller.stopRun(runId).catch(() => {});
  } finally {
    await watch?.stop?.().catch(() => {});
    layout?.detach?.();
    controller?.close?.();
    hub?.close?.();
    if (server) { server.close(); server.closeAllConnections?.(); }
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.db(designerDbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
