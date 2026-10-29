#!/usr/bin/env node
// Records the real responses rendered by logs-m3.test.js (FR-8.5 P1, §S1): full-body references, sampled-out bodies,
// TCP payload with chunks, and the body download route.
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-logs-m3.mjs
//
// Events are built with the real proxy capture module (full-body spill, bodySampleRate, tcp payload), sent through the
// real proxy ingest client to the real ingest app (event + body PUT), and read back from the real events/bodies routers.
// Output fixtures/logs-m3.json: { _recorded, responses: { "<path>": body | { status, headers, bodyBase64 } } }.
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../../server/store/index.js';
import { createIngestApp } from '../../server/app.js';
import { createIngest } from '../../server/ingest/index.js';
import { createBodies } from '../../server/bodies/index.js';
import { createBodiesRouter } from '../../server/routes/bodies.js';
import { createEventsRouter } from '../../server/routes/events.js';
import { errorMiddleware } from '../../server/errors.js';
import { createIngestClient } from '../../../proxy/src/ingest-client.js';
import { createCapture } from '../../../proxy/src/capture.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/logs-m3.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-logs-m3]', ...a);
const RUN = 'r-20261029-logsm3';
const SVC = 'gw';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const bigJson = (n) => Buffer.from(JSON.stringify({ items: Array.from({ length: n }, (_, i) => ({ i, name: `item-${i}` })) }));

async function httpEvent(capCfg, { path: p, res }) {
  const cap = createCapture({ revision: 1, capture: capCfg }, { serviceId: SVC, runId: RUN, bodyDir: BODY_DIR });
  const rec = cap.startHttp({ direction: 'ingress', peer: { from: 'driver', to: SVC }, method: 'POST', path: p, headers: { 'content-type': 'application/json' } });
  rec.setRequestBody(Buffer.from('{"query":"all"}'));
  rec.setResponse(200, { 'content-type': 'application/json' });
  rec.addResponseChunk(res);
  rec.event.operationKey = `POST ${p}`;
  rec.event.decision = 'passthrough';
  return rec.finish();
}

async function tcpEvent(max) {
  const cap = createCapture({ revision: 1 }, { serviceId: SVC, runId: RUN, bodyDir: BODY_DIR });
  const rec = cap.tcpOpen({ direction: 'ingress', peer: { from: 'driver', to: SVC }, operationKey: 'tcp:6379', payload: { enabled: true, max } });
  rec.payloadAdd('in', Buffer.from('*2\r\n$3\r\nGET\r\n$5\r\nhello\r\n'));
  await sleep(15);
  rec.payloadAdd('out', Buffer.concat([Buffer.from('$5\r\nworld\r\n'), Buffer.from([0x00, 0x01, 0x7f, 0x80, 0xff, 0x0a])]));
  await sleep(15);
  rec.payloadAdd('in', Buffer.from('*1\r\n$4\r\nPING\r\n'));
  rec.addBytes(46, 22);
  await rec.finishPayload();
  return rec.close('end', { bytesIn: 46, bytesOut: 22 });
}

let BODY_DIR;

async function main() {
  BODY_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'airsim-logsm3-'));
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  const servers = [];
  let ic;
  try {
    const db = client.db(dbName);
    const store = createStore(db);
    await store.ensureIndexes();
    const ctx = { config: { ingestHost: '127.0.0.1', subnetPool: '10.231.0.0/16' }, db, store, hub: { publish() {} }, log: {} };
    ctx.ingest = createIngest(ctx);
    ctx.bodies = createBodies(ctx);
    await store.runs.create({ _id: RUN, status: 'running' });
    await store.services.upsert(RUN, SVC, {});
    const token = await ctx.ingest.issueToken(RUN, SVC);

    const ingestServer = createIngestApp(ctx).listen(0, '127.0.0.1');
    await new Promise((r) => ingestServer.once('listening', r));
    servers.push(ingestServer);
    const app = express();
    app.use('/api/sim/runs', createBodiesRouter(ctx));
    app.use('/api/sim/runs', createEventsRouter(ctx));
    app.use(errorMiddleware);
    const adminServer = app.listen(0, '127.0.0.1');
    await new Promise((r) => adminServer.once('listening', r));
    servers.push(adminServer);
    const base = `http://127.0.0.1:${adminServer.address().port}`;
    ic = createIngestClient({ ingestUrl: `http://127.0.0.1:${ingestServer.address().port}`, token }, { flushIntervalMs: 10, minBackoffMs: 10, maxBackoffMs: 50, bodyMaxAttempts: 3 });

    const full = await httpEvent({ maxBodyBytes: 256, fullBody: true }, { path: '/search', res: bigJson(300) });
    const pendingSrc = await httpEvent({ maxBodyBytes: 256, fullBody: true }, { path: '/pending', res: bigJson(300) });
    const pending = { ...pendingSrc }; // enumerable copy: the upload descriptors (symbol) are not enqueued
    const sampled = await httpEvent({ bodySampleRate: 0 }, { path: '/sampled', res: bigJson(40) });
    const dropped = await httpEvent({ maxBodyBytes: 256, fullBody: true, fullBodyMaxBytes: 1000 }, { path: '/dropped', res: bigJson(300) });
    const tcpFull = await tcpEvent(4096);
    const tcpTrunc = await tcpEvent(30);
    const tcpPendingSrc = await tcpEvent(4096);
    const tcpPending = { ...tcpPendingSrc };

    for (const e of [full, pending, sampled, dropped, tcpFull, tcpTrunc, tcpPending]) ic.enqueue(e);
    await ic.flush();
    const uploaded = (e) => {
      const refs = e.kind === 'tcp' ? [e.tcp.payload.in, e.tcp.payload.out] : [e.response.bodyRef];
      return refs.every((r) => r?.fileId);
    };
    for (const id of [full._id, tcpFull._id, tcpTrunc._id]) {
      for (let i = 0; i < 200 && !uploaded(await store.events.get(id)); i += 1) await sleep(25);
    }

    const responses = {};
    const get = async (p, binary = false) => {
      const res = await fetch(`${base}${p}`);
      if (binary) {
        responses[p] = {
          status: res.status,
          headers: Object.fromEntries(['content-type', 'x-air-sha256', 'x-air-chunks'].map((h) => [h, res.headers.get(h)]).filter(([, v]) => v)),
          bodyBase64: Buffer.from(await res.arrayBuffer()).toString('base64'),
        };
      } else {
        responses[p] = await res.json();
      }
      log(res.status, p);
    };
    const ev = `/api/sim/runs/${RUN}/events`;
    await get(`${ev}?limit=100`);
    for (const e of [full, pending, sampled, dropped, tcpFull, tcpTrunc, tcpPending]) await get(`${ev}/${e._id}`);
    for (const id of [tcpFull._id, tcpTrunc._id]) {
      await get(`${ev}/${id}/body/tcp-in`, true);
      await get(`${ev}/${id}/body/tcp-out`, true);
    }

    const out = {
      _recorded: {
        at: new Date().toISOString(),
        runId: RUN,
        ids: { full: full._id, pending: pending._id, sampled: sampled._id, dropped: dropped._id, tcpFull: tcpFull._id, tcpTrunc: tcpTrunc._id, tcpPending: tcpPending._id },
      },
      responses,
    };
    fs.writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
    log('wrote', OUT);
  } finally {
    await ic?.close().catch(() => {});
    for (const s of servers) {
      s.closeAllConnections?.();
      await new Promise((r) => s.close(r));
    }
    fs.rmSync(BODY_DIR, { recursive: true, force: true });
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
