import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { createCatalog } from '../server/catalog/index.js';
import { seedDesignerDb, randomDbName } from './helpers/designer-fixtures.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = randomDbName();
let client;
let catalog;

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  await seedDesignerDb(client.db(dbName));
  catalog = createCatalog(client.db(dbName));
});

after(async () => {
  try {
    await client?.db(dbName).dropDatabase();
  } finally {
    await client?.close();
  }
});

test('listProtocols returns all protocols', async () => {
  const list = await catalog.listProtocols();
  assert.equal(list.length, 3);
});

test('resolveProtocol by name is case-insensitive and by id works', async () => {
  const a = await catalog.resolveProtocol('online STORE api');
  assert.equal(a.name, 'Online Store API');
  const b = await catalog.resolveProtocol(a._id);
  assert.equal(b._id, a._id);
});

test('listVersions is sorted by semver descending', async () => {
  const v = await catalog.listVersions('Online Store API');
  assert.deepEqual(v.map((x) => x.version), ['2.0.0', '1.1.0', '1.0.0']);
  assert.deepEqual(await catalog.releasedVersionStrings(v.length && (await catalog.resolveProtocol('Online Store API'))._id), ['2.0.0', '1.1.0', '1.0.0']);
});

test('getVersion supports exact and latest, with specHash', async () => {
  const latest = await catalog.getVersion('Online Store API', 'latest');
  assert.equal(latest.version, '2.0.0');
  assert.match(latest.specHash, /^[0-9a-f]{64}$/);
  const exact = await catalog.getVersion('online store api', '1.1.0');
  assert.equal(exact.version, '1.1.0');
  assert.equal(exact.type, 'rest');
  assert.ok(exact.spec && exact.versionDocId);
});

test('diff 1.1.0 -> 2.0.0 contains removed DELETE /products/{productId}', async () => {
  const d = await catalog.diff('Online Store API', '1.1.0', '2.0.0');
  assert.ok(d.summary.removed >= 1);
  assert.ok(d.changes.some((c) => c.kind === 'removed' && JSON.stringify(c).includes('DELETE /products/{productId}')));
});

test('errors: 404 not found and version not found', async () => {
  await assert.rejects(catalog.resolveProtocol('nope'), { status: 404, code: 'protocol-not-found' });
  await assert.rejects(catalog.getVersion('Online Store API', '9.9.9'), { status: 404 });
});

test('errors: 409 ambiguous name', async () => {
  const db = client.db(dbName);
  await db.collection('protocols').insertOne({ _id: 'dup-1', name: 'Wallet Ledger Dup', type: 'rest', version: '1.0.0', description: '', spec: {} });
  await db.collection('protocols').insertOne({ _id: 'dup-2', name: 'wallet ledger dup', type: 'rest', version: '1.0.0', description: '', spec: {} });
  await assert.rejects(catalog.resolveProtocol('WALLET LEDGER DUP'), { status: 409, code: 'ambiguous-protocol' });
});
