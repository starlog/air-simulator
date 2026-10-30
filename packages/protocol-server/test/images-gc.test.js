import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { MongoClient } from 'mongodb';
import { createTeamStore } from '../server/store/team.js';
import { createImageGc } from '../server/images/gc.js';
import { createImages } from '../server/images/index.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const DAY = 86400000;
const ago = (days) => new Date(Date.now() - days * DAY);

let client;
let db;
let team;

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  team = createTeamStore(db);
  await team.ensureIndexes();
});

after(async () => {
  await db?.dropDatabase();
  await client?.close();
});

beforeEach(async () => {
  for (const c of ['sim_images', 'sim_baselines', 'sim_baseline_revisions', 'sim_audit']) {
    await db.collection(c).deleteMany({}).catch(() => {});
  }
  for (const c of await db.listCollections().toArray()) await db.collection(c.name).deleteMany({});
});

function fakeDocker() {
  const removed = [];
  return { removed, async removeImage(ref) { removed.push(ref); return true; } };
}

async function seed(id, ref, { size = 100, lastUsedAt = null, uploadedAt = ago(30) } = {}) {
  await team.images.upsert({ _id: id, sizeBytes: size, uploadedAt, lastUsedAt });
  await team.images.addRef(id, { ref, taggedBy: 'a@b.c' });
}

function mk(over = {}, cfg = {}) {
  const ctx = {
    team,
    docker: fakeDocker(),
    store: { runs: { async list() { return { items: [], nextCursor: null }; } } },
    config: { authMode: 'google', imageGcDays: 14, imageStorageQuota: 1000, ...cfg },
    log: { warn() {}, info() {}, error() {} },
    ...over,
  };
  ctx.imageGc = createImageGc(ctx);
  return ctx;
}

test('markUsed sets lastUsedAt only for registered images', async () => {
  await seed('sha256:a', 'r/a:1');
  const ctx = mk();
  await ctx.imageGc.markUsed('sha256:a');
  await ctx.imageGc.markUsed('sha256:unknown');
  assert.ok(Date.now() - (await team.images.get('sha256:a')).lastUsedAt.getTime() < 5000);
  assert.equal(await team.images.get('sha256:unknown'), null);
});

test('runOnce removes 14-day unused registered images, keeps recent, baseline-referenced and unregistered', async () => {
  await seed('sha256:old', 'r/old:1');
  await seed('sha256:recent', 'r/recent:1', { lastUsedAt: ago(2) });
  await seed('sha256:base', 'r/base:1');
  await seed('sha256:run', 'r/run:1');
  await team.baselines.create({ name: 'bl', description: '', maintainers: [], createdBy: null });
  await team.baselines.addRevision('bl', { config: {}, note: '', author: 'x', imageIds: { 'r/base:1': 'sha256:base' } });
  const ctx = mk({
    store: { runs: { async list() { return { items: [{ _id: 'r1', status: 'running', config: { services: [{ image: 'r/run:1' }] } }], nextCursor: null }; } } },
  });
  const res = await ctx.imageGc.runOnce();
  assert.deepEqual(res.removed, ['sha256:old']);
  assert.deepEqual(ctx.docker.removed, ['r/old:1', 'sha256:old']);
  const kept = (await team.images.list()).filter((d) => d.refs.length).map((d) => d._id).sort();
  assert.deepEqual(kept, ['sha256:base', 'sha256:recent', 'sha256:run']);
  const audit = await team.audit.list({ action: 'image.gc' });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].target.imageId, 'sha256:old');
  // A second run has nothing left to do and never touches docker for unregistered images.
  assert.deepEqual((await ctx.imageGc.runOnce()).removed, []);
});

test('imageGcDays 0 removes every unused unreferenced image; a negative value keeps the 14-day default', async () => {
  await seed('sha256:z1', 'r/z1:1', { lastUsedAt: ago(0.01) });
  await seed('sha256:z2', 'r/z2:1', { lastUsedAt: ago(2) });
  const neg = mk({}, { imageGcDays: -1 });
  assert.deepEqual((await neg.imageGc.runOnce()).removed.filter((id) => id.startsWith('sha256:z')), []);
  const zero = mk({}, { imageGcDays: 0 });
  assert.deepEqual((await zero.imageGc.runOnce()).removed.filter((id) => id.startsWith('sha256:z')).sort(), ['sha256:z1', 'sha256:z2']);
});

test('ensureQuota evicts the oldest unused images then answers 413', async () => {
  await seed('sha256:o1', 'r/o1:1', { size: 400, uploadedAt: ago(5) });
  await seed('sha256:o2', 'r/o2:1', { size: 400, uploadedAt: ago(3) });
  await seed('sha256:held', 'r/held:1', { size: 100, uploadedAt: ago(9) });
  await team.baselines.create({ name: 'bl', description: '', maintainers: [], createdBy: null });
  await team.baselines.addRevision('bl', { config: {}, note: '', author: 'x', imageIds: { 'r/held:1': 'sha256:held' } });
  const ctx = mk();
  await ctx.imageGc.ensureQuota(300); // 900 + 300 > 1000: evicts o1 (oldest) only
  assert.deepEqual(ctx.docker.removed, ['r/o1:1', 'sha256:o1']);
  await assert.rejects(ctx.imageGc.ensureQuota(950), (err) => {
    assert.equal(err.status, 413);
    assert.equal(err.code, 'storage-quota-exceeded');
    assert.equal(err.details.quota, 1000);
    assert.equal(err.details.used, 100);
    return true;
  });
  const actions = (await team.audit.list({ action: 'image.gc' })).map((a) => a.target.imageId).sort();
  assert.deepEqual(actions, ['sha256:o1', 'sha256:o2']);
});

test('push-time quota check: upload answers 413 before loading', async () => {
  await seed('sha256:held', 'r/held:1', { size: 900 });
  await team.baselines.create({ name: 'bl', description: '', maintainers: [], createdBy: null });
  await team.baselines.addRevision('bl', { config: {}, note: '', author: 'x', imageIds: { 'r/held:1': 'sha256:held' } });
  const ctx = mk({}, { immutableReleaseTags: true, maxImageUpload: 1 << 20 });
  ctx.docker.loadImage = async () => { throw new Error('must not load'); };
  ctx.images = createImages(ctx);
  const user = { id: 'u', email: 'a@b.c', role: 'admin' };
  await assert.rejects(
    ctx.images.upload({ stream: Readable.from([Buffer.alloc(500, 1)]), tags: 'r/new:1', user }),
    (err) => err.status === 413 && err.code === 'storage-quota-exceeded',
  );
});

test('local mode disables GC and quota', async () => {
  await seed('sha256:old', 'r/old:1');
  const ctx = mk({}, { authMode: 'none', imageStorageQuota: 1 });
  assert.deepEqual((await ctx.imageGc.runOnce()).removed, []);
  await ctx.imageGc.ensureQuota(10 ** 9);
  await ctx.imageGc.markUsed('sha256:old');
  await ctx.imageGc.start();
  await ctx.imageGc.stop();
  assert.deepEqual(ctx.docker.removed, []);
  assert.equal((await team.images.get('sha256:old')).lastUsedAt, null);
});
