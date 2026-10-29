#!/usr/bin/env node
// Records the real readiness API responses rendered by the ReadinessPage tests (FR-8.21, §S8).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-readiness.mjs
//
// Builds data on a throwaway test database like test/readiness.test.js does: plans compiled by the real Plan
// Compiler from the Designer fixtures, runs/services/reports stored through the real store, recordings made by the
// real readiness service (hub run.status / conformance.finished frames). The real routers (readiness, catalog)
// answer; responses are written to fixtures/readiness.json as
//   { "_recorded": { at, ... }, "responses": { "<METHOD path?query>": { status, body } } }.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../../server/store/index.js';
import { createCatalog } from '../../server/catalog/index.js';
import { createHub } from '../../server/stream/hub.js';
import { compilePlan } from '../../server/compiler/index.js';
import { createReadiness } from '../../server/readiness/index.js';
import { createReadinessRouter } from '../../server/routes/readiness.js';
import { createCatalogRouter } from '../../server/routes/catalog.js';
import { errorMiddleware } from '../../server/errors.js';
import { loadDesignerFixtures, seedDesignerDb } from '../helpers/designer-fixtures.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/readiness.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const designerDbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-readiness]', ...a);

const FIXTURES = loadDesignerFixtures();
const snap = (name, version) => {
  const f = FIXTURES.find((x) => x.name === name && x.version === version);
  if (!f) throw new Error(`fixture ${name}@${version} missing`);
  return { protocolId: f.protocolId, name: f.name, type: f.type, version: f.version, spec: f.spec, versionDocId: `vd-${f.version}`, specHash: `h-${f.version}` };
};
const STORE = 'Online Store API';
const S1 = snap(STORE, '1.1.0');
const T2 = snap(STORE, '2.0.0');
const W1 = snap('Wallet Ledger RPC', '1.1.0');
const W2 = snap('Wallet Ledger RPC', '2.0.0');
const BASELINE = 'store-v2'; // the name used by fixtures/baselines.json
const MULTI = 'store-and-wallet';
const PAYMENTS = ['POST /orders/{orderId}/payments', 'GET /orders/{orderId}/payments'];
const CATEGORIES = 'GET /categories';

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  let server;
  try {
    const db = client.db(dbName);
    const designerDb = client.db(designerDbName);
    await seedDesignerDb(designerDb);
    const ctx = { db, store: createStore(db), catalog: createCatalog(designerDb), hub: createHub(), log: { warn() {}, info() {} } };
    await ctx.store.ensureIndexes();
    const readiness = createReadiness(ctx);
    ctx.readiness = readiness;

    const plan = (runId, serviceId, S, T, { declared } = {}) => compilePlan({
      runId, serviceId, revision: 1, simulation: { overrides: [], stubs: [] },
      topology: { ingress: [{ port: 8080, mode: 'protocol', protocols: [T.protocolId] }], egress: [], peers: {}, ctlGateway: null },
      serves: [{ protocolId: T.protocolId, name: T.name, type: T.type, port: 8080, supported: S, target: T, ...(declared && { declared }) }],
    });
    const seedRun = async (runId, baseline, services) => {
      await ctx.store.runs.create({ _id: runId, status: 'running', baseline: { name: baseline, revision: 2 }, config: { services: services.map((s) => ({ id: s.id })) } });
      for (const s of services) {
        await ctx.store.services.upsert(runId, s.id, {
          role: 'service', virtual: false,
          image: { ref: `aircode/${s.id}:${s.release}`, id: `sha256:${randomBytes(32).toString('hex')}` },
          metadata: { serverName: s.id, releaseVersion: s.release },
        });
        await ctx.store.plans.save(s.plan);
      }
    };
    const report = async (runId, serviceId, protocolId, results) => {
      const svc = await ctx.store.services.get(runId, serviceId);
      const reportId = `cf-${randomBytes(4).toString('hex')}`;
      const summary = { passed: 0, failed: 0, inconclusive: 0, skipped: 0 };
      for (const r of results) summary[r.status] += 1;
      await ctx.store.reports.save({
        _id: reportId, runId, serviceId, kind: 'conformance',
        target: { serverName: serviceId, releaseVersion: svc.metadata.releaseVersion, image: { ref: svc.image.ref, id: svc.image.id } },
        planRevision: 1, protocols: [protocolId], startedAt: new Date(), finishedAt: new Date(), summary,
        results: results.map((r) => ({ protocolId, eventIds: [], violations: [], ...r })),
      });
      ctx.hub.publish(runId, 'conformance.finished', { reportId, summary });
      await readiness.idle();
    };
    const stop = async (runId) => {
      await ctx.store.runs.setStatus(runId, 'stopped', null);
      ctx.hub.publish(runId, 'run.status', { runId, status: 'stopped', reason: null, cleanup: null, error: null });
      await readiness.idle();
    };
    const declared = { kind: 'extra', selectors: ['POST /orders/*/payments', 'GET /orders/*/payments'], featuresVersion: '2.0.0', source: 'labels' };

    // Baseline store-v2: store-api 3.6.0-dev.2 (payments verified, categories failed) and store-gw 3.4.1 (nothing tested).
    await seedRun('r-20261029-api', BASELINE, [{ id: 'store-api', release: '3.6.0-dev.2', plan: await plan('r-20261029-api', 'store-api', S1, T2, { declared }) }]);
    await report('r-20261029-api', 'store-api', T2.protocolId, [
      ...PAYMENTS.map((operation) => ({ operation, status: 'passed' })),
      { operation: CATEGORIES, status: 'failed', reason: 'status-mismatch' },
    ]);
    await stop('r-20261029-api');
    await seedRun('r-20261029-gw', BASELINE, [{ id: 'store-gw', release: '3.4.1', plan: await plan('r-20261029-gw', 'store-gw', S1, T2) }]);
    await stop('r-20261029-gw');

    // Baseline with two protocols (store + wallet) -> protocol-required.
    await seedRun('r-20261029-multi', MULTI, [
      { id: 'store-api', release: '3.4.1', plan: await plan('r-20261029-multi', 'store-api', S1, T2) },
      { id: 'wallet', release: '1.2.0', plan: await plan('r-20261029-multi', 'wallet', W1, W2) },
    ]);
    await stop('r-20261029-multi');

    const app = express();
    app.use('/api/sim/readiness', createReadinessRouter(ctx));
    app.use('/api/sim/catalog', createCatalogRouter(ctx));
    app.use(errorMiddleware);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const storeId = T2.protocolId;
    const enc = encodeURIComponent;
    const paths = [
      `/api/sim/readiness?baseline=${enc(BASELINE)}`,
      `/api/sim/readiness?baseline=${enc(BASELINE)}&protocol=${storeId}&version=2.0.0`,
      `/api/sim/readiness?baseline=${enc(BASELINE)}&protocol=${storeId}&version=1.1.0`,
      `/api/sim/readiness?baseline=${enc('(none)')}`,
      `/api/sim/readiness?baseline=${enc(MULTI)}`,
      `/api/sim/readiness?baseline=${enc(MULTI)}&protocol=${storeId}`,
      '/api/sim/catalog/protocols',
      `/api/sim/catalog/protocols/${storeId}/versions`,
      `/api/sim/catalog/protocols/${W2.protocolId}/versions`,
    ];
    const responses = {};
    for (const p of paths) {
      const res = await fetch(`${base}${p}`);
      const body = await res.json();
      responses[`GET ${p}`] = { status: res.status, body };
      log(res.status, p);
    }
    const out = { _recorded: { at: new Date().toISOString(), baseline: BASELINE, multiBaseline: MULTI, storeProtocolId: storeId }, responses };
    writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
    log('wrote', OUT);
  } finally {
    if (server) { server.close(); server.closeAllConnections?.(); }
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.db(designerDbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
