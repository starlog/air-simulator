#!/usr/bin/env node
// Records the real API responses rendered by the M4 run dashboard / service page additions (docs/m4-contracts.md
// §G): replica count and per-replica state, the "external egress" badge (run.externalEgress) and the TLS badge on
// TLS serves.
//
// Usage (needs the test MongoDB only - no Docker, no external network):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-run-m4.mjs
//
// Real server modules in-process on a throwaway test database: store, run controller, container log collector,
// hub, Run CA (server/tls) and the real admin app. Only Docker and the proxy control channel are faked; the fake
// Docker follows the shapes of the real adapter (HttpError 502 'docker-error' with details.engineStatus).
// The run: web (egress.allow) -> store (replicas 3, TLS serve, run.tls.enabled) + ledger (virtual). The run is
// owned by the recorded user of fixtures/me.json, which is also the request identity.
// Keys whose path depends on the clock (metrics from=) are stored with the query 'step/groupBy' only.
// Output: fixtures/run-m4.json
//   { _recorded: { at, runId, ... }, responses: { "<METHOD path>": { status, body } }, degraded: { ... same keys ... } }
// `degraded` holds the same requests after the replica 'store-r2' exited (service status 'degraded').
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { parseConfig } from '@airsim/shared/config-schema';
import { createStore } from '../../server/store/index.js';
import { createCatalog } from '../../server/catalog/index.js';
import { createHub } from '../../server/stream/hub.js';
import { createRunController } from '../../server/runs/controller.js';
import { createLayoutService } from '../../server/layout/index.js';
import { createLogs } from '../../server/logs/index.js';
import { createAuth } from '../../server/auth/index.js';
import { createAdminApp } from '../../server/app.js';
import { HttpError } from '../../server/errors.js';
import { seedDesignerDb } from '../helpers/designer-fixtures.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/run-m4.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const designerDbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-run-m4]', ...a);
const clone = (v) => (v === undefined ? v : structuredClone(v));
const ME = JSON.parse(readFileSync(resolve(here, 'fixtures/me.json'), 'utf8')).body.user;
const STORE = 'Online Store API';

function imageInspect(id, labels = {}) {
  return { Id: id, Os: 'linux', Architecture: 'arm64', RepoTags: [], Config: { Labels: labels, Env: [] } };
}
const IMAGES = {
  'aircode/air-proxy:0.1.0': imageInspect('sha256:proxy'),
  'acme/store:1': imageInspect(`sha256:${randomBytes(32).toString('hex')}`, {
    'io.aircode.sim.server.name': 'store-api',
    'io.aircode.sim.server.version': '3.6.0',
    'io.aircode.sim.protocols': JSON.stringify([{ name: STORE, version: '1.1.0' }]),
  }),
  'acme/web:1': imageInspect(`sha256:${randomBytes(32).toString('hex')}`, { 'io.aircode.sim.server.name': 'web', 'io.aircode.sim.server.version': '1.0.0' }),
};

/** Fake docker following the real adapter shapes (copied from test/replicas.test.js, trimmed). */
function fakeDocker() {
  const containers = new Map();
  const networks = new Map();
  const volumes = new Map();
  let seq = 0;
  const matches = (l, filter) => {
    const [k, v] = filter.split('=');
    return l && k in l && (v === undefined || l[k] === v);
  };
  const d = {
    containers,
    outputs: new Map(),
    async imageInspect(ref) {
      return IMAGES[ref] ? clone(IMAGES[ref]) : null;
    },
    async pull(ref) {
      throw new HttpError(502, 'docker-error', `manifest for ${ref} not found`, { engineStatus: 404 });
    },
    async createNetwork(spec) {
      networks.set(spec.name, { ...spec, id: `net-${spec.name}` });
      return `net-${spec.name}`;
    },
    async removeNetwork(name) { networks.delete(name); },
    async removeVolume(name) { return volumes.delete(name); },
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
    async start(id) { containers.get(id).state = 'running'; },
    async stop(id) {
      const c = containers.get(id);
      if (c) c.state = 'exited';
    },
    async remove(id) { containers.delete(id); },
    async inspectContainer(id) {
      const c = containers.get(id);
      if (!c) throw new HttpError(502, 'docker-error', `no such container: ${id}`, { engineStatus: 404 });
      return {
        Id: c.id, Name: `/${c.name}`, RestartCount: 0,
        State: { Status: c.state, Running: c.state === 'running', Restarting: false, ExitCode: c.state === 'exited' ? 137 : 0 },
        HostConfig: { NetworkMode: c.spec.network?.name, PortBindings: {} },
        NetworkSettings: { Networks: clone(c.networks), Ports: {} },
      };
    },
    async logs(id) {
      return d.outputs.get(id) ?? '';
    },
  };
  return d;
}

function fakeIngest(store) {
  return {
    async issueToken(runId, serviceId) {
      await store.services.setTokenHash(runId, serviceId, `hash-${serviceId}`);
      return `tok-${serviceId}`;
    },
    async waitForProxyReady() { return true; },
    control: {
      connected: () => true,
      async send(_runId, _serviceId, command) { return { ok: true, revision: command.revision }; },
    },
    async revokeRun() {},
  };
}

function runConfig() {
  const r = parseConfig({
    apiVersion: 'airsim/v1',
    name: 'replicas-egress-tls',
    protocols: [{ ref: STORE, version: '2.0.0' }],
    run: { tls: { enabled: true } },
    services: [
      {
        id: 'web',
        image: 'acme/web:1',
        serves: [{ protocol: 'http', port: 3000 }],
        egress: { allow: ['api.stripe.com', '*.github.com:443', 'hooks.slack.com'] },
        dependsOn: [{ service: 'store', condition: 'started' }],
        consumes: ['store'],
      },
      { id: 'store', image: 'acme/store:1', replicas: 3, serves: [{ protocol: STORE, port: 8443, tls: 'terminate' }] },
      { id: 'ledger', virtual: true, serves: [{ protocol: 'Wallet Ledger RPC', port: 9000 }] },
    ],
  });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.config;
}

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  let server;
  let controller;
  try {
    const db = client.db(dbName);
    const designerDb = client.db(designerDbName);
    await seedDesignerDb(designerDb);
    const store = createStore(db);
    await store.ensureIndexes();
    const hub = createHub();
    const docker = fakeDocker();
    const ctx = {
      config: {
        proxyImage: 'aircode/air-proxy:0.1.0',
        exposeHost: '127.0.0.1',
        exposePortRange: [20000, 20010],
        ingestUrlForProxies: 'http://host.docker.internal:4310',
        subnetPool: '10.234.0.0/16',
        maxRuns: 10,
        allowedRegistries: [],
        registryAuth: {},
        dnsStub: false,
        serverPlatform: 'linux/arm64',
        retentionDays: 1,
      },
      db,
      store,
      docker,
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
    ctx.logs = createLogs({ db, docker, config: { retentionDays: 1 }, log: { warn() {} } });
    const layout = createLayoutService(ctx);
    layout.attach();
    ctx.layout = layout;
    ctx.auth = createAuth(ctx);
    ctx.auth.middleware = (req, _res, next) => {
      req.user = { ...ME };
      next();
    };
    ctx.auth.canControlRun = (user, run) => user?.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user?.id);
    const app = createAdminApp(ctx);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, into) => {
      const res = await fetch(`${base}${path}`, { method });
      const text = await res.text();
      const json = text ? JSON.parse(text) : null;
      if (res.status !== 200) throw new Error(`${method} ${path}: HTTP ${res.status} ${text}`);
      into[`${method} ${path}`] = { status: res.status, body: json };
      log(res.status, method, path);
      return json;
    };

    const { runId } = await controller.createRun(runConfig(), {
      name: 'replicas-egress-tls',
      owner: { kind: 'user', id: ME.id, email: ME.email },
    });
    const settled = await controller.settled(runId);
    if (settled.status !== 'running') throw new Error(`run ${runId} is ${settled.status}: ${JSON.stringify(settled.error)}`);
    const R = `/api/sim/runs/${runId}`;
    await layout.idle?.();

    // Container output of the three store replicas and the web Target.
    const targets = (svc) => [...docker.containers.values()].filter((c) => c.spec.labels['io.aircode.sim.role'] === 'target' && c.spec.labels['io.aircode.sim.service'] === svc);
    const storeTargets = targets('store');
    if (storeTargets.length !== 3) throw new Error(`expected 3 store targets, got ${storeTargets.length}`);
    storeTargets.forEach((c, i) => docker.outputs.set(c.id, `store replica ${i} listening on :8443 (tls)\nGET /health 200 1ms\n`));
    for (const c of targets('web')) docker.outputs.set(c.id, 'web listening on :3000\n');
    await ctx.logs.pollOnce();

    const record = async (into) => {
      await call('GET', R, into);
      await call('GET', `${R}/layout`, into);
      await call('GET', `${R}/metrics?step=5s&groupBy=serviceId,operationKey,decision,statusClass,direction`, into);
      await call('GET', `${R}/metrics?step=5s&groupBy=serviceId,peer,direction`, into);
      await call('GET', `${R}/coverage`, into);
      await call('GET', `${R}/services/store/logs?tail=200&container=target`, into);
      await call('GET', `${R}/services/web/logs?tail=200&container=target`, into);
    };
    const responses = {};
    await record(responses);

    // Replica 2 exits: the controller marks the service degraded.
    const victim = docker.containers.get(storeTargets[2].id);
    victim.state = 'exited';
    await controller.audit(runId);
    await layout.idle?.();
    const degraded = {};
    const after = await store.services.get(runId, 'store');
    if (after?.status !== 'degraded') throw new Error(`store did not become degraded (status ${after?.status})`);
    await record(degraded);

    const doc = {
      _recorded: {
        at: new Date().toISOString(),
        by: 'packages/protocol-server/test/client/record-run-m4.mjs',
        runId,
        replicatedService: 'store',
        egressService: 'web',
      },
      responses,
      degraded,
    };
    writeFileSync(OUT, `${JSON.stringify(doc, null, 1)}\n`);
    log('wrote', OUT);
  } finally {
    try { await controller?.close?.(); } catch { /* ignore */ }
    if (server) { server.close(); server.closeAllConnections?.(); }
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.db(designerDbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error('[record-run-m4] failed:', err?.stack || err); process.exit(1); });
