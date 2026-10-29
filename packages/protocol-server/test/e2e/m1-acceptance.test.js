// M1 acceptance criteria not covered by the other E2E files (PRD §13.1):
// AC-4 stub merge, AC-18 heartbeat violation counters, AC-21 OPTIONS synthesis,
// AC-22 ring-buffer overflow, AC-31 conformance auth failure via `airsim conform`, AC-48 export masking.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E, REPO_ROOT, startStack, loadGolden } from './helpers.js';
import { createValidator } from '../../../proxy/src/validate.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
const SNAPSHOT = JSON.parse(readFileSync(
  join(REPO_ROOT, 'packages/protocol-server/test/fixtures/designer/online-store-api@2.0.0.json'), 'utf8',
));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let stack;

function runCli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
  });
}

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${what}`);
}

async function startRun(s, config) {
  const r = await s.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await s.waitForStatus(r.body.runId, ['running']);
  return r.body.runId;
}

const stopRun = (s, runId) => s.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });

async function events(s, runId, query) {
  const r = await s.api(`/api/sim/runs/${runId}/events?limit=500&${new URLSearchParams(query)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.items;
}

before(async () => {
  if (E2E) stack = await startStack();
});
after(async () => {
  if (stack) await stack.stop();
});

t('AC-4 / AC-21 / AC-48: payment stub merge, OPTIONS synthesis, masked export', async () => {
  const runId = await startRun(stack, loadGolden('sim-rest'));
  try {
    // AC-4: simulated 201 that satisfies the T Payment schema, stub merged, orderId echoed.
    const pay = await stack.call(runId, 'POST', '/v2/orders/ord-9/payments',
      { method: 'card', token: 'tok_1' },
      { Authorization: 'Bearer secret-abcd', 'Idempotency-Key': '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7' });
    assert.equal(pay.status, 201, JSON.stringify(pay));
    assert.equal(pay.headers['x-air-decision'], 'simulate');
    assert.equal(pay.body.status, 'succeeded', 'stub body merged');
    assert.equal(pay.body.orderId, 'ord-9');
    assert.notEqual(pay.body.id, 'ord-9');
    const ep = SNAPSHOT.spec.endpoints.find((e) => e.method === 'POST' && e.path === '/orders/{orderId}/payments');
    const violations = createValidator(SNAPSHOT.spec.models).validateResponse(
      { key: 'POST /orders/{orderId}/payments', target: ep }, 201, 'application/json', Buffer.from(JSON.stringify(pay.body)), {},
    );
    assert.deepEqual(violations, [], 'synthesized body satisfies the T Payment schema');
    // An invalid request to a simulated operation is answered with 400, like a strict T server.
    const invalid = await stack.call(runId, 'POST', '/v2/orders/ord-9/payments', { method: 'card' });
    assert.equal(invalid.status, 400, JSON.stringify(invalid));
    assert.equal(invalid.body.code, 'request-invalid');

    // AC-21: OPTIONS on a path without a bypass operation is synthesized.
    const opt = await stack.call(runId, 'OPTIONS', '/v2/products');
    assert.equal(opt.status, 204, JSON.stringify(opt));
    assert.match(String(opt.headers.allow || ''), /GET/);
    assert.match(String(opt.headers.allow || ''), /POST/);

    // AC-48: exports for service=store-api, decision=simulate carry only those events, masked.
    await waitFor(async () => (await events(stack, runId, { service: 'store-api', decision: 'simulate' })).length, 30000, 'simulate event');
    const q = 'service=store-api&decision=simulate';
    const nd = await (await fetch(`${stack.adminUrl}/api/sim/runs/${runId}/events/export?format=ndjson&${q}`)).text();
    const lines = nd.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(lines.length > 0);
    assert.ok(lines.every((e) => e.serviceId === 'store-api' && e.decision === 'simulate'));
    const har = await (await fetch(`${stack.adminUrl}/api/sim/runs/${runId}/events/export?format=har&${q}`)).text();
    for (const [name, text] of [['ndjson', nd], ['har', har]]) {
      assert.ok(!text.includes('secret-abcd'), `${name} must not contain the raw token`);
      assert.ok(text.includes('****abcd'), `${name} carries the masked token`);
    }
  } finally {
    await stopRun(stack, runId);
  }
});

t('AC-18: response violations against S raise the heartbeat violation counters', async () => {
  const config = loadGolden('sim-rest', { services: { 'store-api': { image: 'aircode/store-api:3.4.1-drift' } } });
  const runId = await startRun(stack, config);
  try {
    for (let i = 0; i < 3; i += 1) await stack.call(runId, 'GET', '/v2/categories');
    const ev = await waitFor(async () => {
      const items = await events(stack, runId, { service: 'store-api', direction: 'ingress', decision: 'bypass' });
      return items.find((e) => (e.validation || []).some((v) => !v.skipped && v.against === 'supported'));
    }, 30000, 'bypass event with validation against supported');
    assert.ok(ev);
    const sum = await waitFor(async () => {
      const m = await stack.api(`/api/sim/runs/${runId}/metrics?step=1m&groupBy=service`);
      const n = (m.body.series || [])
        .filter((r) => r.group?.serviceId === 'store-api')
        .reduce((a, r) => a + (r.violations?.response || 0), 0);
      return n > 0 ? n : null;
    }, 30000, 'heartbeat response violation counter');
    assert.ok(sum >= 1);
  } finally {
    await stopRun(stack, runId);
  }
});

t('AC-31: `airsim conform` passes with the test token and fails with auth when it is missing', async () => {
  const withAuth = loadGolden('sim-rest', { services: { 'store-api': { env: { DB_URL: 'x', REQUIRE_BEARER: 'test-token' } } } });
  withAuth.conformance.fixtures.push({ operation: 'GET /products/{productId}/reviews', request: { path: '/products/p-1001/reviews' } });
  const runId = await startRun(stack, withAuth);
  try {
    const ok = await runCli(['conform', runId, '--service', 'store-api', '--server', stack.adminUrl]);
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /실패 0/);
  } finally {
    await stopRun(stack, runId);
  }

  const noAuth = structuredClone(withAuth);
  delete noAuth.conformance.auth;
  const runId2 = await startRun(stack, noAuth);
  try {
    const bad = await runCli(['conform', runId2, '--service', 'store-api', '--server', stack.adminUrl]);
    assert.equal(bad.code, 1, bad.out);
    const list = (await stack.api(`/api/sim/runs/${runId2}/conformance`)).body.items;
    const report = list[0];
    assert.ok(report.results.some((r) => r.status === 'failed' && r.reason === 'auth'), JSON.stringify(report.results));
  } finally {
    await stopRun(stack, runId2);
  }
});

t('AC-22: ring buffer overflow reports dropped events while traffic keeps flowing', async () => {
  // The disk spool (M3) would keep these events; turn it off to exercise ring-buffer dropping.
  const small = await startStack({ proxyRingSize: 20, proxyHeartbeatMs: 1000, proxySpool: false });
  let runId;
  try {
    runId = await startRun(small, loadGolden('sim-rest'));
    await small.pauseIngest();
    let served = 0;
    try {
      for (let i = 0; i < 60; i += 10) {
        const res = await Promise.all(Array.from({ length: 10 }, () => small.call(runId, 'GET', '/v2/categories')));
        served += res.filter((r) => r.status === 200).length;
      }
    } finally {
      await small.resumeIngest();
    }
    assert.equal(served, 60, 'requests are served while ingest is down');
    const dropped = await waitFor(async () => {
      const run = (await small.api(`/api/sim/runs/${runId}`)).body;
      const n = (run.services || []).reduce((a, s) => a + (s.proxy?.dropped || 0), 0);
      return n > 0 ? n : null;
    }, 30000, 'dropped counter via heartbeat');
    assert.ok(dropped > 0);
  } finally {
    if (runId) await stopRun(small, runId);
    await small.stop();
  }
});
