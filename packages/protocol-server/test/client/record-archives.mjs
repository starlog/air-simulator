#!/usr/bin/env node
// Records the real archives API responses rendered by the ArchivesPage tests (FR-8.27, §S12).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-archives.mjs
//
// Seeds stopped runs through the real store, archives them with the real archive service, deletes two of them,
// then drives the real admin app (archives router): list, owner filter, import, run-exists 409, 404 and the
// list after an import. Written to fixtures/archives.json as
//   { "_recorded": { at, ... }, "responses": { "<METHOD path?query>": { status, body } } }.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { MongoClient } from 'mongodb';
import { createStore } from '../../server/store/index.js';
import { createAdminApp } from '../../server/app.js';
import { createBodies } from '../../server/bodies/index.js';
import { createArchives } from '../../server/archives/index.js';
import { HttpError } from '../../server/errors.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/archives.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-archives]', ...a);

const RUNS = [
  { id: 'r-20261029-live', name: 'checkout smoke', remove: false },
  { id: 'r-20261028-wallet', name: 'wallet regression', remove: true },
  { id: 'r-20261027-store', name: 'store soak', remove: true },
];

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airsim-archives-rec-'));
  let server;
  let ctx;
  try {
    const db = client.db(dbName);
    const store = createStore(db);
    await store.ensureIndexes();
    const controller = {
      async getRun(runId) {
        const run = await store.runs.get(runId);
        if (!run) throw new HttpError(404, 'run-not-found', 'not found');
        return { ...run, runId, services: await store.services.listByRun(runId) };
      },
      listRuns: (q) => store.runs.list(q),
      async deleteRun(runId) {
        await store.runs.delete(runId);
        return { runId, deleted: true };
      },
    };
    ctx = {
      config: { authMode: 'local', archiveDir, archiveDays: 90, archiveQuota: 1024 ** 3, retentionDays: 7 },
      db, store, controller, clientDist: '/nonexistent', hub: { publish() {} }, log: {},
    };
    ctx.bodies = createBodies(ctx);
    ctx.archives = createArchives(ctx);
    await ctx.archives.start();
    const app = createAdminApp(ctx);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const now = Date.now();
    const body = Buffer.from(JSON.stringify({ order: 'x'.repeat(2000) }));
    for (const [i, r] of RUNS.entries()) {
      await store.runs.create({
        _id: r.id, name: r.name, status: 'stopped', config: { apiVersion: 'airsim/v1', name: r.name },
        owner: { kind: 'user', id: 'local', email: 'local@localhost' }, eventCount: 2,
      });
      await store.services.upsert(r.id, 'api', { status: 'healthy', image: 'shop-api:1' });
      await store.plans.save({ runId: r.id, serviceId: 'api', revision: 1, protocols: [{ name: 'shop', operations: [] }] });
      await store.events.insertBatch([1, 2].map((n) => ({
        _id: `${r.id}-e${n}`, runId: r.id, serviceId: 'api', ts: new Date(now - (60 - n) * 1000 - i * 86400000), kind: 'http', phase: 'closed',
        direction: 'ingress', peer: { from: 'driver', to: 'api' }, operationKey: 'POST /orders', decision: 'bypass', traceId: `${r.id}-t1`,
        request: { method: 'POST', path: '/orders', headers: {}, bodySize: body.length },
        response: { status: 201, headers: {}, bodySize: 0 },
      })));
      await ctx.bodies.put(r.id, `${r.id}-e1`, 'request', Readable.from([body]), { size: body.length, serviceId: 'api' });
      await ctx.archives.archiveRun(r.id);
    }
    for (const r of RUNS) if (r.remove) await fetch(`${base}/api/sim/runs/${r.id}`, { method: 'DELETE' });

    const responses = {};
    const rec = async (method, p, label = '') => {
      const res = await fetch(`${base}${p}`, { method, ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}) });
      const json = await res.json();
      responses[`${method} ${p}${label}`] = { status: res.status, body: json };
      log(res.status, method, p);
    };
    await rec('GET', '/api/sim/archives');
    await rec('GET', '/api/sim/archives?owner=me');
    await rec('POST', `/api/sim/archives/${RUNS[1].id}/import`);
    await rec('POST', `/api/sim/archives/${RUNS[1].id}/import`, '#run-exists'); // second import of the same run -> 409 run-exists
    await rec('GET', '/api/sim/archives?owner=all');
    await rec('POST', '/api/sim/archives/r-nope/import');
    await rec('GET', `/api/sim/runs/${RUNS[1].id}`);
    // Re-import success for the other deleted run (kept last: it changes the db state of that run).
    await rec('POST', `/api/sim/archives/${RUNS[2].id}/import`);
    const out = { _recorded: { at: new Date().toISOString(), runs: RUNS.map((r) => r.id) }, responses };
    writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
    log('wrote', OUT);
  } finally {
    await ctx?.archives?.stop();
    if (server) { server.close(); server.closeAllConnections?.(); }
    fs.rmSync(archiveDir, { recursive: true, force: true });
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
