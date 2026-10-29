import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoClient } from 'mongodb';
import { startServer } from '../server/index.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${crypto.randomBytes(5).toString('hex')}`;
let srv;

before(async () => {
  srv = await startServer({ port: 0, ingestPort: 0, host: '127.0.0.1', ingestHost: '127.0.0.1', mongoUri: uri, designerMongoUri: uri, dbName });
});

after(async () => {
  await srv?.close();
  const c = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await c.db(dbName).dropDatabase();
  } finally {
    await c.close();
  }
});

test('health reports mongo ok', async () => {
  const res = await fetch(`${srv.adminUrl}/api/sim/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.mongo, 'ok');
  assert.ok(['ok', 'error', 'unknown'].includes(body.docker));
});

test('unknown /api path returns 404 JSON', async () => {
  const res = await fetch(`${srv.adminUrl}/api/nope`);
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type'), /json/);
  assert.equal((await res.json()).code, 'not_found');
});

test('ingest app answers 404 JSON for unknown paths', async () => {
  const res = await fetch(`${srv.ingestUrl}/nope`);
  assert.equal(res.status, 404);
  assert.match(res.headers.get('content-type'), /json/);
});

test('pauseIngest / resumeIngest', async () => {
  await srv.pauseIngest();
  await assert.rejects(fetch(`${srv.ingestUrl}/nope`));
  await srv.resumeIngest();
  const res = await fetch(`${srv.ingestUrl}/nope`);
  assert.equal(res.status, 404);
});
