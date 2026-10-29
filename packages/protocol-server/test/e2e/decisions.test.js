import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { E2E, REPO_ROOT, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
let stack;
let tmp;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 150000);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

async function startRun(config) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await stack.waitForStatus(r.body.runId, ['running']);
  return r.body.runId;
}

async function stopRun(runId) {
  await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
}

/** Polls the run's events until pred(items) returns a truthy value. */
async function eventsUntil(runId, pred, query = '', timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let items = [];
  while (Date.now() < deadline) {
    const r = await stack.api(`/api/sim/runs/${runId}/events?limit=500${query}`);
    items = r.body.items || [];
    const hit = pred(items);
    if (hit) return { items, hit };
    await sleep(500);
  }
  assert.fail(`timeout waiting for events; last=${JSON.stringify(items.map((e) => [e.direction, e.decision, e.request?.path]))}`);
}

const pathOf = (e) => e.request?.path || '';
const moduleRequests = async (runId) => (await stack.call(runId, 'GET', '/__requests')).body;

before(async () => {
  if (!E2E) return;
  tmp = mkdtempSync(join(tmpdir(), 'airsim-e2e-'));
  stack = await startStack();
});

after(async () => {
  if (stack) await stack.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

t('bypass, simulate, reject, 405 and legacy path decisions (store-api 3.4.1)', async () => {
  const runId = await startRun(loadGolden('sim-rest'));
  try {
    // bypass: T base path rewritten to the S base path
    const cats = await stack.call(runId, 'GET', '/v2/categories');
    assert.equal(cats.status, 200, JSON.stringify(cats));
    assert.equal(cats.headers['x-air-decision'], 'bypass');
    const log = await moduleRequests(runId);
    assert.ok(log.some((r) => r.path === '/v1/categories'), JSON.stringify(log));

    const { hit } = await eventsUntil(runId, (items) => {
      const ing = items.find((e) => e.direction === 'ingress' && e.decision === 'bypass' && e.serviceId === 'store-api' && pathOf(e).endsWith('categories') && !e.legacyPath);
      const egr = ing && items.find((e) => e.direction === 'egress' && e.traceId === ing.traceId);
      return egr ? { ing, egr } : null;
    });
    assert.equal(hit.egr.decision, 'passthrough');
    assert.equal(hit.ing.traceId, hit.egr.traceId);

    // simulate: payments does not exist in S 1.1.0
    await stack.call(runId, 'DELETE', '/__requests');
    const pay = await stack.call(runId, 'POST', '/v2/orders/ord-1/payments', { method: 'card', token: 'tok_1' }, { 'Idempotency-Key': '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7' });
    assert.equal(pay.status, 201, JSON.stringify(pay));
    assert.equal(pay.body.orderId, 'ord-1');
    assert.notEqual(pay.body.id, 'ord-1');
    assert.equal(pay.headers['x-air-decision'], 'simulate');
    assert.deepEqual((await moduleRequests(runId)).filter((r) => /payments/.test(r.path)), []);

    // simulate event reason mentions the changed location
    const prod = await stack.call(runId, 'GET', '/v2/products/p-1');
    assert.ok(prod.status < 500, JSON.stringify(prod));
    const { hit: pe } = await eventsUntil(runId, (items) => items.find(
      (e) => e.direction === 'ingress' && e.serviceId === 'store-api' && /products\/p-1/.test(pathOf(e)) && !e.legacyPath,
    ));
    assert.ok(JSON.stringify([pe.decisionReason, pe.causes]).includes('Product.price'), JSON.stringify(pe));

    // reject: removed operation
    const del = await stack.call(runId, 'DELETE', '/v2/products/p-1');
    assert.equal(del.status, 410, JSON.stringify(del));
    assert.deepEqual((await moduleRequests(runId)).filter((r) => r.method === 'DELETE' && /products/.test(r.path)), []);

    // 405 with Allow
    const patch = await stack.call(runId, 'PATCH', '/v2/categories', { a: 1 });
    assert.equal(patch.status, 405, JSON.stringify(patch));
    assert.ok(patch.headers.allow, 'Allow header present');

    // legacy path
    const legacy = await stack.call(runId, 'GET', '/v1/categories');
    assert.equal(legacy.status, 200, JSON.stringify(legacy));
    assert.equal(legacy.headers['x-air-decision'], 'bypass');
    await eventsUntil(runId, (items) => items.find((e) => e.direction === 'ingress' && e.legacyPath === true && e.decision === 'bypass'));
  } finally {
    await stopRun(runId);
  }
});

t('response validation: drift image yields validation against supported', async () => {
  const config = loadGolden('sim-rest', { services: { 'store-api': { image: 'aircode/store-api:3.4.1-drift' } } });
  const runId = await startRun(config);
  try {
    await stack.call(runId, 'GET', '/v2/categories');
    await stack.call(runId, 'GET', '/v2/products/p-1');
    await eventsUntil(runId, (items) => items.some(
      (e) => e.direction === 'ingress' && e.decision === 'bypass'
        && Array.isArray(e.validation) && e.validation.some((v) => v.against === 'supported'),
    ));
  } finally {
    await stopRun(runId);
  }
});

t('declared features: 3.6.0-dev.2 forwards payments to /v1 and validates against target', async () => {
  const config = loadGolden('sim-rest', { services: { 'store-api': { image: 'aircode/store-api:3.6.0-dev.2' } } });
  const runId = await startRun(config);
  try {
    await stack.call(runId, 'DELETE', '/__requests');
    // Deliberately invalid for T (no Idempotency-Key, no token): bypass still forwards it and only
    // records the request violations against the target (only simulate answers 400).
    const pay = await stack.call(runId, 'POST', '/v2/orders/ord-1/payments', { method: 'card' });
    assert.ok(pay.status < 500 && pay.status !== 400, JSON.stringify(pay));
    const log = await moduleRequests(runId);
    assert.ok(log.some((r) => r.path === '/v1/orders/ord-1/payments'), JSON.stringify(log));
    const { hit } = await eventsUntil(runId, (items) => items.find(
      (e) => e.direction === 'ingress' && e.serviceId === 'store-api' && /orders\/ord-1\/payments/.test(pathOf(e)) && e.decision === 'bypass',
    ));
    assert.equal(hit.decidedBy, 'declared');
    assert.ok(Array.isArray(hit.validation), 'validation recorded');
    assert.ok(hit.validation.length > 0 && hit.validation.every((v) => v.against === 'target'), JSON.stringify(hit.validation));
  } finally {
    await stopRun(runId);
  }
});

t('overlay --declare via CLI plan: payments is bypass/declared with source cli', async () => {
  const file = join(tmp, 'sim-rest.yaml');
  writeFileSync(file, YAML.stringify(loadGolden('sim-rest')));
  const cli = await runCli(['plan', file, '--server', stack.adminUrl, '--json',
    '--declare', 'store-api:+POST /orders/*/payments']);
  assert.equal(cli.code, 0, cli.out);
  const res = JSON.parse(cli.out.slice(cli.out.indexOf('{')));
  const svc = res.services.find((s) => (s.serviceId ?? s.id) === 'store-api');
  const op = svc.operations.find((o) => /POST \/orders\/\{[^}]+\}\/payments/.test(o.key));
  assert.ok(op, JSON.stringify(svc.operations.map((o) => o.key)));
  assert.equal(op.decision, 'bypass');
  assert.equal(op.decidedBy, 'declared');
  assert.equal(op.declaredSource, 'cli', JSON.stringify(op));
});

t('floor version: unreleased 1.0.5 warns floor-version (S 1.0.0); 0.9.0 is a prepare error', async () => {
  const withVersion = (v) => loadGolden('sim-rest', (c) => {
    c.services.find((s) => s.id === 'store-api').serves[0].supportedVersion = v;
    return c;
  });
  const ok = await stack.api('/api/sim/plans/preview', { method: 'POST', body: { config: withVersion('1.0.5') } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const svc = ok.body.services.find((s) => s.serviceId === 'store-api');
  assert.ok(svc.warnings.some((w) => w.code === 'floor-version'), JSON.stringify(svc.warnings));
  assert.equal(svc.serves.find((s) => s.protocol === 'Online Store API' || s.name === 'Online Store API').S, '1.0.0');

  const bad = await stack.api('/api/sim/plans/preview', { method: 'POST', body: { config: withVersion('0.9.0') } });
  assert.ok(bad.status >= 400, JSON.stringify(bad.body));
  assert.ok(JSON.stringify(bad.body).includes('supported-version-unreleased') || bad.status === 422, JSON.stringify(bad.body));
});
