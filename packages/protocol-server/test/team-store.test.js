import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createTeamStore } from '../server/store/team.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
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
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

test('ensureIndexes creates the documented indexes', async () => {
  const has = async (c, pred) => (await db.collection(c).indexes()).some(pred);
  assert.ok(await has('sim_users', (i) => i.key.email === 1 && i.unique));
  assert.ok(await has('sim_tokens', (i) => i.key.tokenHash === 1 && i.unique));
  assert.ok(await has('sim_images', (i) => i.key['refs.ref'] === 1));
  assert.ok(await has('sim_baseline_revs', (i) => i.key.baselineId === 1 && i.key.revision === 1 && i.unique));
  assert.ok(await has('sim_audit', (i) => i.key.at === 1 && i.expireAfterSeconds === 180 * 24 * 3600));
  await team.ensureIndexes();
});

test('users: admin bootstrap, login, update, list', async () => {
  const a = await team.users.upsertLogin({ email: 'Boss@Example.com', name: 'Boss', picture: 'p', adminEmails: ['boss@example.com'] });
  assert.equal(a.role, 'admin');
  assert.equal(a.email, 'boss@example.com');
  assert.deepEqual(a.quota, {});
  assert.ok(a.lastLoginAt instanceof Date && a.createdAt instanceof Date);
  const m = await team.users.upsertLogin({ email: 'dev@example.com', name: 'Dev', adminEmails: ['boss@example.com'] });
  assert.equal(m.role, 'member');
  // Re-login keeps role/id even if no longer in adminEmails.
  const again = await team.users.upsertLogin({ email: 'boss@example.com', name: 'Boss 2', adminEmails: [] });
  assert.equal(again._id, a._id);
  assert.equal(again.role, 'admin');
  assert.equal(again.name, 'Boss 2');
  assert.equal((await team.users.get(m._id)).email, 'dev@example.com');
  assert.equal((await team.users.getByEmail('DEV@example.com'))._id, m._id);
  assert.equal(await team.users.get('nope'), null);
  const upd = await team.users.update(m._id, { role: 'admin', quota: { maxRuns: 5 } });
  assert.equal(upd.role, 'admin');
  assert.equal(upd.quota.maxRuns, 5);
  const upd2 = await team.users.update(m._id, { quota: { maxRuns: 0 } });
  assert.equal(upd2.quota.maxRuns, 0);
  assert.equal(upd2.role, 'admin');
  assert.equal(await team.users.update('nope', { role: 'member' }), null);
  assert.equal((await team.users.list()).length, 2);
});

test('tokens: hashing, expiry, revocation, lastUsedAt', async () => {
  const { doc, token } = await team.tokens.create({ userId: 'u1', name: 'ci', expiresAt: new Date(Date.now() + 60000) });
  assert.match(token, /^airsim_pat_[A-Za-z0-9_-]{43}$/);
  assert.equal(doc.tokenHash, createHash('sha256').update(token).digest('hex'));
  const stored = await db.collection('sim_tokens').findOne({ _id: doc._id });
  assert.ok(!JSON.stringify(stored).includes(token));
  assert.equal(stored.lastUsedAt, null);
  const found = await team.tokens.findActive(token);
  assert.equal(found._id, doc._id);
  assert.ok(found.lastUsedAt instanceof Date);
  assert.ok((await db.collection('sim_tokens').findOne({ _id: doc._id })).lastUsedAt instanceof Date);
  assert.equal(await team.tokens.findActive(token + 'x'), null);
  assert.equal(await team.tokens.findActive(''), null);

  const expired = await team.tokens.create({ userId: 'u1', name: 'old', expiresAt: new Date(Date.now() - 1000) });
  assert.equal(await team.tokens.findActive(expired.token), null);

  assert.equal(await team.tokens.revoke(doc._id, 'other'), false);
  assert.equal(await team.tokens.revoke(doc._id, 'u1'), true);
  assert.equal(await team.tokens.revoke(doc._id, 'u1'), false);
  assert.equal(await team.tokens.findActive(token), null);
  const list = await team.tokens.listByUser('u1');
  assert.equal(list.length, 2);
  assert.ok(list.find((t) => t._id === doc._id).revokedAt instanceof Date);
  assert.deepEqual(await team.tokens.listByUser('nobody'), []);
});

test('images: upsert, get, getByRef, list, ref moves with tagHistory, removeRef', async () => {
  const A = 'sha256:' + 'a'.repeat(64);
  const B = 'sha256:' + 'b'.repeat(64);
  const up = await team.images.upsert({ _id: A, sizeBytes: 10, platform: 'linux/amd64', uploadedBy: 'x@y', uploadedAt: new Date(), metadata: {} });
  assert.deepEqual(up.refs, []);
  assert.deepEqual(up.tagHistory, []);
  await team.images.upsert({ _id: B, sizeBytes: 20, platform: 'linux/amd64', uploadedAt: new Date() });
  assert.equal((await team.images.get(A)).sizeBytes, 10);
  assert.equal(await team.images.get('sha256:zzz'), null);

  assert.deepEqual(await team.images.addRef(A, { ref: 'aircode/store-api:1.0.0', taggedBy: 'x@y' }), { previousId: null });
  await team.images.addRef(A, { ref: 'aircode/store-api:latest', taggedBy: 'x@y' });
  assert.equal((await team.images.getByRef('aircode/store-api:latest'))._id, A);
  assert.equal((await team.images.get(A)).tagHistory.length, 0);

  // re-tag same image: no duplicates
  assert.deepEqual(await team.images.addRef(A, { ref: 'aircode/store-api:latest', taggedBy: 'x@y' }), { previousId: null });
  assert.equal((await team.images.get(A)).refs.filter((r) => r.ref === 'aircode/store-api:latest').length, 1);

  const moved = await team.images.addRef(B, { ref: 'aircode/store-api:latest', taggedBy: 'z@y' });
  assert.deepEqual(moved, { previousId: A });
  const a = await team.images.get(A);
  const b = await team.images.get(B);
  assert.deepEqual(a.refs.map((r) => r.ref), ['aircode/store-api:1.0.0']);
  assert.deepEqual(b.refs.map((r) => r.ref), ['aircode/store-api:latest']);
  assert.equal(b.refs[0].taggedBy, 'z@y');
  assert.equal(b.tagHistory.length, 1);
  assert.equal(b.tagHistory[0].previousId, A);
  assert.equal(b.tagHistory[0].ref, 'aircode/store-api:latest');
  assert.equal(b.tagHistory[0].by, 'z@y');
  assert.ok(b.tagHistory[0].at instanceof Date);
  assert.equal((await team.images.getByRef('aircode/store-api:latest'))._id, B);

  assert.equal((await team.images.list({})).length, 2);
  assert.deepEqual((await team.images.list({ q: '1.0.0' })).map((i) => i._id), [A]);
  assert.deepEqual(await team.images.list({ q: 'nomatch' }), []);

  assert.equal(await team.images.removeRef('aircode/store-api:latest'), true);
  assert.equal(await team.images.removeRef('aircode/store-api:latest'), false);
  assert.equal(await team.images.getByRef('aircode/store-api:latest'), null);

  // upsert preserves refs when not supplied
  await team.images.upsert({ _id: A, lastUsedAt: new Date() });
  const a2 = await team.images.get(A);
  assert.equal(a2.refs.length, 1);
  assert.ok(a2.lastUsedAt instanceof Date);
  assert.equal(a2.sizeBytes, 10);
});

test('repos: owners, set, claim', async () => {
  assert.deepEqual(await team.repos.getOwners('aircode/x'), []);
  assert.deepEqual(await team.repos.claim('aircode/x', 'A@x.com'), ['a@x.com']);
  assert.deepEqual(await team.repos.claim('aircode/x', 'b@x.com'), ['a@x.com']);
  await team.repos.setOwners('aircode/x', ['a@x.com', 'b@x.com']);
  assert.deepEqual(await team.repos.getOwners('aircode/x'), ['a@x.com', 'b@x.com']);
  await team.repos.setOwners('aircode/x', []);
  assert.deepEqual(await team.repos.claim('aircode/x', 'c@x.com'), ['c@x.com']);
});

test('baselines: CRUD and revisions', async () => {
  const b = await team.baselines.create({ name: 'stable', description: 'd', maintainers: ['a@x.com'], createdBy: 'a@x.com' });
  assert.equal(b._id, 'stable');
  assert.equal(b.latestRevision, 0);
  await assert.rejects(team.baselines.create({ name: 'stable', createdBy: 'a' }));
  assert.equal(await team.baselines.getRevision('stable'), null);

  assert.deepEqual(await team.baselines.addRevision('stable', { config: 'v1', note: 'n1', author: 'a@x.com', imageIds: { r: 'sha256:1' } }), { revision: 1 });
  assert.deepEqual(await team.baselines.addRevision('stable', { config: 'v2', note: 'n2', author: 'a@x.com', imageIds: {} }), { revision: 2 });
  const [r3, r4] = await Promise.all([
    team.baselines.addRevision('stable', { config: 'v3', author: 'a' }),
    team.baselines.addRevision('stable', { config: 'v4', author: 'a' }),
  ]);
  assert.deepEqual([r3.revision, r4.revision].sort(), [3, 4]);
  assert.equal((await team.baselines.get('stable')).latestRevision, 4);
  assert.equal((await team.baselines.getRevision('stable')).revision, 4);
  const r1 = await team.baselines.getRevision('stable', 1);
  assert.equal(r1.config, 'v1');
  assert.equal(r1.note, 'n1');
  assert.deepEqual(r1.imageIds, { r: 'sha256:1' });
  assert.equal(r1.baselineId, 'stable');
  assert.equal(await team.baselines.getRevision('stable', 99), null);
  await assert.rejects(team.baselines.addRevision('missing', { config: 'x' }));

  const u = await team.baselines.update('stable', { description: 'new', maintainers: ['a@x.com', 'b@x.com'] });
  assert.equal(u.description, 'new');
  assert.equal(u.maintainers.length, 2);
  assert.equal(u.latestRevision, 4);
  assert.equal(await team.baselines.update('missing', { description: 'x' }), null);

  await team.baselines.create({ name: 'alpha', createdBy: 'a' });
  assert.deepEqual((await team.baselines.list()).map((x) => x._id), ['alpha', 'stable']);
  assert.equal(await team.baselines.delete('stable'), true);
  assert.equal(await team.baselines.delete('stable'), false);
  assert.equal(await team.baselines.get('stable'), null);
  assert.equal(await team.baselines.getRevision('stable', 1), null);
});

test('baselines: setNotify merges notify fields and reports missing baselines', async () => {
  await team.baselines.create({ name: 'notified', maintainers: ['a@x.com'], createdBy: 'a@x.com' });
  const before = (await team.baselines.get('notified')).updatedAt;
  await new Promise((r) => setTimeout(r, 5));

  const set = await team.baselines.setNotify('notified', { slack: { webhook: 'enc:v1:abc' } });
  assert.equal(set._id, 'notified');
  assert.deepEqual(set.notify, { slack: { webhook: 'enc:v1:abc' } });
  assert.ok(set.updatedAt > before, 'updatedAt moves');
  assert.deepEqual(set.maintainers, ['a@x.com'], 'other fields kept');

  // Fields not named are kept (field-wise merge, not a replacement of notify).
  await db.collection('sim_baselines').updateOne({ _id: 'notified' }, { $set: { 'notify.slack.channel': '#ops' } });
  const cleared = await team.baselines.setNotify('notified', { slack: { webhook: null } });
  assert.deepEqual(cleared.notify, { slack: { webhook: null, channel: '#ops' } });

  const raw = await db.collection('sim_baselines').findOne({ _id: 'notified' });
  assert.equal(raw.notify.slack.webhook, null);
  assert.equal(raw.notify.slack.channel, '#ops');

  assert.equal(await team.baselines.setNotify('missing', { slack: { webhook: 'x' } }), null);
  assert.equal(await team.baselines.get('missing'), null, 'no upsert');
  await team.baselines.delete('notified');
});

test('audit: record and list filters, newest first', async () => {
  const t0 = new Date();
  await team.audit.record({ actor: { userId: 'u1', email: 'a@x.com' }, action: 'login', target: { kind: 'user', id: 'u1' }, ip: '1.1.1.1' });
  await new Promise((r) => setTimeout(r, 15));
  await team.audit.record({ actor: { userId: 'u2', email: 'b@x.com' }, action: 'run.create', target: { kind: 'run', id: 'r1' }, detail: { n: 1 }, ip: '2.2.2.2' });
  await new Promise((r) => setTimeout(r, 15));
  await team.audit.record({ actor: { userId: 'u1', email: 'a@x.com' }, action: 'run.stop', target: { kind: 'run', id: 'r1' } });
  const t1 = new Date();

  const all = await team.audit.list({});
  assert.deepEqual(all.map((e) => e.action), ['run.stop', 'run.create', 'login']);
  assert.ok(all[0].at instanceof Date);
  assert.equal(all[1].detail.n, 1);
  assert.equal(all[1].ip, '2.2.2.2');
  assert.equal((await team.audit.list({ actor: 'u1' })).length, 2);
  assert.equal((await team.audit.list({ actor: 'b@x.com' })).length, 1);
  assert.equal((await team.audit.list({ action: 'run.create' })).length, 1);
  assert.equal((await team.audit.list({ actor: 'u1', action: 'login' })).length, 1);
  assert.equal((await team.audit.list({ limit: 2 })).length, 2);
  assert.equal((await team.audit.list({ from: t0, to: t1 })).length, 3);
  assert.equal((await team.audit.list({ from: new Date(t1.getTime() + 1000) })).length, 0);
  assert.equal((await team.audit.list({ to: new Date(t0.getTime() - 1000) })).length, 0);
  assert.equal((await team.audit.list({ from: t0.toISOString() })).length, 3);
});
