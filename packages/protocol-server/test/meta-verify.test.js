// Contract test (FR-2.3, FR-5.5, AC-8): the body produced by the real air-proxy prober is fed into the
// real ingest module (storeProbeMeta) backed by the real store on the test MongoDB and a Designer
// catalog seeded from fixtures.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { MongoClient } from 'mongodb';
import { parseConfig } from '@airsim/shared/config-schema';
import { createStore } from '../server/store/index.js';
import { createCatalog } from '../server/catalog/index.js';
import { createIngest } from '../server/ingest/index.js';
import { prepareRun } from '../server/runs/prepare.js';
import { createMetaVerifier, metadataDiff } from '../server/runs/meta-verify.js';
import { seedDesignerDb, randomDbName } from './helpers/designer-fixtures.js';
// Relative import: the worktree's proxy changes (workspace packages resolve to the main checkout).
import { createProber } from '../../proxy/src/probe.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = randomDbName();
const designerName = randomDbName('airsim_test_designer');
let client;
let store;
let catalog;
let ctx;
const published = [];
const sent = [];

const LABEL_PROTOCOLS = [{ name: 'Online Store API', version: '1.1.0', port: 8080 }];
const STORE_LABELS = {
  'io.aircode.sim.server.name': 'store-api',
  'io.aircode.sim.server.version': '3.4.1',
  'io.aircode.sim.protocols': JSON.stringify(LABEL_PROTOCOLS),
  'io.aircode.sim.meta.endpoint': ':8080/.well-known/air-meta',
};
const runtimeDoc = (version) => ({
  schema: 'air-meta/v1',
  serverName: 'store-api',
  releaseVersion: '3.4.1',
  build: { commit: '9f1c2ab', builtAt: '2026-10-20T03:12:00Z' },
  protocols: [{ name: 'Online Store API', version, port: 8080 }],
});

const fakeDocker = {
  async imageInspect(ref) {
    if (ref !== 'acme/store:1') return null;
    return { Id: 'sha256:store-v1', Os: 'linux', Architecture: 'arm64', RepoTags: [ref], Config: { Labels: STORE_LABELS, Env: [] } };
  },
};

function storeConfig({ strictMetadata } = {}) {
  const r = parseConfig({
    apiVersion: 'airsim/v1',
    name: 'meta-mismatch',
    protocols: [{ ref: 'Online Store API', version: '2.0.0' }],
    services: [
      {
        id: 'store',
        image: 'acme/store:1',
        serves: [{ protocol: 'Online Store API', port: 8080 }],
        ...(strictMetadata !== undefined && { strictMetadata }),
      },
    ],
  });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return r.config;
}

/** Prepares and persists a Run the way the Run Controller does (service document + plan revision 1). */
async function seedRun(runId, opts) {
  const config = storeConfig(opts);
  const prep = await prepareRun({ ...ctx, docker: fakeDocker }, config, { runId });
  const p = prep.services.find((s) => s.serviceId === 'store');
  await store.runs.create({ _id: runId, status: 'running', config });
  await store.services.upsert(runId, 'store', {
    virtual: false,
    role: 'service',
    image: p.image,
    metadata: p.metadata,
    serves: p.serves,
    planRevision: 1,
    status: 'running',
  });
  await store.plans.save(p.plan);
  return p;
}

const listenOn = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));

/** Runs the real prober against an in-process Target and returns the body exactly as it goes on the wire. */
async function proberBody(doc) {
  const srv = http.createServer((req, res) => {
    if (req.url === '/.well-known/air-meta') {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify(doc));
    }
    res.statusCode = 404;
    res.end();
  });
  const port = await listenOn(srv);
  const posted = [];
  try {
    const prober = createProber({
      plan: { system: { metaEndpoint: `:${port}/.well-known/air-meta` } },
      targetHost: '127.0.0.1',
      postMeta: async (r) => posted.push(JSON.parse(JSON.stringify(r))),
      metaDelayMs: 5,
    });
    await prober.probeMeta();
  } finally {
    await new Promise((r) => srv.close(r));
  }
  assert.equal(posted.length, 1);
  return posted[0];
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  await seedDesignerDb(client.db(designerName));
  catalog = createCatalog(client.db(designerName));
  store = createStore(client.db(dbName));
  await store.ensureIndexes();
  ctx = {
    config: { ingestHost: '127.0.0.1', subnetPool: '10.231.0.0/16' },
    store,
    catalog,
    hub: { publish: (runId, type, data) => published.push({ runId, type, data }) },
    log: {},
  };
  ctx.ingest = createIngest(ctx);
  // Record control commands instead of writing to a (non-existent) proxy control stream.
  ctx.ingest.control.send = async (runId, serviceId, command) => {
    sent.push({ runId, serviceId, command });
    return { revision: command.revision };
  };
});

after(async () => {
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.db(designerName).dropDatabase().catch(() => {});
    await client.close();
  }
});

test('prober body uses `metadata` (air-meta/v1 JSON) and no `meta`', async () => {
  const body = await proberBody(runtimeDoc('2.0.0'));
  assert.equal(body.ok, true);
  assert.equal(body.status, 200);
  assert.equal(body.attempts, 1);
  assert.equal('meta' in body, false);
  assert.deepEqual(body.metadata, runtimeDoc('2.0.0'));
});

test('metadataDiff compares serverName, releaseVersion and protocol versions by name', () => {
  const prepared = { serverName: 'store-api', releaseVersion: '3.4.1', protocols: [{ name: 'Online Store API', version: '1.1.0' }] };
  assert.deepEqual(metadataDiff(prepared, runtimeDoc('1.1.0')), []);
  assert.deepEqual(metadataDiff(prepared, { ...runtimeDoc('v1.1.0'), releaseVersion: 'v3.4.1' }), []);
  assert.deepEqual(metadataDiff(prepared, runtimeDoc('2.0.0')), [
    { field: 'protocols[Online Store API].version', prepared: '1.1.0', runtime: '2.0.0' },
  ]);
  const d = metadataDiff(prepared, { serverName: 'other', releaseVersion: '4.0.0', protocols: [{ name: 'online store api', version: '1.1.0' }] });
  assert.deepEqual(d.map((f) => f.field), ['serverName', 'releaseVersion']);
});

test('mismatch (label 1.1.0, endpoint 2.0.0, T 2.0.0) -> plan revision 2, all bypass, plan.updated, SSE, metadataMismatch', async () => {
  const runId = 'run-mm';
  const prepared = await seedRun(runId);
  assert.equal(prepared.metadata.protocols[0].version, '1.1.0');
  assert.equal(prepared.metadata.metaEndpoint, ':8080/.well-known/air-meta');
  const rev1 = await store.plans.latest(runId, 'store');
  assert.equal(rev1.revision, 1);
  assert.ok(rev1.protocols[0].operations.some((o) => o.decision !== 'bypass'), 'revision 1 (S 1.1.0 -> T 2.0.0) has non-bypass operations');

  const body = await proberBody(runtimeDoc('2.0.0'));
  published.length = 0;
  sent.length = 0;
  const res = await ctx.ingest.storeProbeMeta({ runId, serviceId: 'store' }, body);
  assert.equal(res.ok, true);
  assert.deepEqual(res.verification, { action: 'recompiled', revision: 2 });

  const plan = await store.plans.latest(runId, 'store');
  assert.equal(plan.revision, 2);
  assert.equal(plan.runId, runId);
  assert.equal(plan.serviceId, 'store');
  const proto = plan.protocols[0];
  assert.equal(proto.supported.version, '2.0.0');
  assert.equal(proto.target.version, '2.0.0');
  assert.ok(proto.operations.length > 0);
  for (const op of proto.operations) assert.equal(op.decision, 'bypass', `${op.key} should be bypass`);
  assert.ok(plan.warnings.some((w) => w.code === 'metadata-mismatch'));
  // Topology and system settings are carried over from revision 1.
  assert.deepEqual(plan.ingress, rev1.ingress);
  assert.deepEqual(plan.egress, rev1.egress);
  assert.equal(plan.system.metaEndpoint, rev1.system.metaEndpoint);
  // Revision 1 is kept.
  assert.equal((await store.plans.get(runId, 'store', 1)).revision, 1);

  const fields = [{ field: 'protocols[Online Store API].version', prepared: '1.1.0', runtime: '2.0.0' }];
  assert.equal(sent.length, 1);
  assert.equal(sent[0].runId, runId);
  assert.equal(sent[0].serviceId, 'store');
  assert.equal(sent[0].command.type, 'plan.updated');
  assert.equal(sent[0].command.revision, 2);

  const upd = published.find((p) => p.type === 'plan.updated');
  assert.ok(upd, 'SSE plan.updated published');
  assert.equal(upd.runId, runId);
  assert.deepEqual(upd.data, { serviceId: 'store', revision: 2 });
  const alert = published.find((p) => p.type === 'alert');
  assert.ok(alert, 'SSE alert published');
  assert.equal(alert.data.kind, 'metadata-mismatch');
  assert.equal(alert.data.serviceId, 'store');
  assert.deepEqual(alert.data.fields, fields);

  const svc = await store.services.get(runId, 'store');
  assert.deepEqual(svc.runtimeMetadata, runtimeDoc('2.0.0'));
  assert.equal(svc.runtimeMetadataError, null);
  assert.ok(svc.runtimeMetadataAt instanceof Date);
  assert.deepEqual(svc.metadataMismatch, { fields, action: 'recompiled', planRevision: 2 });
  assert.equal(svc.planRevision, 2);
  assert.equal(svc.serves[0].supportedVersion, '2.0.0');
  assert.equal(svc.status, 'running');
  // Prepared metadata stays as read from the image.
  assert.equal(svc.metadata.protocols[0].version, '1.1.0');

  // The same mismatch reported again (e.g. after a Target restart) does not create another revision.
  sent.length = 0;
  const again = await ctx.ingest.storeProbeMeta({ runId, serviceId: 'store' }, body);
  assert.equal(again.verification.action, 'none');
  assert.equal((await store.plans.latest(runId, 'store')).revision, 2);
  assert.equal(sent.length, 0);
});

test('strictMetadata: mismatch marks the service failed (metadata-mismatch), no new revision', async () => {
  const runId = 'run-strict';
  await seedRun(runId, { strictMetadata: true });
  const body = await proberBody(runtimeDoc('2.0.0'));
  published.length = 0;
  sent.length = 0;
  const res = await ctx.ingest.storeProbeMeta({ runId, serviceId: 'store' }, body);
  assert.equal(res.verification.action, 'failed');
  assert.equal((await store.plans.latest(runId, 'store')).revision, 1);
  assert.equal(sent.length, 0);
  const svc = await store.services.get(runId, 'store');
  assert.equal(svc.status, 'failed');
  assert.equal(svc.statusReason, 'metadata-mismatch');
  assert.equal(svc.metadataMismatch.action, 'failed');
  assert.equal(svc.metadataMismatch.planRevision, 1);
  assert.deepEqual(svc.metadataMismatch.fields.map((f) => f.field), ['protocols[Online Store API].version']);
  const st = published.find((p) => p.type === 'service.status');
  assert.ok(st, 'SSE service.status published');
  assert.deepEqual({ serviceId: st.data.serviceId, status: st.data.status, reason: st.data.reason }, { serviceId: 'store', status: 'failed', reason: 'metadata-mismatch' });
  assert.equal(published.some((p) => p.type === 'plan.updated'), false);
});

test('recompile failure (runtime S below every released version) keeps the plan and reports recompile-failed', async () => {
  const runId = 'run-recompile-fail';
  await seedRun(runId);
  const body = await proberBody(runtimeDoc('0.0.1'));
  published.length = 0;
  sent.length = 0;
  const res = await ctx.ingest.storeProbeMeta({ runId, serviceId: 'store' }, body);
  assert.equal(res.ok, true);
  assert.equal(res.verification.action, 'recompile-failed');
  assert.equal((await store.plans.latest(runId, 'store')).revision, 1);
  assert.equal(sent.length, 0);
  const svc = await store.services.get(runId, 'store');
  assert.equal(svc.metadataMismatch.action, 'recompile-failed');
  assert.equal(svc.metadataMismatch.planRevision, 1);
  assert.ok(svc.metadataMismatch.error.message);
  const alert = published.find((p) => p.type === 'alert');
  assert.equal(alert?.data.action, 'recompile-failed');
  assert.equal(published.some((p) => p.type === 'plan.updated'), false);
});

test('identical runtime metadata -> nothing changes', async () => {
  const runId = 'run-same';
  await seedRun(runId);
  const body = await proberBody(runtimeDoc('1.1.0'));
  published.length = 0;
  sent.length = 0;
  const res = await ctx.ingest.storeProbeMeta({ runId, serviceId: 'store' }, body);
  assert.equal(res.ok, true);
  assert.equal((await store.plans.latest(runId, 'store')).revision, 1);
  assert.equal(sent.length, 0);
  assert.equal(published.some((p) => p.type === 'plan.updated' || p.type === 'alert'), false);
  const svc = await store.services.get(runId, 'store');
  assert.equal(svc.metadataMismatch ?? null, null);
  assert.equal(svc.planRevision, 1);
  assert.deepEqual(svc.runtimeMetadata, runtimeDoc('1.1.0'));
});

test('failed probe is stored without verification', async () => {
  const runId = 'run-fail';
  await seedRun(runId);
  sent.length = 0;
  const res = await ctx.ingest.storeProbeMeta({ runId, serviceId: 'store' }, { ok: false, status: 404, error: 'HTTP 404', attempts: 5 });
  assert.deepEqual(res, { ok: true });
  const svc = await store.services.get(runId, 'store');
  assert.equal(svc.runtimeMetadata, null);
  assert.equal(svc.runtimeMetadataError, 'HTTP 404');
  assert.equal((await store.plans.latest(runId, 'store')).revision, 1);
  assert.equal(sent.length, 0);
});

test('createMetaVerifier: verifications of one service are serialized (one revision for concurrent reports)', async () => {
  const runId = 'run-concurrent';
  await seedRun(runId);
  const v = createMetaVerifier(ctx);
  const [a, b] = await Promise.all([
    v.verify(runId, 'store', runtimeDoc('2.0.0')),
    v.verify(runId, 'store', runtimeDoc('2.0.0')),
  ]);
  assert.deepEqual([a.action, b.action].sort(), ['none', 'recompiled']);
  assert.equal((await store.plans.latest(runId, 'store')).revision, 2);
});
