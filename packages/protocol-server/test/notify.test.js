// Slack notifications (docs/m4-contracts.md §S4): baseline notify API, GET masking, hub frame -> kind mapping,
// payload, 24 h dedupe, retries 1/4/16 s then audit notify.failed, runs unaffected by failures.
// Runs on the test Mongo with a local fake webhook HTTP server (no external network).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createTeamStore } from '../server/store/team.js';
import { createStore } from '../server/store/index.js';
import { createAdminApp } from '../server/app.js';
import { createAuth } from '../server/auth/index.js';
import { createBaselines } from '../server/baselines/index.js';
import { createSecrets, ENC_PREFIX, MASK } from '../server/secrets/index.js';
import { createHub } from '../server/stream/hub.js';
import { createNotifier, RETRY_DELAYS_MS, DEDUPE_MS } from '../server/notify/index.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;

const YAML_TEXT = `apiVersion: airsim/v1
name: shop
services:
  - id: api
    image: aircode/shop-api:1.0.0
    serves:
      - protocol: http
        port: 8080
`;

let client;
let db;
let team;
let store;
let ctx;
let server;
let base;
let tokens;
let hook;
let hookBase;
let notifier;
let clock = Date.parse('2026-10-01T00:00:00Z');
const sleeps = [];
let gate = null;

/** Fake Slack webhook: records every POST; `plan[path]` is a queue of statuses (default 200) or 'always-500'. */
const hits = [];
const plan = {};

function listen(app) {
  return new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
}

function closeServer(s) {
  s.closeAllConnections?.();
  return new Promise((r) => s.close(() => r()));
}

async function call(who, method, path, body) {
  const headers = { authorization: `Bearer ${tokens[who]}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}/api/sim/baselines${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
}

const hitsOn = (path) => hits.filter((h) => h.path === path);

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  team = createTeamStore(db);
  await team.ensureIndexes();
  store = createStore(db);

  hook = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
      hits.push({ path: req.url, method: req.method, contentType: req.headers['content-type'], body });
      const p = plan[req.url];
      let status = 200;
      if (p === 'always-500') status = 500;
      else if (Array.isArray(p) && p.length) status = p.shift();
      res.writeHead(status, { 'content-type': 'text/plain' });
      res.end(status === 200 ? 'ok' : 'invalid_payload');
    });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  hookBase = `http://127.0.0.1:${hook.address().port}`;

  ctx = {
    db,
    team,
    store,
    clientDist: '/nonexistent',
    config: {
      authMode: 'google',
      publicUrl: 'https://sim.test',
      sessionSecret: 'x',
      authAllowedDomains: ['example.com'],
      oidcClientId: 'cid',
      secretKey: 'ab'.repeat(32),
      notifyAllowHttp: true,
    },
    docker: { async imageInspect() { return null; } },
  };
  ctx.secrets = createSecrets(ctx);
  ctx.hub = createHub();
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

  notifier = createNotifier(ctx, {
    now: () => clock,
    sleep: (ms) => {
      sleeps.push(ms);
      return gate ? gate.promise : Promise.resolve();
    },
  });
  notifier.start();

  for (const name of ['shop', 'broken', 'flaky', 'plain']) {
    const created = await call('alice', 'POST', '', { name, config: YAML_TEXT.replace('name: shop', `name: ${name}`) });
    assert.equal(created.status, 201, JSON.stringify(created.body));
  }
});

after(async () => {
  notifier?.stop();
  ctx?.hub?.close();
  if (server) await closeServer(server);
  if (hook) await closeServer(hook);
  if (db) await db.dropDatabase().catch(() => {});
  if (client) await client.close();
});

test('documented retry schedule and dedupe window', () => {
  assert.deepEqual(RETRY_DELAYS_MS, [1000, 4000, 16000]);
  assert.equal(DEDUPE_MS, 24 * 60 * 60 * 1000);
});

test('PUT notify: permissions, validation and encrypted storage', async () => {
  const url = `${hookBase}/shop`;
  assert.equal((await call('bob', 'PUT', '/shop/notify', { slack: { webhook: url } })).status, 403);
  assert.equal((await call('alice', 'PUT', '/ghost/notify', { slack: { webhook: url } })).status, 404);
  for (const bad of [{}, { slack: 'x' }, { slack: {} }, { slack: { webhook: 42 } }, { slack: { webhook: 'ftp://h/x' } }, { slack: { webhook: 'not a url' } }]) {
    const r = await call('alice', 'PUT', '/shop/notify', bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.body.code, 'invalid-request');
  }

  // https only unless SIM_NOTIFY_ALLOW_HTTP.
  ctx.config.notifyAllowHttp = false;
  try {
    const httpRejected = await call('alice', 'PUT', '/shop/notify', { slack: { webhook: url } });
    assert.equal(httpRejected.status, 400);
    assert.match(httpRejected.body.error ?? httpRejected.body.message ?? '', /https/);
    const httpsOk = await call('alice', 'PUT', '/shop/notify', { slack: { webhook: 'https://hooks.slack.test/services/T/B/C' } });
    assert.equal(httpsOk.status, 200);
  } finally {
    ctx.config.notifyAllowHttp = true;
  }

  // The admin may change any baseline; the maintainer stores the real (test) webhook.
  assert.equal((await call('admin', 'PUT', '/shop/notify', { slack: { webhook: null } })).status, 200);
  const put = await call('alice', 'PUT', '/shop/notify', { slack: { webhook: url } });
  assert.equal(put.status, 200);
  assert.deepEqual(put.body, { name: 'shop', notify: { slack: { webhook: url } } });

  const raw = await db.collection('sim_baselines').findOne({ _id: 'shop' });
  assert.ok(raw.notify.slack.webhook.startsWith(ENC_PREFIX), 'stored encrypted');
  assert.ok(!raw.notify.slack.webhook.includes('127.0.0.1'));
  assert.equal(ctx.secrets.decrypt(raw.notify.slack.webhook), url);

  const audits = await team.audit.list({ action: 'baseline.notify' });
  assert.equal(audits.length, 3);
  assert.deepEqual(audits[0].target, { kind: 'baseline', id: 'shop' });
  assert.deepEqual(audits[0].detail, { slack: { webhook: MASK } });
  assert.equal(audits[0].actor.email, 'alice@example.com');
  assert.ok(!JSON.stringify(audits.map((a) => a.detail)).includes(hookBase), 'the webhook never reaches the audit log');

  for (const [name, path] of [['broken', '/broken'], ['flaky', '/flaky']]) {
    assert.equal((await call('alice', 'PUT', `/${name}/notify`, { slack: { webhook: `${hookBase}${path}` } })).status, 200);
  }
  assert.equal(hits.length, 0, 'saving settings sends nothing');
});

test('GET baseline: webhook decrypted for maintainers/admins and masked otherwise', async () => {
  const url = `${hookBase}/shop`;
  for (const who of ['alice', 'admin']) {
    const r = await call(who, 'GET', '/shop');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.notify, { slack: { webhook: url } }, who);
  }
  const bob = await call('bob', 'GET', '/shop');
  assert.equal(bob.status, 200);
  assert.deepEqual(bob.body.notify, { slack: { webhook: MASK } });
  const rev = await call('bob', 'GET', '/shop@1');
  assert.deepEqual(rev.body.notify, { slack: { webhook: MASK } });
  const none = await call('bob', 'GET', '/plain');
  assert.deepEqual(none.body.notify, { slack: { webhook: null } });
  // The list never carries the webhook.
  const list = await call('bob', 'GET', '');
  assert.ok(!JSON.stringify(list.body).includes('127.0.0.1'));
});

test('run-failed: one message with the documented payload; duplicates suppressed', async () => {
  await store.runs.create({ _id: 'run-a1', name: 'shop-run', status: 'failed', baseline: { name: 'shop', revision: 1 } });
  const before = hits.length;
  ctx.hub.publish('run-a1', 'run.status', { runId: 'run-a1', status: 'failed', reason: 'target exited (code 1)', cleanup: null, error: null });
  await notifier.idle();
  const got = hitsOn('/shop').slice(before);
  assert.equal(got.length, 1);
  const msg = got[0];
  assert.equal(msg.method, 'POST');
  assert.match(msg.contentType, /application\/json/);
  assert.deepEqual(Object.keys(msg.body).sort(), ['blocks', 'text']);
  assert.deepEqual(msg.body.blocks, [{ type: 'section', text: { type: 'mrkdwn', text: msg.body.text } }]);
  assert.match(msg.body.text, /run-a1/);
  assert.match(msg.body.text, /shop-run/);
  assert.match(msg.body.text, /실패/);
  assert.match(msg.body.text, /target exited/);
  assert.ok(msg.body.text.includes('https://sim.test/#/runs/run-a1'), msg.body.text);

  // Repeats, cleanup frames (leftovers) and other statuses send nothing.
  ctx.hub.publish('run-a1', 'run.status', { runId: 'run-a1', status: 'failed', reason: 'again' });
  ctx.hub.publish('run-a1', 'run.status', { runId: 'run-a1', status: 'failed', cleanup: 'done', leftovers: [] });
  ctx.hub.publish('run-a1', 'run.status', { runId: 'run-a1', status: 'stopped', reason: null });
  await notifier.idle();
  assert.equal(hitsOn('/shop').length - before, 1);
  assert.deepEqual(await notifier.notify('run-failed', { runId: 'run-a1' }), { status: 'duplicate', key: 'run-failed:run-a1:failed' });
});

test('conformance-failed: only reports with failures, once per report', async () => {
  await store.runs.create({ _id: 'run-c1', name: 'conf-run', status: 'running', baseline: { name: 'shop', revision: 1 } });
  const before = hitsOn('/shop').length;
  ctx.hub.publish('run-c1', 'conformance.finished', { reportId: 'cf-ok', summary: { passed: 3, failed: 0, inconclusive: 0, skipped: 0 } });
  await notifier.idle();
  assert.equal(hitsOn('/shop').length, before);

  ctx.hub.publish('run-c1', 'conformance.finished', { reportId: 'cf-1', summary: { passed: 1, failed: 2, inconclusive: 0, skipped: 0 } });
  ctx.hub.publish('run-c1', 'conformance.finished', { reportId: 'cf-1', summary: { passed: 1, failed: 2, inconclusive: 0, skipped: 0 } });
  await notifier.idle();
  let got = hitsOn('/shop').slice(before);
  assert.equal(got.length, 1);
  assert.match(got[0].body.text, /cf-1/);
  assert.match(got[0].body.text, /conf-run/);
  assert.match(got[0].body.text, /적합성/);
  assert.ok(got[0].body.text.includes('https://sim.test/#/runs/run-c1'));
  assert.deepEqual(got[0].body.blocks, [{ type: 'section', text: { type: 'mrkdwn', text: got[0].body.text } }]);

  ctx.hub.publish('run-c1', 'conformance.finished', { reportId: 'cf-2', summary: { passed: 0, failed: 1, inconclusive: 0, skipped: 0 } });
  await notifier.idle();
  got = hitsOn('/shop').slice(before);
  assert.equal(got.length, 2);
  assert.match(got[1].body.text, /cf-2/);
});

test('protocol-update: alert target-update sends once per protocol@available', async () => {
  const before = hitsOn('/shop').length;
  const alert = { kind: 'target-update', serviceId: 'api', protocolId: 'orders', current: '1.2.0', available: '1.3.0' };
  ctx.hub.publish('run-c1', 'alert', alert);
  ctx.hub.publish('run-c1', 'alert', alert);
  ctx.hub.publish('run-c1', 'alert', { kind: 'something-else', serviceId: 'api' });
  await notifier.idle();
  const got = hitsOn('/shop').slice(before);
  assert.equal(got.length, 1);
  assert.match(got[0].body.text, /orders/);
  assert.match(got[0].body.text, /1\.3\.0/);
  assert.match(got[0].body.text, /conf-run/);
  assert.ok(got[0].body.text.includes('https://sim.test/#/runs/run-c1'));

  ctx.hub.publish('run-c1', 'alert', { ...alert, available: '1.4.0' });
  await notifier.idle();
  assert.equal(hitsOn('/shop').length - before, 2);
});

test('baseline-changed: save publishes hub global baseline.changed and notifies the baseline webhook', async () => {
  const frames = [];
  const off = ctx.hub.on((runId, type, data) => {
    if (type === 'baseline.changed') frames.push([runId, data]);
  });
  try {
    const before = hitsOn('/shop').length;
    const saved = await call('alice', 'PUT', '/shop', { config: YAML_TEXT.replace('1.0.0', '1.1.0'), note: 'bump' });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.revision, 2);
    await notifier.idle();
    assert.deepEqual(frames, [['*', { name: 'shop', revision: 2, actor: 'alice@example.com' }]]);
    const got = hitsOn('/shop').slice(before);
    assert.equal(got.length, 1);
    assert.match(got[0].body.text, /베이스라인/);
    assert.match(got[0].body.text, /shop/);
    assert.match(got[0].body.text, /리비전 2/);
    assert.match(got[0].body.text, /alice@example\.com/);
    assert.ok(got[0].body.text.includes('https://sim.test/#/baselines/shop'));

    // Metadata update publishes too; same revision -> same dedupe key (baseline-changed:shop:2).
    const patched = await call('alice', 'PATCH', '/shop', { description: 'shop baseline' });
    assert.equal(patched.status, 200);
    await notifier.idle();
    assert.deepEqual(frames[1], ['*', { name: 'shop', revision: 2, actor: 'alice@example.com' }]);
    assert.equal(hitsOn('/shop').length - before, 1);

    // Failed saves publish nothing.
    assert.equal((await call('bob', 'PUT', '/shop', { config: YAML_TEXT })).status, 403);
    assert.equal(frames.length, 2);

    // A baseline without a webhook publishes but sends nothing.
    const total = hits.length;
    assert.equal((await call('alice', 'PUT', '/plain', { config: YAML_TEXT })).status, 200);
    await notifier.idle();
    assert.equal(frames.length, 3);
    assert.equal(hits.length, total);
  } finally {
    off();
  }
});

test('no webhook: runs of baselines without settings and runs without a baseline send nothing', async () => {
  await store.runs.create({ _id: 'run-p1', name: 'plain-run', status: 'failed', baseline: { name: 'plain', revision: 1 } });
  await store.runs.create({ _id: 'run-n1', name: 'adhoc', status: 'failed' });
  const total = hits.length;
  ctx.hub.publish('run-p1', 'run.status', { runId: 'run-p1', status: 'failed', reason: 'x' });
  ctx.hub.publish('run-n1', 'run.status', { runId: 'run-n1', status: 'failed', reason: 'x' });
  ctx.hub.publish('run-unknown', 'run.status', { runId: 'run-unknown', status: 'failed', reason: 'x' });
  await notifier.idle();
  assert.equal(hits.length, total);
  assert.equal((await notifier.notify('run-failed', { runId: 'run-n1' })).status, 'no-webhook');
  assert.equal((await notifier.notify('unknown-kind', { runId: 'run-n1' })).status, 'ignored');
});

test('http webhooks are not used unless SIM_NOTIFY_ALLOW_HTTP', async () => {
  await store.runs.create({ _id: 'run-h1', name: 'http-run', status: 'failed', baseline: { name: 'shop', revision: 2 } });
  const total = hits.length;
  ctx.config.notifyAllowHttp = false;
  try {
    assert.equal((await notifier.notify('run-failed', { runId: 'run-h1' })).status, 'no-webhook');
  } finally {
    ctx.config.notifyAllowHttp = true;
  }
  assert.equal(hits.length, total);
});

test('delivery failure: 3 retries (1 s, 4 s, 16 s) then audit notify.failed; the run is unaffected', async () => {
  plan['/broken'] = 'always-500';
  await store.runs.create({ _id: 'run-b1', name: 'broken-run', status: 'failed', baseline: { name: 'broken', revision: 1 } });
  sleeps.length = 0;
  const seenByOthers = [];
  const off = ctx.hub.on((runId, type) => seenByOthers.push(`${runId}:${type}`));
  try {
    assert.doesNotThrow(() => ctx.hub.publish('run-b1', 'run.status', { runId: 'run-b1', status: 'failed', reason: 'boom' }));
    assert.deepEqual(seenByOthers, ['run-b1:run.status'], 'other listeners still get the frame');
    await notifier.idle();
  } finally {
    off();
  }
  assert.equal(hitsOn('/broken').length, 4, 'first attempt + 3 retries');
  assert.deepEqual(sleeps, [1000, 4000, 16000]);
  const failed = await team.audit.list({ action: 'notify.failed' });
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0].target, { kind: 'run', id: 'run-b1' });
  assert.equal(failed[0].detail.kind, 'run-failed');
  assert.equal(failed[0].detail.key, 'run-failed:run-b1:failed');
  assert.equal(failed[0].detail.attempts, 4);
  assert.match(failed[0].detail.error, /500/);
  assert.ok(!JSON.stringify(failed[0]).includes(hookBase), 'the webhook is not audited');
  const run = await store.runs.get('run-b1');
  assert.equal(run.status, 'failed');
  assert.equal(run.name, 'broken-run');

  // The failed key stays deduplicated: no retry storm on repeated frames.
  ctx.hub.publish('run-b1', 'run.status', { runId: 'run-b1', status: 'failed', reason: 'boom' });
  await notifier.idle();
  assert.equal(hitsOn('/broken').length, 4);
});

test('delivery recovers after transient failures without an audit entry', async () => {
  plan['/flaky'] = [500, 503];
  await store.runs.create({ _id: 'run-f1', name: 'flaky-run', status: 'failed', baseline: { name: 'flaky', revision: 1 } });
  sleeps.length = 0;
  const out = await notifier.notify('run-failed', { runId: 'run-f1', reason: 'x' });
  assert.deepEqual(out, { status: 'sent', key: 'run-failed:run-f1:failed' });
  assert.equal(hitsOn('/flaky').length, 3);
  assert.deepEqual(sleeps, [1000, 4000]);
  assert.equal((await team.audit.list({ action: 'notify.failed' })).length, 1);
});

test('publish never waits for a slow or failing webhook', async () => {
  let release;
  gate = { promise: new Promise((r) => { release = r; }) };
  try {
    await store.runs.create({ _id: 'run-b2', name: 'slow-run', status: 'running', baseline: { name: 'broken', revision: 1 } });
    const written = [];
    const res = { write: (s) => { written.push(s); return true; }, end() {}, on() {} };
    const unsub = ctx.hub.subscribe('run-b2', res);
    ctx.hub.publish('run-b2', 'conformance.finished', { reportId: 'cf-slow', summary: { passed: 0, failed: 1 } });
    // SSE delivery happened synchronously; the notifier is parked in its first retry wait.
    assert.equal(written.length, 1);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(hitsOn('/broken').filter((h) => /cf-slow/.test(h.body.text)).length, 1);
    ctx.hub.publish('run-b2', 'run.status', { runId: 'run-b2', status: 'stopping', reason: null });
    assert.equal(written.length, 2);
    unsub();
  } finally {
    gate = null;
    release();
  }
  await notifier.idle();
  assert.equal(hitsOn('/broken').filter((h) => /cf-slow/.test(h.body.text)).length, 4);

  // A webhook that cannot be reached (fetch throws) is a failure, never an exception for the publisher.
  const throwing = createNotifier(ctx, { fetch: async () => { throw new Error('connect ECONNREFUSED'); }, sleep: async () => {} });
  throwing.start();
  try {
    await store.runs.create({ _id: 'run-t1', name: 'throw-run', status: 'failed', baseline: { name: 'shop', revision: 2 } });
    assert.doesNotThrow(() => ctx.hub.publish('run-t1', 'run.status', { runId: 'run-t1', status: 'failed', reason: 'x' }));
    await throwing.idle();
    const failed = await team.audit.list({ action: 'notify.failed' });
    const entry = failed.find((a) => a.target?.id === 'run-t1');
    assert.ok(entry, 'audited');
    assert.match(entry.detail.error, /ECONNREFUSED/);
  } finally {
    throwing.stop();
  }
  await notifier.idle();
});

test('dedupe keys expire after 24 h', async () => {
  const before = hitsOn('/shop').length;
  const frame = { runId: 'run-a1', status: 'failed', reason: 'later' };
  clock += DEDUPE_MS - 1000;
  ctx.hub.publish('run-a1', 'run.status', frame);
  await notifier.idle();
  assert.equal(hitsOn('/shop').length, before, 'still within 24 h');
  clock += 2000;
  ctx.hub.publish('run-a1', 'run.status', frame);
  await notifier.idle();
  assert.equal(hitsOn('/shop').length, before + 1);
});

test('stop unsubscribes from the hub and removing the webhook stops notifications', async () => {
  await store.runs.create({ _id: 'run-s1', name: 'stop-run', status: 'failed', baseline: { name: 'shop', revision: 2 } });
  const before = hits.length;
  notifier.stop();
  ctx.hub.publish('run-s1', 'run.status', { runId: 'run-s1', status: 'failed', reason: 'x' });
  await notifier.idle();
  assert.equal(hits.length, before);
  notifier.start();

  assert.equal((await call('alice', 'PUT', '/shop/notify', { slack: { webhook: null } })).status, 200);
  const raw = await db.collection('sim_baselines').findOne({ _id: 'shop' });
  assert.equal(raw.notify.slack.webhook, null);
  assert.deepEqual((await call('alice', 'GET', '/shop')).body.notify, { slack: { webhook: null } });
  ctx.hub.publish('run-s1', 'run.status', { runId: 'run-s1', status: 'failed', reason: 'x' });
  await notifier.idle();
  assert.equal(hits.length, before);
});
