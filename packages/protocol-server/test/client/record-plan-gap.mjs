#!/usr/bin/env node
// Records the real API responses rendered by the Plan / gap page (FR-8.7, §S7).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-plan-gap.mjs
//
// Builds a run on a throwaway test database the way test/designer-watch.test.js does: the real catalog over a
// seeded Designer DB, prepareRun (image labels from a fake Docker inspect) and the real store; then the real admin
// app (local mode = local admin, the run owner) answers. Only Docker and the proxy control channel are faked.
// Output: fixtures/plan-gap.json =
//   { _recorded: { at, runId, serviceId, ... },
//     responses: { "<METHOD path?query>": { status, body } },   (GETs before any recompile)
//     preview: { request, status, body }, previewAdapt: { request, status, body },
//     apply: { request, status, body }, afterApply: { run: { status, body }, plan: { status, body } },
//     applyStopped: { runId, request, status, body } }                 (apply on a stopped run: 409)
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { parseConfig } from '@airsim/shared/config-schema';
import { createStore } from '../../server/store/index.js';
import { createCatalog } from '../../server/catalog/index.js';
import { createIngest } from '../../server/ingest/index.js';
import { createRunController } from '../../server/runs/controller.js';
import { prepareRun } from '../../server/runs/prepare.js';
import { createAdminApp } from '../../server/app.js';
import { LOCAL_USER } from '../../server/auth/index.js';
import { seedDesignerDb } from '../helpers/designer-fixtures.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/plan-gap.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const designerDbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-plan-gap]', ...a);

const STORE = 'Online Store API';
const WALLET = 'Wallet Ledger RPC';
const RUN = 'run-plan-gap';
const STOPPED = 'run-plan-gap-stopped';
const SERVICE = 'store';
const IMAGE = 'acme/store-wallet:1';
const LABELS = {
  'io.aircode.sim.server.name': 'store-api',
  'io.aircode.sim.server.version': '3.4.1',
  'io.aircode.sim.protocols': JSON.stringify([
    { name: STORE, version: '1.1.0', port: 8080 },
    { name: WALLET, version: '1.0.0', port: 9090 },
  ]),
};
const fakeDocker = {
  async imageInspect(ref) {
    if (ref !== IMAGE) return null;
    return { Id: `sha256:${'ab'.repeat(32)}`, Os: 'linux', Architecture: 'arm64', RepoTags: [ref], Config: { Labels: LABELS, Env: [] } };
  },
};

function runConfig() {
  const r = parseConfig({
    apiVersion: 'airsim/v1',
    name: 'plan-gap',
    protocols: [{ ref: STORE, version: '2.0.0' }, { ref: WALLET, version: '2.0.0' }],
    services: [{
      id: SERVICE,
      image: IMAGE,
      serves: [{ protocol: STORE, port: 8080 }, { protocol: WALLET, port: 9090 }],
    }],
  });
  if (!r.ok) throw new Error(`config invalid: ${JSON.stringify(r.errors)}`);
  return r.config;
}

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  let server;
  let controller;
  try {
    const designerDb = client.db(designerDbName);
    await seedDesignerDb(designerDb);
    const store = createStore(client.db(dbName));
    await store.ensureIndexes();
    const ctx = {
      config: { ingestHost: '127.0.0.1', subnetPool: '10.232.0.0/16' },
      store,
      catalog: createCatalog(designerDb),
      hub: { publish() {} },
      log: { info() {}, warn() {}, error() {}, debug() {} },
      clientDist: '/nonexistent',
    };
    ctx.ingest = createIngest(ctx);
    // No proxy: control commands are acknowledged in-process.
    ctx.ingest.control.send = async (runId, serviceId, command) => ({ revision: command.revision });
    controller = createRunController(ctx);
    ctx.controller = controller;

    const config = runConfig();
    const owner = { kind: 'user', id: LOCAL_USER.id, email: LOCAL_USER.email };
    for (const [runId, status] of [[RUN, 'running'], [STOPPED, 'stopped']]) {
      const prep = await prepareRun({ ...ctx, docker: fakeDocker }, config, { runId });
      await store.runs.create({ _id: runId, name: 'plan-gap', status, config, protocols: prep.protocols, owner, swaps: [] });
      for (const p of prep.services) {
        await store.services.upsert(runId, p.serviceId, {
          virtual: p.virtual, role: 'service', image: p.image, metadata: p.metadata, serves: p.serves, planRevision: 1, status: 'healthy',
        });
        await store.plans.save(p.plan);
      }
    }

    const app = createAdminApp(ctx);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    const base = `http://127.0.0.1:${server.address().port}`;
    const call = async (method, path, body) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      log(res.status, method, path, body === undefined ? '' : JSON.stringify(body));
      return { status: res.status, body: text ? JSON.parse(text) : null };
    };

    const enc = encodeURIComponent;
    const runPath = `/api/sim/runs/${enc(RUN)}`;
    const planPath = `${runPath}/services/${enc(SERVICE)}/plan`;
    const recompilePath = `${planPath}/recompile`;

    const responses = {};
    const get = async (path) => {
      responses[`GET ${path}`] = await call('GET', path);
      return responses[`GET ${path}`];
    };
    await get('/api/sim/me');
    const run = await get(runPath);
    await get(planPath);
    const svc = run.body.services.find((s) => s.serviceId === SERVICE);
    const diffs = [];
    for (const s of svc.serves) {
      if (!s.protocolId || !s.supportedVersion || s.supportedVersion === 'none') continue;
      const p = `/api/sim/catalog/protocols/${enc(s.protocolId)}/diff?from=${enc(s.supportedVersion)}&to=${enc(s.targetVersion)}`;
      await get(p);
      diffs.push({ protocolId: s.protocolId, name: s.name, from: s.supportedVersion, to: s.targetVersion });
    }

    const previewReq = { simulation: { changedPolicy: 'bypass', removedPolicy: 'bypass', addedPolicy: 'reject' }, dryRun: true };
    const preview = { request: previewReq, ...(await call('POST', recompilePath, previewReq)) };
    const adaptReq = { simulation: { changedPolicy: 'adapt', changeSensitivity: 'impact' }, dryRun: true };
    const previewAdapt = { request: adaptReq, ...(await call('POST', recompilePath, adaptReq)) };
    const applyReq = { simulation: { changedPolicy: 'bypass', removedPolicy: 'bypass', addedPolicy: 'reject' } };
    const apply = { request: applyReq, ...(await call('POST', recompilePath, applyReq)) };
    const afterApply = { run: await call('GET', runPath), plan: await call('GET', planPath) };
    const stoppedReq = { simulation: { changedPolicy: 'bypass' } };
    const applyStopped = {
      runId: STOPPED,
      request: stoppedReq,
      ...(await call('POST', `/api/sim/runs/${enc(STOPPED)}/services/${enc(SERVICE)}/plan/recompile`, stoppedReq)),
    };
    for (const [name, r] of Object.entries({ preview, previewAdapt, apply })) {
      if (r.status !== 200) throw new Error(`${name}: HTTP ${r.status} ${JSON.stringify(r.body)}`);
    }
    if (applyStopped.status !== 409) throw new Error(`applyStopped: expected 409, got ${applyStopped.status}`);

    const out = {
      _recorded: { at: new Date().toISOString(), runId: RUN, stoppedRunId: STOPPED, serviceId: SERVICE, diffs },
      responses,
      preview,
      previewAdapt,
      apply,
      afterApply,
      applyStopped,
    };
    // Compact JSON: the plans are large (every operation carries its S/T snapshots).
    writeFileSync(OUT, `${JSON.stringify(out)}\n`);
    log('wrote', OUT);
  } finally {
    try {
      await controller?.close?.();
    } catch {
      // ignore
    }
    if (server) { server.close(); server.closeAllConnections?.(); }
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.db(designerDbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
