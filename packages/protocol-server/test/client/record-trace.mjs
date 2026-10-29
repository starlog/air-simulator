#!/usr/bin/env node
// Records the real trace API responses rendered by the TracePage tests (FR-8.6, §S2).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-trace.mjs
//
// Events are built with the real proxy capture module (like test/traces.test.js), stored through the real store,
// and answered by the real traces router. Responses go to fixtures/trace.json as
//   { "_recorded": { at, runId, ... }, "responses": { "GET <path>": { status, body } } }.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../../server/store/index.js';
import { createTraces } from '../../server/traces/index.js';
import { createTracesRouter } from '../../server/routes/traces.js';
import { errorMiddleware } from '../../server/errors.js';
import { createCapture } from '../../../proxy/src/capture.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/trace.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-trace]', ...a);
const RUN = 'r-20261029-trace';
const T0 = Date.parse('2026-10-29T10:00:00Z');

async function mk(serviceId, direction, peer, offset, dur, { traceId, parentSpan, status = 200, op = 'GET /x', decision = 'passthrough' }) {
  const cap = createCapture({ revision: 1 }, { serviceId, runId: RUN });
  const headers = { 'x-air-trace-id': traceId };
  if (parentSpan) headers['x-air-span-id'] = parentSpan;
  const rec = cap.startHttp({ direction, peer, method: 'GET', path: '/x', headers, ts: T0 + offset });
  rec.setResponse(status, {});
  rec.event.operationKey = op;
  rec.event.decision = decision;
  const ev = await rec.finish();
  ev.endTs = new Date(T0 + offset + dur);
  return ev;
}

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  let server;
  try {
    const store = createStore(client.db(dbName));
    await store.ensureIndexes();
    const ctx = { store };
    ctx.traces = createTraces(ctx);

    const t = 'trace-full';
    const a = await mk('web-a', 'ingress', { from: 'host', to: 'web-a' }, 0, 100, { traceId: t, op: 'GET /page' });
    const aOut = await mk('web-a', 'egress', { from: 'web-a', to: 'web-b' }, 10, 80, { traceId: t, op: 'GET /render' });
    const b = await mk('web-b', 'ingress', { from: 'web-a', to: 'web-b' }, 20, 60, { traceId: t, parentSpan: aOut.spanId, op: 'GET /render' });
    const bOut = await mk('web-b', 'egress', { from: 'web-b', to: 'store-api' }, 30, 40, { traceId: t, op: 'GET /items' });
    const s = await mk('store-api', 'ingress', { from: 'web-b', to: 'store-api' }, 35, 20, { traceId: t, parentSpan: bOut.spanId, op: 'GET /items', decision: 'simulate', status: 201 });
    const t2 = 'trace-missing';
    const a2 = await mk('web-a', 'ingress', { from: 'host', to: 'web-a' }, 1000, 100, { traceId: t2, op: 'GET /page' });
    const b2 = await mk('web-b', 'ingress', { from: 'web-a', to: 'web-b' }, 1020, 60, { traceId: t2, op: 'GET /render', status: 502, decision: 'error' });
    await store.events.insertBatch([a, aOut, b, bOut, s, a2, b2]);

    const app = express();
    app.use('/api/sim/runs', createTracesRouter(ctx));
    app.use(errorMiddleware);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const paths = [`/api/sim/runs/${RUN}/traces/${t}`, `/api/sim/runs/${RUN}/traces/${t2}`, `/api/sim/runs/${RUN}/traces/nope`];
    const responses = {};
    for (const p of paths) {
      const res = await fetch(`${base}${p}`);
      responses[`GET ${p}`] = { status: res.status, body: await res.json() };
      log(res.status, p);
    }
    const out = { _recorded: { at: new Date().toISOString(), runId: RUN, full: t, missing: t2, unknown: 'nope' }, responses };
    writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
    log('wrote', OUT);
  } finally {
    if (server) { server.close(); server.closeAllConnections?.(); }
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
