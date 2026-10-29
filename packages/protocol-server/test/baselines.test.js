// Contract tests for server baselines (routes + resolveRunConfig) with a fake docker.imageInspect.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import YAML from 'yaml';
import { createTeamStore } from '../server/store/team.js';
import { createAdminApp } from '../server/app.js';
import { createAuth } from '../server/auth/index.js';
import { createBaselines, parseBaselineRef, validateTemplate } from '../server/baselines/index.js';

const uri = process.env.MONGODB_URI || 'mongodb://localhost:27017';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;

let client;
let db;
let team;
let ctx;
let server;
let base;
let tokens;
const images = new Map();
let activeRuns = [];

const STORE_YAML = `apiVersion: airsim/v1
name: store-v2
services:
  - id: store
    image: aircode/store-api:\${STORE_TAG:-3.4.1}
    env:
      REGION: \${REGION:-kr}
    serves:
      - protocol: http
        port: 8080
  - id: cart
    image: aircode/cart:1.0.0
    serves:
      - protocol: http
        port: 9090
`;

function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
}

async function call(who, method, path, body) {
  const headers = { authorization: `Bearer ${tokens[who]}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}/api/sim/baselines${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  team = createTeamStore(db);
  await team.ensureIndexes();
  images.set('aircode/store-api:3.4.1', 'sha256:aaa341');
  images.set('aircode/store-api:3.5.0', 'sha256:aaa350');
  images.set('aircode/cart:1.0.0', 'sha256:ccc100');
  ctx = {
    db,
    team,
    clientDist: '/nonexistent',
    config: {
      authMode: 'google',
      publicUrl: 'https://sim.test',
      sessionSecret: 'x',
      authAllowedDomains: ['example.com'],
      oidcClientId: 'cid',
    },
    docker: {
      async imageInspect(ref) {
        return images.has(ref) ? { Id: images.get(ref) } : null;
      },
    },
    store: {
      runs: {
        async list({ status } = {}) {
          const st = Array.isArray(status) ? status : status ? [status] : null;
          return { items: activeRuns.filter((r) => !st || st.includes(r.status)), nextCursor: null };
        },
      },
    },
  };
  ctx.auth = createAuth(ctx);
  ctx.baselines = createBaselines(ctx);
  tokens = {};
  for (const [who, email] of [['admin', 'boss@example.com'], ['alice', 'alice@example.com'], ['bob', 'bob@example.com']]) {
    const u = await team.users.upsertLogin({ email, name: who, adminEmails: ['boss@example.com'] });
    const { token } = await team.tokens.create({ userId: u._id, name: 't', expiresAt: new Date(Date.now() + 3600e3) });
    tokens[who] = token;
  }
  server = await listen(createAdminApp(ctx));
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

test('parseBaselineRef handles name, name@rev and baseline: prefix', () => {
  assert.deepEqual(parseBaselineRef('store-v2'), { name: 'store-v2', revision: undefined });
  assert.deepEqual(parseBaselineRef('store-v2@3'), { name: 'store-v2', revision: 3 });
  assert.deepEqual(parseBaselineRef('baseline:store-v2@2'), { name: 'store-v2', revision: 2 });
  assert.throws(() => parseBaselineRef('store-v2@x'), (e) => e.code === 'invalid-baseline-ref');
  assert.throws(() => parseBaselineRef('../etc'), (e) => e.code === 'invalid-baseline-ref');
});

test('validateTemplate accepts placeholders in number positions', () => {
  const tree = YAML.parse('apiVersion: airsim/v1\nname: n\nservices:\n  - id: api\n    image: x:${TAG}\n    env: { A: "${A}" }\n    serves:\n      - protocol: http\n        port: ${PORT}\n');
  const res = validateTemplate(tree);
  assert.equal(res.ok, true, JSON.stringify(res.errors));
});

test('create, get, get@rev, list; creator is first maintainer; image ids recorded', async () => {
  const created = await call('alice', 'POST', '/', { name: 'store-v2', description: 'store team baseline', config: STORE_YAML, note: 'first' });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.deepEqual(created.body, { name: 'store-v2', revision: 1 });

  const dup = await call('bob', 'POST', '/', { name: 'store-v2', config: STORE_YAML });
  assert.equal(dup.status, 409);

  const got = await call('bob', 'GET', '/store-v2');
  assert.equal(got.status, 200);
  assert.equal(got.body.name, 'store-v2');
  assert.equal(got.body.revision, 1);
  assert.equal(got.body.config, STORE_YAML, 'YAML text is kept verbatim');
  assert.equal(got.body.note, 'first');
  assert.equal(got.body.author, 'alice@example.com');
  assert.deepEqual(got.body.maintainers, ['alice@example.com']);
  assert.equal(got.body.description, 'store team baseline');
  // The ${STORE_TAG} ref cannot be resolved at save time; concrete refs are recorded.
  assert.deepEqual(got.body.imageIds, { 'aircode/cart:1.0.0': 'sha256:ccc100' });
  assert.ok(got.body.createdAt);

  const list = await call('bob', 'GET', '/');
  assert.equal(list.status, 200);
  const item = list.body.items.find((b) => b.name === 'store-v2');
  assert.ok(item);
  assert.equal(item.latestRevision, 1);
  assert.deepEqual(item.maintainers, ['alice@example.com']);
  assert.equal(item.createdBy, 'alice@example.com');
  for (const k of ['description', 'createdAt', 'updatedAt']) assert.ok(k in item, k);

  const missing = await call('bob', 'GET', '/nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'baseline-not-found');

  const audit = await team.audit.list({ action: 'baseline.create' });
  assert.equal(audit.length, 1);
  assert.equal(audit[0].target.id, 'store-v2');
});

test('PUT increments the revision (maintainer or admin); non-maintainer member gets 403', async () => {
  const pinned = STORE_YAML.replace('${STORE_TAG:-3.4.1}', '3.4.1');
  const put = await call('alice', 'PUT', '/store-v2', { config: pinned, note: 'pin tag' });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.deepEqual(put.body, { name: 'store-v2', revision: 2 });

  const rev2 = await call('bob', 'GET', '/store-v2@2');
  assert.equal(rev2.body.revision, 2);
  assert.equal(rev2.body.note, 'pin tag');
  assert.deepEqual(rev2.body.imageIds, { 'aircode/store-api:3.4.1': 'sha256:aaa341', 'aircode/cart:1.0.0': 'sha256:ccc100' });

  const rev1 = await call('bob', 'GET', '/store-v2@1');
  assert.equal(rev1.status, 200);
  assert.equal(rev1.body.revision, 1);
  assert.equal(rev1.body.config, STORE_YAML);

  const noRev = await call('bob', 'GET', '/store-v2@9');
  assert.equal(noRev.status, 404);

  const forbidden = await call('bob', 'PUT', '/store-v2', { config: pinned });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.code, 'forbidden');

  // Object configs are stored as YAML text.
  const byAdmin = await call('admin', 'PUT', '/store-v2', { config: YAML.parse(STORE_YAML), note: 'object' });
  assert.equal(byAdmin.status, 200);
  assert.equal(byAdmin.body.revision, 3);
  const latest = await call('bob', 'GET', '/store-v2');
  assert.equal(latest.body.revision, 3);
  assert.equal(typeof latest.body.config, 'string');
  assert.deepEqual(YAML.parse(latest.body.config), YAML.parse(STORE_YAML));

  const invalid = await call('alice', 'PUT', '/store-v2', { config: 'apiVersion: airsim/v1\nname: x\nservices:\n  - id: api\n' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.body.code, 'config-invalid');
  assert.ok(invalid.body.errors.some((e) => e.path === 'services[0].image'));

  const saves = await team.audit.list({ action: 'baseline.save' });
  assert.equal(saves.length, 2);
});

test('maintainers can PATCH description and maintainers; others cannot', async () => {
  const denied = await call('bob', 'PATCH', '/store-v2', { description: 'hijack' });
  assert.equal(denied.status, 403);

  const patched = await call('alice', 'PATCH', '/store-v2', { description: 'updated', maintainers: ['alice@example.com', 'Bob@Example.com'] });
  assert.equal(patched.status, 200, JSON.stringify(patched.body));
  assert.equal(patched.body.name, 'store-v2');
  assert.equal(patched.body.description, 'updated');
  assert.deepEqual(patched.body.maintainers, ['alice@example.com', 'bob@example.com']);

  // bob is now a maintainer and may save.
  const put = await call('bob', 'PUT', '/store-v2', { config: STORE_YAML, note: 'bob' });
  assert.equal(put.status, 200);
  assert.equal(put.body.revision, 4);

  const bad = await call('alice', 'PATCH', '/store-v2', { maintainers: 'nope' });
  assert.equal(bad.status, 400);

  const updates = await team.audit.list({ action: 'baseline.update' });
  assert.equal(updates.length, 1);
});

test('local references are rejected; ${VAR} and baseline: extends are allowed', async () => {
  const cases = [
    ['compatFile: ./compat.yaml\n', 'compatFile'],
    [STORE_YAML.replace('    env:\n', '    envFile: ./store.env\n    env:\n'), 'services[0].envFile'],
    [STORE_YAML.replace('    env:\n      REGION: ${REGION:-kr}\n', '    files:\n      - path: /etc/a.conf\n        from: ./a.conf\n'), 'services[0].files[0].from'],
    ['extends: ./base.yaml\n', 'extends'],
  ];
  for (const [prefixOrConfig, path] of cases) {
    const config = prefixOrConfig.startsWith('apiVersion') ? prefixOrConfig : prefixOrConfig + STORE_YAML;
    const res = await call('alice', 'POST', '/', { name: 'local-ref', config });
    assert.equal(res.status, 400, path);
    assert.equal(res.body.code, 'config-invalid');
    assert.ok(res.body.errors.some((e) => e.path === path), `${path}: ${JSON.stringify(res.body.errors)}`);
  }
  assert.equal((await call('alice', 'GET', '/local-ref')).status, 404, 'nothing stored on validation failure');

  // A child extending a server baseline only overrides what it needs.
  const child = 'extends: baseline:store-v2@2\napiVersion: airsim/v1\nname: store-child\nservices:\n  - id: cart\n    image: aircode/cart:${CART_TAG:-1.0.0}\n';
  const ok = await call('alice', 'POST', '/', { name: 'store-child', config: child });
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  const r = await ctx.baselines.resolveRunConfig({ ref: 'store-child' });
  assert.deepEqual(r.baseline, { name: 'store-child', revision: 1 });
  assert.equal(r.config.services.find((s) => s.id === 'store').image, 'aircode/store-api:3.4.1');
  assert.equal(r.config.services.find((s) => s.id === 'cart').image, 'aircode/cart:1.0.0');
  assert.equal(r.config.extends, undefined);

  const orphan = await call('alice', 'POST', '/', { name: 'orphan', config: 'extends: baseline:does-not-exist\n' + STORE_YAML });
  assert.equal(orphan.status, 400);
});

test('resolveRunConfig: defaults, --set override, missing variables', async () => {
  const def = await ctx.baselines.resolveRunConfig({ ref: 'store-v2@1' });
  assert.deepEqual(def.baseline, { name: 'store-v2', revision: 1 });
  const store = def.config.services.find((s) => s.id === 'store');
  assert.equal(store.image, 'aircode/store-api:3.4.1');
  assert.equal(store.env.REGION, 'kr');
  assert.deepEqual(def.warnings, []);
  // normalized config
  assert.equal(typeof def.config.run.ttl, 'number');

  const over = await ctx.baselines.resolveRunConfig({ ref: 'store-v2@1', set: { STORE_TAG: '3.5.0', REGION: 'us' } });
  const s2 = over.config.services.find((s) => s.id === 'store');
  assert.equal(s2.image, 'aircode/store-api:3.5.0');
  assert.equal(s2.env.REGION, 'us');

  const needs = 'apiVersion: airsim/v1\nname: needs\nservices:\n  - id: api\n    image: shop:${TAG}\n    env:\n      KEY: "${API_KEY}"\n    serves:\n      - protocol: http\n        port: ${PORT}\n';
  const created = await call('alice', 'POST', '/', { name: 'needs-vars', config: needs });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  await assert.rejects(
    ctx.baselines.resolveRunConfig({ ref: 'needs-vars', set: { TAG: '1' } }),
    (err) => {
      assert.equal(err.status, 400);
      assert.equal(err.code, 'config-invalid');
      const text = JSON.stringify(err.details.errors);
      assert.ok(text.includes('API_KEY') && text.includes('PORT') && !text.includes('"TAG'), text);
      assert.deepEqual(err.details.missing, ['API_KEY', 'PORT']);
      return true;
    },
  );
  const full = await ctx.baselines.resolveRunConfig({ ref: 'needs-vars', set: { TAG: '1', API_KEY: 'k', PORT: '8081' } });
  assert.equal(full.config.services[0].serves[0].port, 8081);
  assert.equal(full.config.services[0].image, 'shop:1');

  await assert.rejects(ctx.baselines.resolveRunConfig({ ref: 'ghost' }), (e) => e.status === 404 && e.code === 'baseline-not-found');
  await assert.rejects(ctx.baselines.resolveRunConfig({ ref: 'store-v2@99' }), (e) => e.status === 404 && e.code === 'baseline-not-found');
});

test('resolveRunConfig: image drift warning and pin', async () => {
  // revision 2 recorded aircode/store-api:3.4.1 -> sha256:aaa341
  images.set('aircode/store-api:3.4.1', 'sha256:bbb341');
  try {
    const r = await ctx.baselines.resolveRunConfig({ ref: 'store-v2@2' });
    assert.equal(r.warnings.length, 1);
    const w = r.warnings[0];
    assert.equal(w.code, 'baseline-image-drift');
    assert.equal(w.ref, 'aircode/store-api:3.4.1');
    assert.equal(w.recordedId, 'sha256:aaa341');
    assert.equal(w.currentId, 'sha256:bbb341');
    assert.ok(w.message);
    assert.equal(r.config.services.find((s) => s.id === 'store').image, 'aircode/store-api:3.4.1');

    const pinned = await ctx.baselines.resolveRunConfig({ ref: 'store-v2@2', pin: true });
    assert.equal(pinned.warnings[0].code, 'baseline-image-drift');
    assert.equal(pinned.config.services.find((s) => s.id === 'store').image, 'sha256:aaa341');
    assert.equal(pinned.config.services.find((s) => s.id === 'cart').image, 'aircode/cart:1.0.0');

    // An overlay image replaces the drifted service: no drift warning for it.
    const ov = await ctx.baselines.resolveRunConfig({ ref: 'store-v2@2', overlay: { images: { store: 'aircode/store-api:dev' } } });
    assert.deepEqual(ov.warnings.filter((x) => x.code === 'baseline-image-drift'), []);
  } finally {
    images.set('aircode/store-api:3.4.1', 'sha256:aaa341');
  }
});

test('resolveRunConfig applies the overlay', async () => {
  const r = await ctx.baselines.resolveRunConfig({
    ref: 'store-v2',
    set: { STORE_TAG: '3.5.0' },
    overlay: { images: { cart: 'aircode/cart:pr-42' }, virtual: [] },
  });
  assert.equal(r.config.services.find((s) => s.id === 'cart').image, 'aircode/cart:pr-42');
  assert.equal(r.config.services.find((s) => s.id === 'store').image, 'aircode/store-api:3.5.0');
  assert.deepEqual(r.config.overlay.images, { cart: 'aircode/cart:pr-42' });

  const virt = await ctx.baselines.resolveRunConfig({ ref: 'store-v2', overlay: { virtual: ['cart'] } });
  const cart = virt.config.services.find((s) => s.id === 'cart');
  assert.equal(cart.virtual, true);
  assert.equal(cart.image, undefined);

  await assert.rejects(
    ctx.baselines.resolveRunConfig({ ref: 'store-v2', overlay: { images: { nope: 'x:1' } } }),
    (e) => e.status === 400 && e.code === 'config-invalid',
  );
});

test('DELETE: admin only, 409 while an active run uses the baseline', async () => {
  const member = await call('alice', 'DELETE', '/store-v2');
  assert.equal(member.status, 403);

  activeRuns = [
    { _id: 'run-1', status: 'running', baseline: { name: 'store-v2', revision: 2 } },
    { _id: 'run-2', status: 'running', baseline: { name: 'other', revision: 1 } },
  ];
  const busy = await call('admin', 'DELETE', '/store-v2');
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'baseline-in-use');
  assert.deepEqual(busy.body.runs, ['run-1']);

  activeRuns = [];
  const ok = await call('admin', 'DELETE', '/store-v2');
  assert.equal(ok.status, 204);
  assert.equal((await call('admin', 'GET', '/store-v2')).status, 404);
  assert.equal((await call('admin', 'GET', '/store-v2@1')).status, 404);
  assert.equal((await call('admin', 'DELETE', '/store-v2')).status, 404);

  const deletes = await team.audit.list({ action: 'baseline.delete' });
  assert.equal(deletes.length, 1);
});

test('local mode: the local admin can create and resolve without credentials', async () => {
  const localCtx = { db, team, clientDist: '/nonexistent', docker: ctx.docker };
  const app = createAdminApp(localCtx);
  const s = await listen(app);
  try {
    const url = `http://127.0.0.1:${s.address().port}/api/sim/baselines`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'local-one', config: STORE_YAML }),
    });
    assert.equal(res.status, 201);
    const got = await (await fetch(`${url}/local-one`)).json();
    assert.deepEqual(got.maintainers, ['local@localhost']);
  } finally {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(() => r()));
  }
});
