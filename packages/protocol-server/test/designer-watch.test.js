// Designer new-version detection, latest-pre / current resolution and plan recompile (M3 §S7, AC-P1-5).
// Real catalog over a seeded Designer DB, real store, prepareRun, watcher, recompileService and the admin app
// route on the test MongoDB; only Docker (image inspect) and the proxy control channel are faked.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoClient } from 'mongodb';
import { parseConfig } from '@airsim/shared/config-schema';
import { createStore } from '../server/store/index.js';
import { createCatalog } from '../server/catalog/index.js';
import { createDesignerWatch } from '../server/catalog/watcher.js';
import { createIngest } from '../server/ingest/index.js';
import { prepareRun } from '../server/runs/prepare.js';
import { recompileService } from '../server/runs/recompile.js';
import { createAdminApp } from '../server/app.js';
import { seedDesignerDb, randomDbName } from './helpers/designer-fixtures.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = randomDbName();
const designerName = randomDbName('airsim_test_designer');
const POLL_MS = 60;

let client;
let designerDb;
let store;
let catalog;
let ctx;
let server;
let base;
let watch;
const published = [];
const sent = [];

const STORE = 'Online Store API';
const WALLET = 'Wallet Ledger RPC';
const IMAGES = {
  'acme/store:1': {
    'io.aircode.sim.server.name': 'store-api',
    'io.aircode.sim.server.version': '3.4.1',
    'io.aircode.sim.protocols': JSON.stringify([{ name: STORE, version: '1.1.0', port: 8080 }]),
    'io.aircode.sim.meta.endpoint': ':8080/.well-known/air-meta',
  },
  'acme/wallet:1': {
    'io.aircode.sim.server.name': 'wallet',
    'io.aircode.sim.server.version': '1.0.0',
    'io.aircode.sim.protocols': JSON.stringify([{ name: WALLET, version: '1.0.0', port: 9090 }]),
  },
};
const fakeDocker = {
  async imageInspect(ref) {
    const labels = IMAGES[ref];
    if (!labels) return null;
    return { Id: `sha256:${ref}`, Os: 'linux', Architecture: 'arm64', RepoTags: [ref], Config: { Labels: labels, Env: [] } };
  },
};

function storeConfig(version = 'latest') {
  const r = parseConfig({
    apiVersion: 'airsim/v1',
    name: 'designer-watch',
    protocols: [{ ref: STORE, version }],
    services: [{ id: 'store', image: 'acme/store:1', serves: [{ protocol: STORE, port: 8080 }] }],
  });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return r.config;
}

function walletConfig(entry) {
  const r = parseConfig({
    apiVersion: 'airsim/v1',
    name: 'designer-watch-wallet',
    protocols: [{ ref: WALLET, ...entry }],
    services: [{ id: 'wallet', image: 'acme/wallet:1', serves: [{ protocol: WALLET, port: 9090 }] }],
  });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return r.config;
}

const prepare = (config, runId) => prepareRun({ ...ctx, config: { ...ctx.config, dnsStub: true }, docker: fakeDocker }, config, { runId });

/** Prepares and persists a run the way the Run Controller does (service document + plan revision 1). */
async function seedRun(runId, config, status = 'running') {
  const prep = await prepare(config, runId);
  await store.runs.create({ _id: runId, status, config, protocols: prep.protocols });
  for (const p of prep.services) {
    await store.services.upsert(runId, p.serviceId, {
      virtual: p.virtual,
      role: 'service',
      image: p.image,
      metadata: p.metadata,
      serves: p.serves,
      planRevision: 1,
      status: 'healthy',
    });
    await store.plans.save(p.plan);
  }
  return prep;
}

async function protocolDoc(name) {
  return designerDb.collection('protocols').findOne({ name });
}

/** Inserts a released (or pre-release) version copied from 2.0.0, optionally mutated. */
async function addVersion(name, version, mutate) {
  const p = await protocolDoc(name);
  const src = await designerDb.collection('versions').findOne({ protocolId: p._id, version: '2.0.0' });
  const spec = structuredClone(src.spec);
  mutate?.(spec);
  await designerDb.collection('versions').insertOne({
    _id: crypto.randomUUID(), protocolId: p._id, version, name, type: p.type, description: src.description, spec, notes: '', createdAt: new Date(),
  });
  return p._id;
}

/** Saves the Designer working copy (protocols document) the way the Designer does: new spec, revision + 1. */
async function saveWorkingCopy(name, version, mutate) {
  const p = await protocolDoc(name);
  const spec = structuredClone(p.spec);
  mutate(spec);
  await designerDb.collection('protocols').updateOne({ _id: p._id }, { $set: { version, spec, updatedAt: new Date() }, $inc: { revision: 1 } });
  return (await protocolDoc(name)).revision;
}

const alertsFor = (runId) => published.filter((e) => e.runId === runId && e.type === 'alert' && e.data.kind === 'target-update');

async function waitFor(fn, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  designerDb = client.db(designerName);
  await seedDesignerDb(designerDb);
  catalog = createCatalog(designerDb);
  store = createStore(client.db(dbName));
  await store.ensureIndexes();
  ctx = {
    config: { ingestHost: '127.0.0.1', subnetPool: '10.232.0.0/16', designerPollMs: POLL_MS },
    store,
    catalog,
    hub: { publish: (runId, type, data) => published.push({ runId, type, data }) },
    log: {},
    clientDist: '/nonexistent',
  };
  ctx.ingest = createIngest(ctx);
  // Record control commands instead of writing to a (non-existent) proxy control stream.
  ctx.ingest.control.send = async (runId, serviceId, command) => {
    sent.push({ runId, serviceId, command });
    return { revision: command.revision };
  };
  watch = createDesignerWatch(ctx);
  ctx.designerWatch = watch;
  const app = createAdminApp(ctx);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await watch?.stop();
  if (server) await new Promise((r) => server.close(r));
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.db(designerName).dropDatabase().catch(() => {});
    await client.close();
  }
});

test('catalog: latest skips pre-releases, latest-pre includes them, current = working copy (draft)', async () => {
  const walletId = await addVersion(WALLET, '2.1.0-rc.1');
  assert.equal((await catalog.getVersion(WALLET, 'latest')).version, '2.0.0');
  const pre = await catalog.getVersion(WALLET, 'latest-pre');
  assert.equal(pre.version, '2.1.0-rc.1');
  assert.ok(pre.versionDocId);
  assert.equal(pre.draft, undefined);
  assert.equal(await catalog.latestVersionString(walletId), '2.0.0');
  assert.equal(await catalog.latestVersionString(walletId, { includePre: true }), '2.1.0-rc.1');

  const revision = await saveWorkingCopy(WALLET, '2.2.0', (spec) => {
    spec.methods[0].description = `${spec.methods[0].description} (draft edit)`;
  });
  const cur = await catalog.getVersion(WALLET, 'current');
  assert.equal(cur.draft, true);
  assert.equal(cur.version, '2.2.0');
  assert.equal(cur.versionDocId, null);
  assert.equal(cur.draftRevision, revision);
  assert.equal(cur.protocolId, walletId);
  assert.match(cur.specHash, /^[0-9a-f]{64}$/);
  assert.notEqual(cur.specHash, (await catalog.getVersion(WALLET, '2.0.0')).specHash);
  const info = await catalog.workingCopyInfo(WALLET);
  assert.deepEqual({ v: info.version, r: info.draftRevision, h: info.specHash }, { v: '2.2.0', r: revision, h: cur.specHash });
  // Exact versions and the existing behaviour are unchanged.
  assert.equal((await catalog.getVersion(STORE, 'latest')).version, '2.0.0');
  await assert.rejects(catalog.getVersion(WALLET, '9.9.9'), { status: 404, code: 'version-not-found' });
});

test('prepareRun resolves latest-pre and current (draft warning, draft target, serve record fields)', async () => {
  const pre = await prepare(walletConfig({ version: 'latest-pre' }), 'dry-pre');
  const preSvc = pre.services[0];
  assert.equal(preSvc.serves[0].targetVersion, '2.1.0-rc.1');
  assert.equal(preSvc.serves[0].targetRequested, 'latest-pre');
  assert.equal(preSvc.plan.protocols[0].target.version, '2.1.0-rc.1');
  assert.ok(!preSvc.plan.warnings.some((w) => w.code === 'draft'));
  assert.equal(pre.protocols[0].requested, 'latest-pre');

  const cur = await prepare(walletConfig({ version: 'current', allowDraft: true }), 'dry-current');
  const svc = cur.services[0];
  const wc = await protocolDoc(WALLET);
  assert.equal(svc.serves[0].targetVersion, '2.2.0');
  assert.equal(svc.serves[0].targetVersionDocId, null);
  assert.equal(svc.serves[0].targetDraft, true);
  assert.equal(svc.serves[0].targetDraftRevision, wc.revision);
  assert.equal(svc.serves[0].allowDraft, true);
  assert.equal(svc.plan.protocols[0].target.draft, true);
  assert.equal(svc.plan.protocols[0].target.version, '2.2.0');
  const draftWarn = svc.plan.warnings.find((w) => w.code === 'draft');
  assert.ok(draftWarn, JSON.stringify(svc.plan.warnings));
  assert.equal(draftWarn.protocolId, wc._id);
  assert.ok(cur.warnings.some((w) => w.code === 'draft' && w.serviceId === 'wallet'));
  assert.equal(cur.protocols[0].draft, true);

  // The schema rejects current without allowDraft; prepareRun refuses it too when called with such a config.
  const bad = parseConfig({ apiVersion: 'airsim/v1', name: 'x', protocols: [{ ref: WALLET, version: 'current' }], services: [] });
  assert.equal(bad.ok, false);
  const raw = { ...walletConfig({ version: 'latest' }), protocols: [{ ref: WALLET, version: 'current' }] };
  await assert.rejects(prepare(raw, 'dry-bad'), { status: 422, code: 'config-invalid' });
});

test('watcher: a newer released version is detected within one poll and published once', async () => {
  await seedRun('run-watch', storeConfig('latest'));
  await seedRun('run-stopped', storeConfig('latest'), 'stopped');
  const first = await watch.checkOnce();
  assert.deepEqual(first.alerts, [], 'nothing newer than 2.0.0 yet');

  await watch.start();
  await delay(POLL_MS * 2);
  assert.equal(alertsFor('run-watch').length, 0);

  // A pre-release does not count for a 'latest' Target; the new release does.
  const storeId = await addVersion(STORE, '2.2.0-beta.1');
  await addVersion(STORE, '2.1.0', (spec) => {
    const ep = structuredClone(spec.endpoints.find((e) => e.method === 'GET'));
    spec.endpoints.push({ ...ep, id: crypto.randomUUID(), path: '/gift-cards', operationId: 'listGiftCards', summary: 'List gift cards' });
  });
  const insertedAt = Date.now();
  await waitFor(() => alertsFor('run-watch').length > 0, POLL_MS * 2 + 1000, 'target-update alert');
  // One poll interval (+ the time a check takes) at most.
  assert.ok(Date.now() - insertedAt <= POLL_MS * 2 + 1000, `detected after ${Date.now() - insertedAt} ms`);
  await delay(POLL_MS * 5);

  const alerts = alertsFor('run-watch');
  assert.equal(alerts.length, 1, JSON.stringify(alerts));
  assert.deepEqual(alerts[0].data, { kind: 'target-update', serviceId: 'store', protocolId: storeId, current: '2.0.0', available: '2.1.0' });
  assert.equal(alertsFor('run-stopped').length, 0, 'stopped runs are not watched');

  const svc = await store.services.get('run-watch', 'store');
  assert.equal(svc.targetUpdate.protocolId, storeId);
  assert.equal(svc.targetUpdate.current, '2.0.0');
  assert.equal(svc.targetUpdate.available, '2.1.0');
  assert.ok(svc.targetUpdate.detectedAt instanceof Date);

  // A new watcher (server restart) does not publish the stored update again.
  const again = await createDesignerWatch(ctx).checkOnce();
  assert.deepEqual(again.alerts, []);
});

test('recompile dryRun previews the new Target without saving or notifying', async () => {
  const storeId = (await protocolDoc(STORE))._id;
  const before = published.length;
  sent.length = 0;
  const res = await api('POST', '/api/sim/runs/run-watch/services/store/plan/recompile', { targetVersions: { [storeId]: '2.1.0' }, dryRun: true });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.ok(res.body.preview);
  assert.equal(res.body.revision, undefined);
  assert.equal(res.body.preview.revision, 2);
  assert.equal(res.body.preview.protocols[0].target.version, '2.1.0');
  assert.ok(res.body.preview.protocols[0].operations.some((o) => o.key === 'GET /gift-cards'));
  assert.equal((await store.plans.latest('run-watch', 'store')).revision, 1);
  assert.equal((await store.services.get('run-watch', 'store')).serves[0].targetVersion, '2.0.0');
  assert.equal(sent.length, 0);
  assert.equal(published.slice(before).filter((e) => e.type === 'plan.updated').length, 0);
});

test('approve (recompile with the available version) -> revision 2 with the new T, plan.updated sent, alert cleared', async () => {
  const storeId = (await protocolDoc(STORE))._id;
  const rev1 = await store.plans.latest('run-watch', 'store');
  assert.ok(rev1.system.dnsStub, 'revision 1 has the DNS stub names');
  const { available } = (await store.services.get('run-watch', 'store')).targetUpdate;
  sent.length = 0;
  const before = published.length;

  const res = await api('POST', '/api/sim/runs/run-watch/services/store/plan/recompile', { targetVersions: { [storeId]: available } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.revision, 2);
  assert.equal(res.body.plan.revision, 2);

  const plan = await store.plans.latest('run-watch', 'store');
  assert.equal(plan.revision, 2);
  assert.equal(plan.protocols[0].target.version, '2.1.0');
  assert.equal(plan.protocols[0].supported.version, rev1.protocols[0].supported.version, 'S is unchanged');
  assert.ok(plan.protocols[0].operations.some((o) => o.key === 'GET /gift-cards'));
  assert.deepEqual(plan.ingress, rev1.ingress);
  assert.deepEqual(plan.egress, rev1.egress);
  assert.deepEqual(plan.system.dnsStub, rev1.system.dnsStub, 'the DNS stub names are kept');
  assert.equal(plan.system.metaEndpoint, rev1.system.metaEndpoint);
  assert.equal((await store.plans.get('run-watch', 'store', 1)).revision, 1, 'revision 1 is kept');

  assert.deepEqual(sent, [{ runId: 'run-watch', serviceId: 'store', command: { type: 'plan.updated', revision: 2 } }]);
  const updated = published.slice(before).filter((e) => e.type === 'plan.updated');
  assert.equal(updated.length, 1);
  assert.equal(updated[0].data.serviceId, 'store');
  assert.equal(updated[0].data.revision, 2);

  const svc = await store.services.get('run-watch', 'store');
  assert.equal(svc.planRevision, 2);
  assert.equal(svc.serves[0].targetVersion, '2.1.0');
  assert.equal(svc.serves[0].targetRequested, '2.1.0');
  assert.equal(svc.targetUpdate, null);
  assert.deepEqual(svc.targetUpdates, []);

  // The watcher keeps polling: the service is on the newest release now, no further alert.
  const n = alertsFor('run-watch').length;
  await delay(POLL_MS * 4);
  assert.equal(alertsFor('run-watch').length, n);
  await watch.stop();
});

test('recompile with new simulation settings validates them, saves revision + 1 and stores them in the run config', async () => {
  const bad = await api('POST', '/api/sim/runs/run-watch/services/store/plan/recompile', { simulation: { changedPolicy: 'bogus' } });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.code, 'config-invalid');
  assert.ok(bad.body.errors.some((e) => e.path === 'services[0].simulation.changedPolicy'));

  const res = await api('POST', '/api/sim/runs/run-watch/services/store/plan/recompile', { simulation: { latency: { fixedMs: '25ms' } } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.revision, 3);
  const plan = await store.plans.latest('run-watch', 'store');
  assert.equal(plan.revision, 3);
  assert.equal(plan.protocols[0].target.version, '2.1.0', 'the approved Target is kept');
  assert.ok(plan.protocols[0].operations.every((o) => o.latency?.fixedMs === 25));
  const run = await store.runs.get('run-watch');
  assert.deepEqual(run.config.services[0].simulation.latency, { fixedMs: 25 });
  assert.equal(run.config.services[0].simulation.changedPolicy, 'simulate', 'other settings are kept');
  assert.equal(sent.at(-1).command.revision, 3);
});

test('recompile errors: unknown run/service/protocol/version, draft without allowDraft, bad body', async () => {
  const cases = [
    ['/api/sim/runs/nope/services/store/plan/recompile', {}, 404, 'run-not-found'],
    ['/api/sim/runs/run-watch/services/nope/plan/recompile', {}, 404, 'service-not-found'],
    ['/api/sim/runs/run-watch/services/store/plan/recompile', { targetVersions: { [WALLET]: '2.0.0' } }, 422, 'protocol-not-served'],
    ['/api/sim/runs/run-watch/services/store/plan/recompile', { targetVersions: { [STORE]: '9.9.9' } }, 404, 'version-not-found'],
    ['/api/sim/runs/run-watch/services/store/plan/recompile', { targetVersions: { [STORE]: 'current' } }, 422, 'draft-not-allowed'],
    ['/api/sim/runs/run-watch/services/store/plan/recompile', { dryRun: 'yes' }, 400, 'bad-request'],
    ['/api/sim/runs/run-watch/services/store/plan/recompile', { revision: 9 }, 400, 'bad-request'],
    ['/api/sim/runs/run-stopped/services/store/plan/recompile', {}, 409, 'run-not-active'],
  ];
  for (const [path, body, status, code] of cases) {
    const res = await api('POST', path, body);
    assert.equal(res.status, status, `${path} ${JSON.stringify(body)}: ${JSON.stringify(res.body)}`);
    assert.equal(res.body.code, code, path);
  }
  // A stopped run can still be previewed.
  const preview = await api('POST', '/api/sim/runs/run-stopped/services/store/plan/recompile', { dryRun: true });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.preview.revision, 2);
  assert.equal((await store.plans.latest('run-watch', 'store')).revision, 3, 'failed requests saved nothing');
});

test('allowDraft: a newer working copy is detected once and approving it recompiles with the draft', async () => {
  const runId = 'run-draft';
  await seedRun(runId, walletConfig({ version: 'current', allowDraft: true }));
  const walletId = (await protocolDoc(WALLET))._id;
  const w0 = watch;
  const w = createDesignerWatch(ctx);
  assert.notEqual(w, w0);
  assert.deepEqual((await w.checkOnce()).alerts.filter((a) => a.runId === runId), [], 'draft T = working copy');

  const revision = await saveWorkingCopy(WALLET, '2.2.0', (spec) => {
    spec.methods[1].description = `${spec.methods[1].description} (second draft edit)`;
  });
  const { alerts } = await w.checkOnce();
  const mine = alerts.filter((a) => a.runId === runId);
  assert.equal(mine.length, 1, JSON.stringify(alerts));
  assert.deepEqual(mine[0], {
    runId, kind: 'target-update', serviceId: 'wallet', protocolId: walletId, current: '2.2.0', available: 'current', draft: { version: '2.2.0', revision },
  });
  assert.equal((await w.checkOnce()).alerts.length, 0, 'published once');
  assert.equal(alertsFor(runId).length, 1);
  assert.equal((await store.services.get(runId, 'wallet')).targetUpdate.available, 'current');

  sent.length = 0;
  const out = await recompileService(ctx, runId, 'wallet', { targetVersions: { [walletId]: 'current' } });
  assert.equal(out.revision, 2);
  assert.equal(out.plan.protocols[0].target.draft, true);
  assert.equal(out.plan.protocols[0].target.draftRevision, revision);
  assert.ok(out.plan.warnings.some((w2) => w2.code === 'draft'));
  const svc = await store.services.get(runId, 'wallet');
  assert.equal(svc.serves[0].targetDraftRevision, revision);
  assert.equal(svc.targetUpdate, null);
  assert.deepEqual(sent.map((s) => s.command), [{ type: 'plan.updated', revision: 2 }]);
  assert.equal((await w.checkOnce()).alerts.length, 0);
  await w.stop();
});
