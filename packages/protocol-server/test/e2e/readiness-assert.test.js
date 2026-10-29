// Readiness matrix (AC-P1-1), protocol scope split (AC-P1-11) and the CI assert gate (AC-P1-10) end to end.
// Docker + MongoDB; runs only with AIRSIM_E2E=1.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { E2E, REPO_ROOT, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const here = dirname(fileURLToPath(import.meta.url));
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
const DESIGNER = resolve(here, '../fixtures/designer');
const sfx = randomBytes(3).toString('hex');
const BASELINE = `store-v2-ready-${sfx}`;
const SCOPE_BASELINE = `store-scope-${sfx}`;
const PROTOCOL = 'Online Store API';
const VERSION = '2.0.0';

const PAY_POST = 'POST /orders/{orderId}/payments';
const PAY_GET = 'GET /orders/{orderId}/payments';
const UNVERIFIED = ['GET /categories', 'GET /products/{productId}/reviews', 'POST /products/{productId}/reviews'];

let stack;
let tmp;
const started = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Operation keys and tags of an Online Store API snapshot (fixture facts). */
function snapshotOps(version) {
  const doc = JSON.parse(readFileSync(join(DESIGNER, `online-store-api@${version}.json`), 'utf8'));
  return doc.spec.endpoints.map((e) => ({ key: `${e.method.toUpperCase()} ${e.path}`, tags: e.tags || [] }));
}
const T_OPS = snapshotOps(VERSION);
const S_OPS = snapshotOps('1.1.0');
const T_KEYS = T_OPS.map((o) => o.key);
/** Tags of an operation key (T first, S for operations removed in T). */
const tagsOf = (key) => (T_OPS.find((o) => o.key === key) || S_OPS.find((o) => o.key === key))?.tags || [];

function runCli(args) {
  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp };
  delete env.AIRSIM_TOKEN;
  delete env.AIRSIM_SERVER;
  return new Promise((done) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 120000);
    p.on('close', (code) => { clearTimeout(timer); done({ code, out }); });
  });
}

async function waitFor(fn, timeoutMs = 60000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function startRun(body) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  started.push(r.body.runId);
  return r.body.runId;
}

async function stopRun(runId) {
  const r = await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
  assert.ok(r.status < 300, JSON.stringify(r.body));
  await stack.waitForStatus(runId, ['stopped'], 120000);
}

async function createBaseline(name, config) {
  const r = await stack.api('/api/sim/baselines', { method: 'POST', body: { name, config, note: 'e2e readiness' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}

async function conformance(runId, body) {
  const r = await stack.api(`/api/sim/runs/${runId}/conformance`, { method: 'POST', body });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const { reportId } = r.body;
  return waitFor(async () => {
    const rep = await stack.api(`/api/sim/runs/${runId}/conformance/${reportId}`);
    return rep.status === 200 && rep.body.finishedAt ? rep.body : null;
  }, 120000, `conformance report ${reportId}`);
}

async function readiness(baseline) {
  const q = new URLSearchParams({ baseline, protocol: PROTOCOL, version: VERSION });
  return stack.api(`/api/sim/readiness?${q}`);
}

/** Polls the readiness matrix until `ok(body)` holds (recordings are asynchronous). */
async function readinessWhen(baseline, ok, label) {
  let last;
  try {
    return await waitFor(async () => {
      last = await readiness(baseline);
      return last.status === 200 && ok(last.body) ? last.body : null;
    }, 60000, label);
  } catch (err) {
    err.message += `; last=${last?.status} ${JSON.stringify(last?.body)}`;
    throw err;
  }
}

const cellsOf = (m, op) => m.cells.filter((c) => c.operation === op);

async function assertSummary(runId) {
  const r = await stack.api(`/api/sim/runs/${runId}/assert?service=store-api`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.runId, runId);
  assert.equal(r.body.services.length, 1, JSON.stringify(r.body));
  return r.body.services[0];
}

const cliAssert = (runId) => runCli(['assert', runId, '--server', stack.adminUrl, '--service', 'store-api',
  '--max-simulate-ratio', '0', '--conformance', 'pass']);

/** sim-rest without store-web (not needed here), with the given store-api image and payments fixtures. */
function storeConfig(image) {
  return loadGolden('sim-rest', (config) => {
    config.services = config.services.filter((s) => s.id !== 'store-web');
    config.services.find((s) => s.id === 'store-api').image = image;
    config.conformance.fixtures.push(
      {
        operation: PAY_POST,
        request: {
          path: '/orders/ord-1/payments',
          headers: { 'Idempotency-Key': '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7' },
          body: { method: 'card', token: 'tok_1' },
        },
      },
      { operation: PAY_GET, request: { path: '/orders/ord-1/payments' } },
    );
    return config;
  });
}

before(async () => {
  if (!E2E) return;
  tmp = mkdtempSync(join(tmpdir(), 'airsim-e2e-readiness-'));
  stack = await startStack();
});

after(async () => {
  if (stack) {
    for (const id of started) {
      try { await stack.api(`/api/sim/runs/${id}/stop`, { method: 'POST', body: {} }); } catch { /* ignore */ }
    }
    await stack.stop();
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

t('AC-P1-1 + AC-P1-10: 3.4.1 then 3.6.0-dev.2 (+ payments conformance) on one baseline; assert fails on 3.4.1', async () => {
  await createBaseline(BASELINE, storeConfig('aircode/store-api:3.4.1'));

  // Run 1: store-api 3.4.1 (S = 1.1.0, T = 2.0.0).
  const run1 = await startRun({ baseline: BASELINE });
  const r1 = await stack.waitForStatus(run1, ['running']);
  assert.equal(r1.baseline?.name, BASELINE, JSON.stringify(r1.baseline));

  // AC-P1-10 (negative): 3.4.1 simulates changed/added operations and has no conformance report.
  const s1 = await assertSummary(run1);
  assert.ok(s1.simulateRatio > 0, JSON.stringify(s1));
  assert.equal(s1.conformance.status, 'none', JSON.stringify(s1));
  const cli1 = await cliAssert(run1);
  assert.equal(cli1.code, 8, cli1.out);
  assert.match(cli1.out, /단언 실패/);

  await stopRun(run1);
  const m1 = await readinessWhen(BASELINE, (m) => m.cells.length === T_KEYS.length && m.cells.every((c) => c.evidence.runId === run1),
    'readiness of run 1');
  assert.deepEqual(m1.protocol, { id: m1.protocol.id, name: PROTOCOL, version: VERSION });
  assert.equal(m1.baseline, BASELINE);
  for (const op of [PAY_POST, PAY_GET]) {
    const [c] = cellsOf(m1, op);
    assert.equal(c?.state, 'simulated', `${op} on 3.4.1: ${JSON.stringify(c)}`);
    assert.equal(c.releaseVersion, '3.4.1');
  }

  // Run 2: store-api 3.6.0-dev.2 (1.1.0 + declared 2.0.0 payments) on the same baseline.
  const run2 = await startRun({ baseline: BASELINE, overlay: { images: { 'store-api': 'aircode/store-api:3.6.0-dev.2' } } });
  const r2 = await stack.waitForStatus(run2, ['running']);
  assert.equal(r2.baseline?.name, BASELINE, JSON.stringify(r2.baseline));

  const report = await conformance(run2, { service: 'store-api', select: ['tag:Payments'], includeUnsafe: true });
  for (const op of [PAY_POST, PAY_GET]) {
    const res = report.results.find((x) => x.operation === op);
    assert.equal(res?.status, 'passed', `${op}: ${JSON.stringify(report.results)}`);
  }
  assert.equal(report.summary.failed, 0, JSON.stringify(report.summary));

  // The finished report alone records the module (before the run stops).
  await readinessWhen(BASELINE, (m) => [PAY_POST, PAY_GET].every((op) => cellsOf(m, op)[0]?.state === 'verified'),
    'payments verified after conformance');

  await stopRun(run2);
  const m = await readinessWhen(BASELINE,
    (x) => x.cells.length === T_KEYS.length
      && x.cells.every((c) => c.evidence.runId === run2 && c.releaseVersion === '3.6.0-dev.2'),
    'readiness of run 2');

  // Matrix of Online Store API 2.0.0 (operations from the catalog, one owner module).
  assert.deepEqual(m.protocol, { id: m.protocol.id, name: PROTOCOL, version: VERSION });
  assert.deepEqual([...m.operations].sort(), [...T_KEYS].sort());
  assert.deepEqual(m.modules, ['store-api']);
  assert.equal(m.cells.length, T_KEYS.length, JSON.stringify(m.cells));
  const run2Doc = (await stack.api(`/api/sim/runs/${run2}`)).body;
  const imageId = (run2Doc.services || []).find((s) => s.serviceId === 'store-api')?.image?.id;
  for (const op of T_KEYS) {
    const cells = cellsOf(m, op);
    assert.equal(cells.length, 1, `${op}: ${JSON.stringify(cells)}`);
    const [c] = cells;
    assert.equal(c.serviceId, 'store-api');
    assert.equal(c.serverName, 'store-api');
    if (imageId) assert.equal(c.imageId, imageId, op);
    assert.ok(c.evidence.at, `${op} evidence.at`);
    let want = 'simulated';
    if (op === PAY_POST || op === PAY_GET) want = 'verified';
    else if (UNVERIFIED.includes(op)) want = 'unverified';
    assert.equal(c.state, want, `${op}: ${JSON.stringify(c)}`);
    if (want === 'verified') assert.equal(c.evidence.reportId, report._id ?? report.reportId, op);
  }
  assert.ok(cellsOf(m, 'POST /products/{productId}/archive')[0], 'archive cell');
  assert.deepEqual(m.progress, { verified: 2, total: T_KEYS.length });
  const remaining = T_KEYS.filter((op) => op !== PAY_POST && op !== PAY_GET);
  assert.deepEqual(m.remaining.map((x) => x.operation).sort(), [...remaining].sort());
  for (const x of m.remaining) assert.equal(x.serviceId, 'store-api', JSON.stringify(x));
});

t('AC-P1-10: assert passes on 3.6.0 after a passing conformance (API and CLI)', async () => {
  const runId = await startRun({ config: storeConfig('aircode/store-api:3.6.0') });
  await stack.waitForStatus(runId, ['running']);

  const before = await assertSummary(runId);
  assert.equal(before.simulateRatio, 0, JSON.stringify(before));
  assert.equal(before.conformance.status, 'none');
  const cliBefore = await cliAssert(runId);
  assert.equal(cliBefore.code, 8, `no conformance yet must fail: ${cliBefore.out}`);

  const report = await conformance(runId, { service: 'store-api' });
  assert.equal(report.summary.failed, 0, JSON.stringify(report.results.filter((x) => x.status === 'failed')));
  assert.ok(report.summary.passed > 0, JSON.stringify(report.summary));

  const s = await assertSummary(runId);
  assert.equal(s.simulateRatio, 0, JSON.stringify(s));
  assert.equal(s.simulate, 0);
  assert.equal(s.reject, 0);
  assert.equal(s.bypass, s.operations);
  assert.equal(s.conformance.status, 'pass', JSON.stringify(s.conformance));
  assert.equal(s.conformance.reportId, report._id ?? report.reportId);

  const cli = await cliAssert(runId);
  assert.equal(cli.code, 0, cli.out);
  assert.match(cli.out, /단언 통과/);
  const json = await runCli(['assert', runId, '--server', stack.adminUrl, '--service', 'store-api',
    '--max-simulate-ratio', '0', '--conformance', 'pass', '--json']);
  assert.equal(json.code, 0, json.out);
  const parsed = JSON.parse(json.out.slice(json.out.indexOf('{')));
  assert.equal(parsed.passed, true, json.out);

  await stopRun(runId);
});

t('AC-P1-11: scope-split plans hold only their scope; readiness owners follow the scope', async () => {
  const scopes = { catalog: ['Catalog', 'Reviews'], order: ['Orders', 'Payments', 'Customers'] };
  const config = loadGolden('scope-split', (c) => {
    for (const s of c.services) s.image = 'aircode/store-api:3.6.0';
    return c;
  });
  for (const s of config.services) {
    assert.deepEqual(s.serves[0].scope.include, scopes[s.id].map((x) => `tag:${x}`), 'fixture scope');
  }
  await createBaseline(SCOPE_BASELINE, config);
  const runId = await startRun({ baseline: SCOPE_BASELINE });
  await stack.waitForStatus(runId, ['running']);

  const owner = (key) => Object.keys(scopes).find((id) => tagsOf(key).some((tag) => scopes[id].includes(tag)));
  for (const id of Object.keys(scopes)) {
    const p = await stack.api(`/api/sim/runs/${runId}/services/${id}/plan`);
    assert.equal(p.status, 200, JSON.stringify(p.body));
    const proto = (p.body.protocols || []).find((x) => x.name === PROTOCOL);
    assert.ok(proto, `${id}: ${JSON.stringify((p.body.protocols || []).map((x) => x.name))}`);
    const keys = proto.operations.map((o) => o.key);
    for (const k of keys) assert.equal(owner(k), id, `${id} plan has out-of-scope ${k} (${tagsOf(k)})`);
    const mine = T_KEYS.filter((k) => owner(k) === id);
    for (const k of mine) assert.ok(keys.includes(k), `${id} plan misses ${k}`);
    assert.ok(proto.scope, `${id} plan has scope`);
    const others = T_KEYS.filter((k) => owner(k) !== id);
    for (const k of others) assert.ok(proto.scope.outOfScope.includes(k), `${id} outOfScope misses ${k}`);
  }

  await stopRun(runId);
  const m = await readinessWhen(SCOPE_BASELINE,
    (x) => x.cells.length === T_KEYS.length && x.cells.every((c) => c.evidence.runId === runId),
    'readiness of the scope-split run');
  assert.deepEqual(m.modules, ['catalog', 'order']);
  assert.deepEqual([...m.operations].sort(), [...T_KEYS].sort());
  assert.equal(m.cells.length, T_KEYS.length, JSON.stringify(m.cells));
  for (const op of T_KEYS) {
    const cells = cellsOf(m, op);
    assert.equal(cells.length, 1, `${op}: ${JSON.stringify(cells)}`);
    assert.equal(cells[0].serviceId, owner(op), `${op} owner`);
    // 3.6.0 serves 2.0.0: every operation is an unchanged bypass without a conformance report.
    assert.equal(cells[0].state, 'unverified', `${op}: ${JSON.stringify(cells[0])}`);
    assert.equal(cells[0].releaseVersion, '3.6.0');
  }
  assert.deepEqual(m.progress, { verified: 0, total: T_KEYS.length });
  assert.equal(m.remaining.length, T_KEYS.length);
  for (const x of m.remaining) assert.equal(x.serviceId, owner(x.operation), JSON.stringify(x));
});
