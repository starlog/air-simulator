import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { E2E, REPO_ROOT, GOLDEN_DIR, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
let stack;
let tmp;
let otherCwd;
const started = [];

function runCli(args, cwd = REPO_ROOT) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 150000);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function startRun(config) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  started.push(r.body.runId);
  return r.body.runId;
}

async function stopRun(runId) {
  await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
}

async function listEvents(runId, query = '') {
  const r = await stack.api(`/api/sim/runs/${runId}/events?limit=500${query}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return Array.isArray(r.body) ? r.body : r.body.items || r.body.events || [];
}

async function waitFor(fn, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(500);
  }
  throw new Error('timeout waiting for condition');
}

async function conformance(runId, body) {
  const r = await stack.api(`/api/sim/runs/${runId}/conformance`, { method: 'POST', body });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const reportId = r.body.reportId;
  return waitFor(async () => {
    const rep = await stack.api(`/api/sim/runs/${runId}/conformance/${reportId}`);
    return rep.status === 200 && rep.body.finishedAt ? rep.body : null;
  }, 120000);
}

const resultOf = (report, key) => report.results.find((x) => x.operation === key);

const REVIEWS = 'GET /products/{productId}/reviews';
const POST_REVIEWS = 'POST /products/{productId}/reviews';

/** sim-rest with conformance fixtures for the reviews operations. */
function withReviewFixtures(withProductId = true, image) {
  return loadGolden('sim-rest', (config) => {
    if (image) config.services.find((s) => s.id === 'store-api').image = image;
    if (withProductId) {
      config.conformance.fixtures.push(
        { operation: REVIEWS, request: { path: '/products/p-1001/reviews' } },
        {
          operation: POST_REVIEWS,
          request: { path: '/products/p-1001/reviews', body: { rating: 5, comment: 'ok' } },
        },
      );
    }
    return config;
  });
}

before(async () => {
  if (!E2E) return;
  tmp = mkdtempSync(join(tmpdir(), 'airsim-e2e-'));
  otherCwd = mkdtempSync(join(tmpdir(), 'airsim-e2e-cwd-'));
  stack = await startStack();
});

after(async () => {
  if (stack) {
    for (const id of started) await stopRun(id);
    await stack.stop();
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  if (otherCwd) rmSync(otherCwd, { recursive: true, force: true });
});

t('CLI resolves the relative compatFile; the server validate endpoint rejects it', async () => {
  const copy = join(tmp, 'golden');
  cpSync(GOLDEN_DIR, copy, { recursive: true });
  const file = join(copy, 'sim-rest.yaml');
  const cli = await runCli(['plan', file, '--set', 'STORE_API_IMAGE=aircode/store-api:3.4.1', '--server', stack.adminUrl], otherCwd);
  assert.equal(cli.code, 0, cli.out);

  const text = readFileSync(file, 'utf8');
  const v = await stack.api('/api/sim/configs/validate', { method: 'POST', body: { config: text } });
  const messages = JSON.stringify(v.body.errors || v.body);
  assert.ok(v.body.ok === false || v.status >= 400, messages);
  assert.match(messages, /compatFile/);
});

t('overlay --only: dependsOn kept, others virtual, overlay recorded, unknown service rejected', async () => {
  const baseline = join(GOLDEN_DIR, 'baseline.yaml');
  const bad = await runCli(['up', baseline, '--only', 'nosuch', '--detach', '--server', stack.adminUrl]);
  assert.notEqual(bad.code, 0, bad.out);
  assert.match(bad.out, /unknown service/i);

  const up = await runCli([
    'up', baseline, '--image', 'store-api=aircode/store-api:3.6.0-dev.2',
    '--only', 'store-web,store-api', '--detach', '--json', '--server', stack.adminUrl,
  ]);
  assert.equal(up.code, 0, up.out);
  const created = JSON.parse(up.out.slice(up.out.indexOf('{')));
  const runId = created.runId ?? created.id;
  assert.ok(runId, up.out);
  started.push(runId);

  const run = await stack.waitForStatus(runId, ['running', 'degraded']);
  const byId = Object.fromEntries(run.services.map((s) => [s.serviceId ?? s.id, s]));
  for (const id of ['store-web', 'store-api', 'store-db']) assert.ok(byId[id], `service ${id}`);
  assert.equal(byId['fleet-gw'].virtual, true);

  const targets = (svc) => stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
    '--filter', `label=io.aircode.sim.service=${svc}`, '--filter', 'label=io.aircode.sim.role=target']).trim();
  for (const id of ['store-web', 'store-api', 'store-db']) assert.ok(targets(id), `${id} target container`);
  assert.equal(targets('fleet-gw'), '', 'virtual service has no target');
  const proxies = stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
    '--filter', 'label=io.aircode.sim.service=fleet-gw']).trim();
  assert.ok(proxies, 'fleet-gw has a proxy');

  const overlay = run.config?.overlay;
  assert.ok(overlay, 'config.overlay recorded');
  const text = JSON.stringify(overlay);
  assert.match(text, /3\.6\.0-dev\.2/);
  assert.match(text, /store-web/);

  // Caller-side validation: store-web sends POST /v2/orders without Idempotency-Key.
  const res = await stack.call(runId, 'POST', '/v2/orders', { items: [{ productId: 'p-1001', quantity: 1 }] });
  assert.ok(res, 'call returned');
  const ev = await waitFor(async () => {
    const events = await listEvents(runId);
    return events.find((e) => e.peer?.from === 'store-web'
      && (e.validation || []).some((x) => x.against === 'target' && x.where === 'request'));
  });
  assert.equal(ev.peer.from, 'store-web');

  await stopRun(runId);
});

t('conformance: safe ops pass, unsafe skipped, no-fixture, includeUnsafe, masked auth', async () => {
  const runId = await startRun(withReviewFixtures(true));
  await stack.waitForStatus(runId, ['running']);

  const report = await conformance(runId, { service: 'store-api' });
  assert.equal(resultOf(report, 'GET /categories')?.status, 'passed', JSON.stringify(report.results));
  assert.equal(resultOf(report, REVIEWS)?.status, 'passed', JSON.stringify(report.results));
  const post = resultOf(report, POST_REVIEWS);
  assert.equal(post?.status, 'skipped');
  assert.equal(post?.reason, 'unsafe-skipped');

  const events = await waitFor(async () => {
    const list = await listEvents(runId, '&peer=driver');
    return list.some((e) => e.peer?.from === 'driver') ? list : null;
  });
  const driverEvents = events.filter((e) => e.peer?.from === 'driver');
  assert.ok(driverEvents.length >= 2);
  for (const e of driverEvents) {
    const full = (await stack.api(`/api/sim/runs/${runId}/events/${e._id ?? e.id ?? e.eventId}`)).body;
    const dump = JSON.stringify(full);
    assert.ok(!dump.includes('test-token'), 'Authorization value is masked');
  }

  const unsafe = await conformance(runId, { service: 'store-api', includeUnsafe: true });
  assert.notEqual(resultOf(unsafe, POST_REVIEWS)?.reason, 'unsafe-skipped', JSON.stringify(unsafe.results));
  assert.notEqual(resultOf(unsafe, POST_REVIEWS)?.status, 'skipped', JSON.stringify(unsafe.results));
  await stopRun(runId);
});

t('conformance: missing productId fixture yields no-fixture', async () => {
  const runId = await startRun(withReviewFixtures(false));
  await stack.waitForStatus(runId, ['running']);
  const report = await conformance(runId, { service: 'store-api' });
  const r = resultOf(report, REVIEWS);
  assert.equal(r?.status, 'skipped', JSON.stringify(report.results));
  assert.equal(r.reason, 'no-fixture');
  await stopRun(runId);
});

t('conformance: drift image yields schema-violation', async () => {
  try { stack.docker(['image', 'inspect', 'aircode/store-api:3.4.1-drift']); } catch {
    throw new Error('Missing image aircode/store-api:3.4.1-drift. Run `bash examples/golden-store/fixtures/build.sh`.');
  }
  const runId = await startRun(withReviewFixtures(true, 'aircode/store-api:3.4.1-drift'));
  await stack.waitForStatus(runId, ['running']);
  const report = await conformance(runId, { service: 'store-api' });
  const failed = report.results.filter((x) => x.status === 'failed' && x.reason === 'schema-violation');
  assert.ok(failed.length >= 1, JSON.stringify(report.results));
  await stopRun(runId);
});
