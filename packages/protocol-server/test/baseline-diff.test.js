// Tests for baseline revision list and line diff (M3 §S15) against the test MongoDB.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createTeamStore } from '../server/store/team.js';
import { createAdminApp } from '../server/app.js';
import { createAuth } from '../server/auth/index.js';
import { createBaselines, diffLines } from '../server/baselines/index.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;

let client;
let db;
let server;
let base;
let tokens;

const yamlWith = (tag, secret) => `apiVersion: airsim/v1
name: diff-bl
services:
  - id: api
    image: aircode/api:${tag}
    env:
      REGION: kr
    secretEnv:
      DB_PASSWORD: ${secret}
    serves:
      - protocol: http
        port: 8080
`;

async function call(who, path) {
  const res = await fetch(`${base}/api/sim/baselines${path}`, { headers: { authorization: `Bearer ${tokens[who]}` } });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  const team = createTeamStore(db);
  await team.ensureIndexes();
  const ctx = {
    db,
    team,
    clientDist: '/nonexistent',
    config: { authMode: 'google', publicUrl: 'https://sim.test', sessionSecret: 'x', authAllowedDomains: ['example.com'], oidcClientId: 'cid' },
    docker: { async imageInspect() { return null; } },
    store: { runs: { async list() { return { items: [], nextCursor: null }; } } },
  };
  ctx.auth = createAuth(ctx);
  ctx.baselines = createBaselines(ctx);
  tokens = {};
  for (const [who, email] of [['admin', 'boss@example.com'], ['alice', 'alice@example.com'], ['bob', 'bob@example.com']]) {
    const u = await team.users.upsertLogin({ email, name: who, adminEmails: ['boss@example.com'] });
    const { token } = await team.tokens.create({ userId: u._id, name: 't', expiresAt: new Date(Date.now() + 3600e3) });
    tokens[who] = token;
  }
  const bl = ctx.baselines;
  await bl.create({ name: 'diff-bl', config: yamlWith('1.0.0', 'pw-one'), note: 'first' }, { email: 'alice@example.com' });
  await bl.save('diff-bl', { config: yamlWith('1.1.0', 'pw-two'), note: 'bump' }, { email: 'alice@example.com' });
  server = await new Promise((resolve) => {
    const s = createAdminApp(ctx).listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
  }
  if (db) await db.dropDatabase().catch(() => {});
  if (client) await client.close();
});

test('diffLines produces LCS line diff', () => {
  assert.deepEqual(diffLines('a\nb\nc\n', 'a\nb\nc\n'), [
    { op: ' ', text: 'a' }, { op: ' ', text: 'b' }, { op: ' ', text: 'c' },
  ]);
  assert.deepEqual(diffLines('a\nb\nc', 'a\nx\nc\nd'), [
    { op: ' ', text: 'a' }, { op: '-', text: 'b' }, { op: '+', text: 'x' }, { op: ' ', text: 'c' }, { op: '+', text: 'd' },
  ]);
  assert.deepEqual(diffLines('', 'a'), [{ op: '+', text: 'a' }]);
  assert.deepEqual(diffLines('a', ''), [{ op: '-', text: 'a' }]);
});

test('GET revisions lists revision metadata', async () => {
  const r = await call('bob', '/diff-bl/revisions');
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items.map((i) => [i.revision, i.note, i.author]), [
    [1, 'first', 'alice@example.com'],
    [2, 'bump', 'alice@example.com'],
  ]);
  assert.ok(r.body.items[0].createdAt);
  assert.equal('config' in r.body.items[0], false);
  assert.equal((await call('bob', '/nope/revisions')).status, 404);
});

test('GET diff returns line ops for maintainers', async () => {
  const r = await call('alice', '/diff-bl/diff?from=1&to=2');
  assert.equal(r.status, 200);
  assert.equal(r.body.from, 1);
  assert.equal(r.body.to, 2);
  const minus = r.body.lines.filter((l) => l.op === '-').map((l) => l.text.trim());
  const plus = r.body.lines.filter((l) => l.op === '+').map((l) => l.text.trim());
  assert.ok(minus.includes('image: aircode/api:1.0.0'));
  assert.ok(plus.includes('image: aircode/api:1.1.0'));
  assert.ok(plus.includes('DB_PASSWORD: pw-two'));
  assert.ok(r.body.lines.some((l) => l.op === ' ' && l.text.trim() === 'REGION: kr'));
});

test('diff masks secret values for non-maintainers', async () => {
  const r = await call('bob', '/diff-bl/diff?from=1&to=2');
  assert.equal(r.status, 200);
  const all = JSON.stringify(r.body);
  assert.ok(!all.includes('pw-one') && !all.includes('pw-two'), all);
  assert.ok(r.body.lines.some((l) => l.text.includes('aircode/api:1.1.0')));
  const admin = await call('admin', '/diff-bl/diff?from=1&to=2');
  assert.ok(JSON.stringify(admin.body).includes('pw-two'));
});

test('diff validates parameters and revisions', async () => {
  assert.equal((await call('bob', '/diff-bl/diff')).status, 400);
  assert.equal((await call('bob', '/diff-bl/diff?from=a&to=2')).status, 400);
  assert.equal((await call('bob', '/diff-bl/diff?from=1&to=9')).status, 404);
  assert.equal((await call('bob', '/nope/diff?from=1&to=2')).status, 404);
});
