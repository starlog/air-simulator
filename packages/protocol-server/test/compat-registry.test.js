// Compat registry (M3 §S4, FR-2-C, AC-P1-2): CRUD + permissions + overlap warnings through the real admin app and
// auth (PAT bearer tokens), S resolution from registry rules in prepareRun (Designer fixtures) and in the
// meta-verify recompile (which also keeps plan.system.dnsStub). Uses the test MongoDB.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { MongoClient } from 'mongodb';
import { parseConfig } from '@airsim/shared/config-schema';
import { createTeamStore } from '../server/store/team.js';
import { createStore } from '../server/store/index.js';
import { createAdminApp } from '../server/app.js';
import { createAuth } from '../server/auth/index.js';
import { createCatalog } from '../server/catalog/index.js';
import { createCompat, rangesOverlap, validateRule, COMPAT_COLLECTION } from '../server/compat/index.js';
import { prepareRun, resolveCompatRules, resolvedByLabel } from '../server/runs/prepare.js';
import { createMetaVerifier } from '../server/runs/meta-verify.js';
import { seedDesignerDb, randomDbName } from './helpers/designer-fixtures.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = randomDbName();
const designerName = randomDbName('airsim_test_designer');

let client;
let db;
let team;
let ctx;
let server;
let base;
let tokens;
let users;
let catalog;
let store;

const STORE_PROTOCOL = 'Online Store API';

function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
}

async function call(who, method, path, body) {
  const headers = { authorization: `Bearer ${tokens[who]}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}/api/sim/compat${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const rule = (over = {}) => ({ serverName: 'store-api', releaseRange: '>=3.2.0 <3.6.0', protocol: STORE_PROTOCOL, protocolVersion: '1.1.0', ...over });

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  await seedDesignerDb(client.db(designerName));
  catalog = createCatalog(client.db(designerName));
  team = createTeamStore(db);
  await team.ensureIndexes();
  store = createStore(db);
  await store.ensureIndexes();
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
  };
  ctx.compat = createCompat(ctx);
  ctx.auth = createAuth(ctx);
  tokens = {};
  users = {};
  for (const [who, email] of [['admin', 'boss@example.com'], ['alice', 'alice@example.com'], ['bob', 'bob@example.com']]) {
    const u = await team.users.upsertLogin({ email, name: who, adminEmails: ['boss@example.com'] });
    const { token } = await team.tokens.create({ userId: u._id, name: 't', expiresAt: new Date(Date.now() + 3600e3) });
    tokens[who] = token;
    users[who] = u;
  }
  server = await listen(createAdminApp(ctx));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(() => r()));
  }
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.db(designerName).dropDatabase().catch(() => {});
    await client.close();
  }
});

const clearRules = () => db.collection(COMPAT_COLLECTION).deleteMany({});

describe('pure helpers', () => {
  test('rangesOverlap uses semver intersection with pre-releases', () => {
    assert.equal(rangesOverlap('>=3.2.0 <3.6.0', '>=3.5.0'), true);
    assert.equal(rangesOverlap('>=3.2.0 <3.5.0', '>=3.5.0'), false);
    assert.equal(rangesOverlap('^1.0.0', '1.4.x'), true);
    assert.equal(rangesOverlap('<5.0.0-0', '>=5.0.0-0'), false);
    assert.equal(rangesOverlap('not a range', '>=1.0.0'), false);
  });

  test('validateRule normalizes and rejects invalid input', () => {
    assert.deepEqual(validateRule({ ...rule({ protocolVersion: 'v1.1.0', note: '  n ' }), _id: 'ignored', source: 'registry' }), {
      ...rule(),
      note: 'n',
    });
    for (const [bad, path] of [
      [rule({ serverName: '' }), 'serverName'],
      [rule({ releaseRange: '>=>=x' }), 'releaseRange'],
      [rule({ protocolVersion: 'latest' }), 'protocolVersion'],
      [{ ...rule(), extra: 1 }, 'extra'],
      [rule({ note: 5 }), 'note'],
    ]) {
      assert.throws(() => validateRule(bad), (e) => e.status === 400 && e.code === 'invalid-request' && e.details.errors.some((x) => x.path === path), path);
    }
  });

  test('resolveCompatRules: config first, registry appended; registry failure warns and keeps config rules', async () => {
    const config = { compat: [{ serverName: 'store-api', releaseRange: '>=3.0.0', protocol: STORE_PROTOCOL, protocolVersion: '1.0.0' }] };
    const reg = { serverName: 'store-api', protocol: STORE_PROTOCOL, range: '>=3.2.0', supportedVersion: '1.1.0', id: 'cr-1' };
    const ok = await resolveCompatRules({ compat: { rulesFor: async () => [reg] } }, config);
    assert.deepEqual(ok, [
      { serverName: 'store-api', protocol: STORE_PROTOCOL, range: '>=3.0.0', supportedVersion: '1.0.0' },
      { ...reg, source: 'registry' },
    ]);
    assert.equal(resolvedByLabel({ resolvedBy: 'compat:1' }, ok), 'compat:cr-1');
    assert.equal(resolvedByLabel({ resolvedBy: 'compat:0' }, ok), 'compat:0');
    assert.equal(resolvedByLabel({ resolvedBy: 'metadata' }, ok), 'metadata');

    const warnings = [];
    const failing = await resolveCompatRules({ compat: { rulesFor: async () => { throw new Error('db down'); } } }, config, (w) => warnings.push(w));
    assert.equal(failing.length, 1);
    assert.equal(warnings[0].code, 'compat-registry-unavailable');
    assert.equal((await resolveCompatRules({}, config)).length, 1);
  });
});

describe('compat routes', () => {
  beforeEach(clearRules);

  test('create, list, update, delete with overlap warnings and audit', async () => {
    const bad = await call('alice', 'POST', '/', rule({ releaseRange: 'nope!!' }));
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'invalid-request');

    const a = await call('alice', 'POST', '/', rule({ note: 'from release notes' }));
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.deepEqual(a.body.warnings, []);
    const ruleA = a.body.rule;
    assert.match(ruleA._id, /^cr-/);
    assert.equal(ruleA.source, 'registry');
    assert.equal(ruleA.createdBy, 'alice@example.com');
    assert.equal(ruleA.note, 'from release notes');
    assert.ok(ruleA.createdAt && ruleA.updatedAt);

    // Same serverName + protocol (protocol case-insensitive), overlapping range -> warning naming both rules.
    const b = await call('bob', 'POST', '/', rule({ releaseRange: '>=3.5.0', protocol: 'online store api', protocolVersion: '2.0.0' }));
    assert.equal(b.status, 201);
    const ruleB = b.body.rule;
    assert.deepEqual(b.body.warnings.map((w) => ({ code: w.code, ruleIds: w.ruleIds })), [{ code: 'compat-overlap', ruleIds: [ruleB._id, ruleA._id] }]);

    // Different protocol or different server: no overlap.
    const c = await call('bob', 'POST', '/', rule({ protocol: 'Wallet Ledger RPC', protocolVersion: '1.0.0' }));
    assert.deepEqual(c.body.warnings, []);
    const d = await call('alice', 'POST', '/', rule({ serverName: 'cart-api' }));
    assert.deepEqual(d.body.warnings, []);

    const list = await call('bob', 'GET', '/');
    assert.equal(list.status, 200);
    assert.equal(list.body.items.length, 4);
    const filtered = await call('bob', 'GET', `/?serverName=store-api&protocol=${encodeURIComponent('ONLINE STORE API')}`);
    assert.deepEqual(filtered.body.items.map((r) => r._id).sort(), [ruleA._id, ruleB._id].sort());

    // Members may only modify / delete their own rules.
    assert.equal((await call('bob', 'PUT', `/${ruleA._id}`, { releaseRange: '>=3.0.0' })).status, 403);
    assert.equal((await call('bob', 'DELETE', `/${ruleA._id}`)).status, 403);
    assert.equal((await call('alice', 'PUT', '/cr-missing', { note: 'x' })).status, 404);
    assert.equal((await call('alice', 'DELETE', '/cr-missing')).body.code, 'compat-rule-not-found');

    // The creator narrows the range: the overlap goes away; missing fields are kept, note: null removes the note.
    const upd = await call('alice', 'PUT', `/${ruleA._id}`, { releaseRange: '>=3.2.0 <3.5.0', note: null });
    assert.equal(upd.status, 200, JSON.stringify(upd.body));
    assert.deepEqual(upd.body.warnings, []);
    assert.equal(upd.body.rule.releaseRange, '>=3.2.0 <3.5.0');
    assert.equal(upd.body.rule.protocolVersion, '1.1.0');
    assert.equal(upd.body.rule.note, undefined);
    assert.equal(upd.body.rule.createdBy, 'alice@example.com');
    assert.equal(upd.body.rule.createdAt, ruleA.createdAt);
    assert.equal((await call('alice', 'PUT', `/${ruleA._id}`, { protocolVersion: 'x' })).status, 400);

    // An admin may modify anybody's rule; an overlapping update warns.
    const adm = await call('admin', 'PUT', `/${ruleB._id}`, { ...ruleB, releaseRange: '>=3.4.0' });
    assert.equal(adm.status, 200, JSON.stringify(adm.body));
    assert.deepEqual(adm.body.warnings[0].ruleIds, [ruleB._id, ruleA._id]);
    assert.equal(adm.body.rule.createdBy, 'bob@example.com');

    assert.equal((await call('alice', 'DELETE', `/${ruleA._id}`)).status, 204);
    assert.equal((await call('admin', 'DELETE', `/${ruleB._id}`)).status, 204);
    const rest = await call('alice', 'GET', '/');
    assert.deepEqual(rest.body.items.map((r) => r._id).sort(), [c.body.rule._id, d.body.rule._id].sort());

    const audit = await team.audit.list({ limit: 100 });
    const actions = audit.filter((x) => x.action.startsWith('compat.'));
    assert.equal(actions.filter((x) => x.action === 'compat.create').length, 4);
    assert.equal(actions.filter((x) => x.action === 'compat.update').length, 2);
    assert.equal(actions.filter((x) => x.action === 'compat.delete').length, 2);
    const del = actions.find((x) => x.action === 'compat.delete' && x.target.id === ruleA._id);
    assert.equal(del.actor.email, 'alice@example.com');
    assert.deepEqual(del.target, { kind: 'compat-rule', id: ruleA._id });
    assert.equal(del.detail.releaseRange, '>=3.2.0 <3.5.0');
  });

  test('unauthenticated requests are rejected', async () => {
    const res = await fetch(`${base}/api/sim/compat`);
    assert.equal(res.status, 401);
  });
});

// ---- S resolution from the registry -------------------------------------------------------------------------------

// Labels declare only serverName / releaseVersion (no io.aircode.sim.protocols): S must come from compat rules.
const LABELS = {
  'io.aircode.sim.server.name': 'store-api',
  'io.aircode.sim.server.version': '3.4.1',
  'io.aircode.sim.meta.endpoint': ':8080/.well-known/air-meta',
};
const fakeDocker = {
  async imageInspect(ref) {
    if (ref !== 'acme/store:3.4.1') return null;
    return { Id: 'sha256:store-341', Os: 'linux', Architecture: 'amd64', RepoTags: [ref], Config: { Labels: LABELS, Env: [] } };
  },
};

function storeConfig(compat) {
  const r = parseConfig({
    apiVersion: 'airsim/v1',
    name: 'compat-registry',
    protocols: [{ ref: STORE_PROTOCOL, version: '2.0.0' }],
    ...(compat && { compat }),
    services: [{ id: 'store', image: 'acme/store:3.4.1', serves: [{ protocol: STORE_PROTOCOL, port: 8080 }] }],
  });
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return r.config;
}

const prepCtx = (extra = {}) => ({ config: { subnetPool: '10.232.0.0/16' }, catalog, docker: fakeDocker, compat: ctx.compat, log: {}, ...extra });
const storeServe = (prep) => prep.services.find((s) => s.serviceId === 'store').serves[0];
const storePlan = (prep) => prep.services.find((s) => s.serviceId === 'store').plan;

describe('prepareRun with registry rules', () => {
  beforeEach(clearRules);

  test('without config compat and without a registry rule S cannot be resolved', async () => {
    await assert.rejects(prepareRun(prepCtx(), storeConfig(), { dryRun: true }), (e) => e.code === 'supported-version-unknown');
  });

  test('a registry rule resolves S when the config has no compat (AC-P1-2)', async () => {
    const { rule: r } = await ctx.compat.create(rule(), users.alice);
    const prep = await prepareRun(prepCtx(), storeConfig(), { dryRun: true });
    const serve = storeServe(prep);
    assert.equal(serve.supportedVersion, '1.1.0');
    assert.equal(serve.supportedResolvedBy, `compat:${r._id}`);
    assert.equal(serve.targetVersion, '2.0.0');
    const proto = storePlan(prep).protocols.find((p) => p.name === STORE_PROTOCOL);
    assert.equal(proto.supported.version, '1.1.0');
    assert.equal(proto.target.version, '2.0.0');
  });

  test('config rules are evaluated first: a config rule wins a tie, a higher lower bound still wins', async () => {
    await ctx.compat.create(rule({ protocolVersion: '2.0.0' }), users.alice);
    // Same range in the config -> tie on the lower bound -> config (index 0) wins.
    const tie = await prepareRun(prepCtx(), storeConfig([rule({ protocolVersion: '1.0.0' })]), { dryRun: true });
    assert.equal(storeServe(tie).supportedVersion, '1.0.0');
    assert.equal(storeServe(tie).supportedResolvedBy, 'compat:0');
    // A config rule with a lower bound below the registry rule's: the registry rule is more specific.
    const higher = await prepareRun(prepCtx(), storeConfig([rule({ releaseRange: '>=3.0.0', protocolVersion: '1.0.0' })]), { dryRun: true });
    assert.equal(storeServe(higher).supportedVersion, '2.0.0');
    assert.match(storeServe(higher).supportedResolvedBy, /^compat:cr-/);
  });

  test('rules of other servers or ranges do not apply', async () => {
    await ctx.compat.create(rule({ serverName: 'cart-api' }), users.alice);
    await ctx.compat.create(rule({ releaseRange: '>=4.0.0' }), users.alice);
    await assert.rejects(prepareRun(prepCtx(), storeConfig(), { dryRun: true }), (e) => e.code === 'supported-version-unknown');
  });
});

describe('meta-verify recompile with registry rules', () => {
  beforeEach(clearRules);

  test('runtime releaseVersion resolves S from the registry and the plan keeps system.dnsStub', async () => {
    await ctx.compat.create(rule(), users.alice);
    const { rule: newer } = await ctx.compat.create(rule({ releaseRange: '>=3.6.0', protocolVersion: '2.0.0' }), users.bob);
    const runId = 'compat-meta-1';
    const config = storeConfig();
    const pctx = prepCtx({ config: { subnetPool: '10.232.0.0/16', dnsStub: true } });
    const prep = await prepareRun(pctx, config, { runId });
    const p = prep.services.find((s) => s.serviceId === 'store');
    assert.equal(p.serves[0].supportedVersion, '1.1.0');
    const names = p.plan.system?.dnsStub?.names;
    assert.ok(names && typeof names.store === 'string', 'prepared plan has dnsStub names');

    await store.runs.create({ _id: runId, status: 'running', config });
    await store.services.upsert(runId, 'store', {
      virtual: false, role: 'service', image: p.image, metadata: p.metadata, serves: p.serves, planRevision: 1, status: 'running',
    });
    await store.plans.save(p.plan);

    const sent = [];
    const published = [];
    const verifier = createMetaVerifier({
      ...pctx,
      store,
      hub: { publish: (rid, type, data) => published.push({ rid, type, data }) },
      localControl: { send: async (rid, sid, command) => sent.push({ rid, sid, command }) },
    });
    const out = await verifier.verify(runId, 'store', { schema: 'air-meta/v1', serverName: 'store-api', releaseVersion: '3.7.0' });
    assert.equal(out.action, 'recompiled', JSON.stringify(out));
    assert.equal(out.revision, 2);

    const svc = await store.services.get(runId, 'store');
    assert.equal(svc.serves[0].supportedVersion, '2.0.0');
    assert.equal(svc.serves[0].supportedResolvedBy, `compat:${newer._id}`);
    const plan = await store.plans.latest(runId, 'store');
    assert.equal(plan.revision, 2);
    assert.equal(plan.protocols.find((x) => x.name === STORE_PROTOCOL).supported.version, '2.0.0');
    assert.deepEqual(plan.system.dnsStub, { names });
    assert.deepEqual(sent.map((s) => s.command), [{ type: 'plan.updated', revision: 2 }]);
  });
});
