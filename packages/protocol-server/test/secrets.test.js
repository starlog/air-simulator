// Secrets (M3 §S11): encryption round trip, masking per viewer, controller decrypt contract, route usage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import express from 'express';
import YAML from 'yaml';
import { createSecrets, ENC_PREFIX, MASK } from '../server/secrets/index.js';
import { createAuth } from '../server/auth/index.js';
import { targetEnv } from '../server/runs/controller.js';
import { createRunsRouter } from '../server/routes/runs.js';
import { createBaselinesRouter } from '../server/routes/baselines.js';

const hex = randomBytes(32).toString('hex');
const mk = () => {
  const ctx = { config: { secretKey: hex } };
  ctx.auth = createAuth(ctx);
  ctx.secrets = createSecrets(ctx);
  return ctx;
};

const config = () => ({
  services: [{ id: 'api', env: { REGION: 'kr', API_TOKEN: 'tok-1' }, secretEnv: { DB: 'pw1' } }],
});
const run = (owner) => ({ _id: 'r1', owner, config: config() });

test('encrypt/decrypt round trip, random iv, plain passthrough', () => {
  const { secrets } = mk();
  const a = secrets.encrypt('hello');
  assert.ok(a.startsWith(ENC_PREFIX));
  assert.notEqual(a, secrets.encrypt('hello'));
  assert.equal(secrets.decrypt(a), 'hello');
  assert.equal(secrets.decrypt('plain'), 'plain');
  assert.equal(secrets.encrypt(a), a);
  assert.throws(() => secrets.decrypt(`${ENC_PREFIX}${Buffer.from('short').toString('base64')}`));
  const other = createSecrets({ config: { secretKey: randomBytes(32).toString('hex') } });
  assert.throws(() => other.decrypt(a));
});

test('encryptConfig encrypts secretEnv and secret-looking env only, without mutating input', () => {
  const { secrets } = mk();
  const input = config();
  const enc = secrets.encryptConfig(input);
  assert.equal(input.services[0].secretEnv.DB, 'pw1');
  const s = enc.services[0];
  assert.equal(s.env.REGION, 'kr');
  assert.ok(s.env.API_TOKEN.startsWith(ENC_PREFIX));
  assert.ok(s.secretEnv.DB.startsWith(ENC_PREFIX));
});

test('maskRun per viewer: owner/admin see values, others see mask', () => {
  const ctx = mk();
  const { secrets } = ctx;
  const stored = { ...run({ kind: 'user', id: 'u1' }), config: secrets.encryptConfig(config()) };
  const view = (u) => secrets.maskRun(stored, u).config.services[0];
  for (const u of [{ id: 'u1', role: 'member' }, { id: 'a', role: 'admin' }]) {
    assert.equal(view(u).secretEnv.DB, 'pw1');
    assert.equal(view(u).env.API_TOKEN, 'tok-1');
  }
  for (const u of [{ id: 'u2', role: 'member' }, undefined]) {
    assert.equal(view(u).secretEnv.DB, MASK);
    assert.equal(view(u).env.API_TOKEN, MASK);
    assert.equal(view(u).env.REGION, 'kr');
  }
  // stored object untouched
  assert.ok(stored.config.services[0].secretEnv.DB.startsWith(ENC_PREFIX));
});

test('maskRun for service-owned runs: token itself and maintainers reveal', () => {
  const { secrets } = mk();
  const stored = { ...run({ kind: 'service', id: 't1', maintainers: ['m@x.io'] }), config: secrets.encryptConfig(config()) };
  const db = (u) => secrets.maskRun(stored, u).config.services[0].secretEnv.DB;
  assert.equal(db({ id: 'svc:t1', kind: 'service', role: 'member' }), 'pw1');
  assert.equal(db({ id: 'u9', email: 'M@x.io', role: 'member' }), 'pw1');
  assert.equal(db({ id: 'u9', email: 'z@x.io', role: 'member' }), MASK);
});

test('controller contract: targetEnv decrypts enc values and passes plain values', () => {
  const { secrets } = mk();
  const enc = secrets.encryptConfig(config());
  const env = targetEnv(enc.services[0], secrets);
  assert.equal(env.API_TOKEN, 'tok-1');
  assert.equal(env.DB, 'pw1');
  assert.equal(env.REGION, 'kr');
  assert.equal(targetEnv(config().services[0], secrets).DB, 'pw1');
});

async function serve(mount, router, user) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = user();
    next();
  });
  app.use(mount, router);
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ code: err.code, message: err.message }));
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

test('runs routes: config encrypted on create, masked on read', async () => {
  const ctx = mk();
  const stored = new Map();
  ctx.config.authMode = 'local';
  ctx.store = { plans: { latest: async () => null }, runs: { get: async (id) => stored.get(id), update: async () => {} } };
  ctx.controller = {
    async createRun(cfg, { owner }) {
      stored.set('r1', { _id: 'r1', runId: 'r1', owner, config: cfg, status: 'running' });
      return { runId: 'r1' };
    },
    async getRun(id) { return stored.get(id); },
    async listRuns() { return { items: [...stored.values()], nextCursor: null }; },
  };
  let user = { id: 'u1', role: 'member', email: 'u1@x.io' };
  const { server, base } = await serve('/runs', createRunsRouter(ctx), () => user);
  try {
    const body = {
      apiVersion: 'airsim/v1',
      name: 'demo',
      protocols: [],
      services: [{ id: 'api', image: 'x:1', env: { API_TOKEN: 'tok-1' }, secretEnv: { DB: 'pw1' } }],
    };
    const res = await fetch(`${base}/runs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ config: body }) });
    assert.equal(res.status, 202, JSON.stringify(await res.clone().json()));
    // Stored config is encrypted; the plain value never reaches the controller.
    assert.ok(stored.get('r1').config.services[0].secretEnv.DB.startsWith(ENC_PREFIX));
    assert.ok(stored.get('r1').config.services[0].env.API_TOKEN.startsWith(ENC_PREFIX));
    const get = async () => (await (await fetch(`${base}/runs/r1`)).json()).config.services[0];
    assert.equal((await get()).secretEnv.DB, 'pw1');
    user = { id: 'u2', role: 'member', email: 'u2@x.io' };
    assert.equal((await get()).secretEnv.DB, MASK);
    const list = await (await fetch(`${base}/runs`)).json();
    assert.equal(list.items[0].config.services[0].env.API_TOKEN, MASK);
    user = { id: 'a', role: 'admin', email: 'a@x.io' };
    assert.equal((await get()).env.API_TOKEN, 'tok-1');
  } finally {
    server.close();
  }
});

test('baselines GET masks secret env for non-maintainers only', async () => {
  const ctx = mk();
  const text = YAML.stringify({
    name: 'b',
    services: [{ id: 'api', image: 'x:1', env: { REGION: 'kr', API_KEY: 'k1', TOKEN: '${TOKEN}' }, secretEnv: { DB: 'pw1' } }],
  });
  ctx.baselines = {
    parseRef: () => {},
    canMaintain: (u, doc) => u?.role === 'admin' || (doc.maintainers || []).includes(u?.email),
    get: async () => ({ name: 'b', maintainers: ['m@x.io'], revision: 1, config: text }),
  };
  let user = { id: 'u', role: 'member', email: 'v@x.io' };
  const { server, base } = await serve('/b', createBaselinesRouter(ctx), () => user);
  try {
    const get = async () => (await (await fetch(`${base}/b/b`)).json()).config;
    const viewer = YAML.parse(await get()).services[0];
    assert.equal(viewer.secretEnv.DB, MASK);
    assert.equal(viewer.env.API_KEY, MASK);
    assert.equal(viewer.env.TOKEN, '${TOKEN}');
    assert.equal(viewer.env.REGION, 'kr');
    user = { id: 'm', role: 'member', email: 'm@x.io' };
    assert.equal(await get(), text);
    user = { id: 'a', role: 'admin', email: 'a@x.io' };
    assert.equal(await get(), text);
  } finally {
    server.close();
  }
});

test('encryptConfig: a config stored encrypted keeps its values when it goes through again (run again)', () => {
  const { secrets } = mk();
  const once = secrets.encryptConfig({ services: [{ id: 'api', env: { REGION: 'kr' }, secretEnv: { DB: 'pw1' } }] });
  const twice = secrets.encryptConfig(structuredClone(once));
  assert.deepEqual(twice, once);
  assert.equal(secrets.decrypt(twice.services[0].secretEnv.DB), 'pw1');
});
