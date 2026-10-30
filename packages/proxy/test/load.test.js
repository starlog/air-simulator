// Load mode (docs/m4-contracts.md §X4): driver runLoad (workers, duration, x-air-load header, per-step latency
// percentiles, decision counts from x-air-decision, progress posts, stop), the 'scenario.run' / 'scenario.stop'
// control handlers of main.js and the capture's load sampling.
//
// Contract test: jobs are built by the Protocol Server's buildScenarioJob (relative import: worktrees resolve
// workspace packages to the main checkout) from a plan compiled by the real Plan Compiler from the Designer
// fixtures; the driver runs them against a real in-process proxy ingress in front of an in-process Target.
// Progress posts go through the real ingest client to an ingest stub that validates the body with the server's
// parseLoadProgress (routes/ingest-load.js).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { buildScenarioJob } from '../../protocol-server/server/scenarios/index.js';
import { parseLoadProgress } from '../../protocol-server/server/routes/ingest-load.js';
import { startIngress } from '../src/ingress.js';
import {
  createCapture,
  withLoadSampling,
  isLoadDropped,
  loadEventAlwaysKept,
  loadReportIdOf,
  LOAD_HEADER,
  DEFAULT_LOAD_SAMPLE_RATE,
} from '../src/capture.js';
import { createMatcher } from '../src/matcher.js';
import { createMetrics } from '../src/metrics.js';
import { createIngestClient } from '../src/ingest-client.js';
import { createControlHandlers, createPlanValidators } from '../src/main.js';
import { runLoad, stopLoad, runningLoads, latencyPercentiles, LOAD_HEADER as DRIVER_LOAD_HEADER } from '../src/driver.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const STORE_S = fixture('online-store-api@1.1.0');
const STORE_T = fixture('online-store-api@2.0.0');

const RUN = 'run-load';
const SERVICE = 'store-api';
const TOKEN = 'driver-token';
const TARGET_DELAY_MS = 15;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await sleep(5);
  }
}

// ── in-process Target (the S/T REST API under /v2) ─────────────────────────────

const target = { server: null, seen: [], failEvery: 0, failures: 0, count: 0 };

function targetHandler(req, res) {
  req.resume();
  req.on('end', () => {
    target.seen.push({ method: req.method, url: req.url, headers: req.headers });
    target.count += 1;
    const fail = target.failEvery > 0 && target.count % target.failEvery === 0;
    if (fail) target.failures += 1;
    setTimeout(() => {
      const body = Buffer.from(JSON.stringify(fail ? { code: 'boom', message: 'failure' } : [{ id: 'c1', name: 'Shoes', parentId: null }]));
      res.writeHead(fail ? 500 : 200, { 'content-type': 'application/json', 'content-length': body.length });
      res.end(body);
    }, TARGET_DELAY_MS);
  });
}

function resetTarget(failEvery = 0) {
  target.seen.length = 0;
  target.failEvery = failEvery;
  target.failures = 0;
  target.count = 0;
}

// ── ingest stub: POST /ingest/v1/load/progress validated with the server's parseLoadProgress ─────

const ingestStub = { server: null, frames: [], rejected: [] };

function ingestHandler(req, res) {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'POST' || req.url !== '/ingest/v1/load/progress') return send(404, { error: 'not_found' });
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: 'unauthorized' });
    try {
      ingestStub.frames.push(parseLoadProgress(JSON.parse(Buffer.concat(chunks).toString('utf8'))));
      return send(200, { ok: true });
    } catch (err) {
      ingestStub.rejected.push(String(err?.message || err));
      return send(err?.status || err?.statusCode || 400, { error: err?.code || 'invalid' });
    }
  });
}

// ── proxy ingress stack ────────────────────────────────────────────────────────

/** Fixed random source of the capture's load sampling: 0, 0.01, ..., 0.99, 0, ... (keeps 1 call in 100). */
const sampling = { n: 0 };
const fixedRandom = () => (sampling.n++ % 100) / 100;

let plan;
let ingress;
let ingressPort;
const events = [];
let metrics;
let ingestClient;
let handlers;

before(async () => {
  target.server = http.createServer(targetHandler);
  await new Promise((r) => target.server.listen(0, '127.0.0.1', r));
  ingestStub.server = http.createServer(ingestHandler);
  await new Promise((r) => ingestStub.server.listen(0, '127.0.0.1', r));

  const targetPort = target.server.address().port;
  plan = await compilePlan({
    runId: RUN,
    serviceId: SERVICE,
    revision: 1,
    simulation: { overrides: [], stubs: [] },
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 5000 },
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol', targetPort }], egress: [], peers: {}, ctlGateway: null },
    serves: [{ protocolId: STORE_T.protocolId, name: STORE_T.name, type: STORE_T.type, supported: STORE_S, target: STORE_T }],
  });
  plan.ingress = [{ port: 0, mode: 'protocol', targetPort }];
  // A hand-built plan without capture.loadSampleRate: the capture uses the 0.01 default.
  assert.equal(plan.capture.loadSampleRate, undefined);
  const capture = createCapture(plan, { serviceId: SERVICE, runId: RUN, random: fixedRandom });
  const matcher = createMatcher(plan);
  const validators = createPlanValidators(plan);
  metrics = createMetrics();
  ingress = await startIngress({
    cfg: { serviceId: SERVICE, runId: RUN },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => matcher,
    validator: () => validators,
    capture: () => capture,
    // main.js wraps the ingest client the same way.
    ingest: withLoadSampling({ enqueue: (e) => events.push(e) }),
    metrics,
  });
  ingressPort = ingress.listeners[0].port;

  ingestClient = createIngestClient({ ingestUrl: `http://127.0.0.1:${ingestStub.server.address().port}`, token: TOKEN });
  handlers = createControlHandlers({
    cfg: { serviceId: 'driver', runId: RUN, mode: 'driver' },
    ips: { sim: '127.0.0.1' },
    state: { plan: { protocols: [] } },
    planClient: { get: async () => null },
    ingest: ingestClient,
    metrics: createMetrics(),
    shutdown: () => {},
  });
});

after(async () => {
  await ingress?.close();
  await ingestClient?.close();
  for (const s of [target.server, ingestStub.server]) {
    s?.closeAllConnections?.();
    await new Promise((r) => s.close(r));
  }
});

/** Builds the driver job with the server's builder (plan ingress port = the bound proxy listener). */
function buildJob(scenario, load) {
  const jobPlan = { ...plan, ingress: [{ ...plan.ingress[0], port: ingressPort }] };
  const services = new Map([[SERVICE, { plan: jobPlan, svc: { _id: SERVICE, docker: { simIp: '127.0.0.1' } } }]]);
  return buildScenarioJob({ runId: RUN, scenario, run: { _id: RUN, config: {} }, services, load }).job;
}

const BROWSE = {
  name: 'browse',
  steps: [
    { call: 'GET /categories', service: SERVICE },
    { call: 'GET /products/{productId}', service: SERVICE, request: { path: '/products/p-1' } },
  ],
};

const metricsTotal = () => metrics.snapshot().counters.reduce((n, c) => n + c.count, 0);

test('the server builder produces job.load and the driver header names match the capture', () => {
  const job = buildJob(BROWSE, { concurrency: 3, duration: '2s' });
  assert.deepEqual(job.load, { concurrency: 3, durationMs: 2000, progressMs: 1000 });
  assert.equal(job.steps.length, 2);
  assert.equal(job.steps[0].destination.port, ingressPort);
  assert.equal(DRIVER_LOAD_HEADER, LOAD_HEADER);
  assert.equal(LOAD_HEADER, 'x-air-load');
  assert.equal(DEFAULT_LOAD_SAMPLE_RATE, 0.01);
});

test('scenario.run with job.load: iterations, per-step percentiles, decisions, progress posts, sampled events', async () => {
  resetTarget(0);
  events.length = 0;
  ingestStub.frames.length = 0;
  ingestStub.rejected.length = 0;
  sampling.n = 0;
  const metricsBefore = metricsTotal();
  const reportId = 'sc-load-1';
  const job = buildJob(BROWSE, { concurrency: 4, duration: '1500ms' });
  const started = Date.now();
  const result = await handlers['scenario.run']({ type: 'scenario.run', requestId: 'rq-1', reportId, job });
  const took = Date.now() - started;

  assert.deepEqual(result.results, []);
  const { load } = result;
  assert.deepEqual(Object.keys(load).sort(), ['decisions', 'durationMs', 'errors', 'iterations', 'requests', 'steps', 'stopped'].sort());
  assert.equal(load.stopped, false);
  assert.equal(load.errors, 0);
  assert.ok(load.durationMs >= 1500 && load.durationMs < 1500 + 2000, `durationMs ${load.durationMs}`);
  assert.ok(took < 1500 + 4000, `ack after ${took} ms`);
  assert.ok(load.iterations >= 4, `iterations ${load.iterations}`);

  // Per-step stats: every completed iteration ran both steps; workers cut short at the deadline add at most
  // one extra execution of a step each.
  assert.equal(load.steps.length, 2);
  const [s0, s1] = load.steps;
  assert.deepEqual([s0.step, s0.operation, s1.step, s1.operation], [0, 'GET /categories', 1, 'GET /products/{productId}']);
  for (const s of load.steps) {
    assert.ok(s.count >= load.iterations && s.count <= load.iterations + 4, `count ${s.count} vs iterations ${load.iterations}`);
    assert.equal(s.errors, 0);
    assert.ok(s.p50 > 0 && s.p50 <= s.p95 && s.p95 <= s.p99, JSON.stringify(s));
  }
  // The bypassed step waits for the Target's delay; latencies are milliseconds.
  assert.ok(s0.p50 >= TARGET_DELAY_MS, `p50 ${s0.p50}`);
  assert.ok(s0.p99 < 2000, `p99 ${s0.p99}`);
  assert.equal(load.requests, s0.count + s1.count);

  // Decisions come from the proxy's x-air-decision response header.
  assert.deepEqual(load.decisions, { bypass: s0.count, simulate: s1.count });

  // Every request carried x-air-load: <reportId> (the bypassed ones reached the Target with it).
  assert.equal(target.seen.length, s0.count);
  assert.ok(target.seen.every((r) => r.headers[LOAD_HEADER] === reportId));

  // Progress: at least one interval post plus the final one, all accepted by the server's parser.
  assert.deepEqual(ingestStub.rejected, []);
  assert.ok(ingestStub.frames.length >= 2, `frames ${ingestStub.frames.length}`);
  assert.ok(ingestStub.frames.every((f) => f.reportId === reportId));
  for (let i = 1; i < ingestStub.frames.length; i += 1) {
    assert.ok(ingestStub.frames[i].requests >= ingestStub.frames[i - 1].requests);
    assert.ok(ingestStub.frames[i].elapsedMs >= ingestStub.frames[i - 1].elapsedMs);
  }
  const final = ingestStub.frames.at(-1);
  assert.equal(final.requests, load.requests);
  assert.equal(final.iterations, load.iterations);
  assert.equal(final.errors, 0);
  assert.ok(ingestStub.frames[0].rps > 0);

  // Capture: metrics count every request; only ~1% of the (error-free) load events are enqueued.
  await waitFor(() => metricsTotal() - metricsBefore >= load.requests);
  assert.equal(metricsTotal() - metricsBefore, load.requests);
  const ingressEvents = events.filter((e) => e.kind === 'http' && e.direction === 'ingress');
  assert.equal(ingressEvents.length, Math.ceil(load.requests / 100));
  assert.ok(ingressEvents.every((e) => e.load?.reportId === reportId));
  assert.ok(runningLoads().length === 0);
});

test('scenario.stop ends a running load test; the scenario.run ack carries stopped: true', async () => {
  resetTarget(0);
  ingestStub.frames.length = 0;
  const reportId = 'sc-load-stop';
  const job = buildJob(BROWSE, { concurrency: 2, duration: '60s' });
  const started = Date.now();
  const run = handlers['scenario.run']({ type: 'scenario.run', requestId: 'rq-2', reportId, job });
  await waitFor(() => target.seen.length >= 3);
  assert.deepEqual(runningLoads(), [reportId]);
  const ack = await handlers['scenario.stop']({ type: 'scenario.stop', requestId: 'rq-3', reportId });
  assert.deepEqual(ack, { ok: true, reportId, stopped: true });
  const { load, results } = await run;
  const took = Date.now() - started;
  assert.deepEqual(results, []);
  assert.equal(load.stopped, true);
  assert.ok(took < 5000, `stopped after ${took} ms`);
  assert.ok(load.durationMs < 5000);
  assert.ok(load.requests > 0);
  assert.deepEqual(runningLoads(), []);
  // A stop for a load test that is not running is acknowledged without effect.
  assert.deepEqual(await handlers['scenario.stop']({ type: 'scenario.stop', reportId }), { ok: true, reportId, stopped: false });
  assert.deepEqual(stopLoad('sc-unknown'), { ok: true, reportId: 'sc-unknown', stopped: false });
});

test('scenario.run without job.load keeps the normal scenario ack', async () => {
  resetTarget(0);
  const job = buildJob(BROWSE);
  assert.equal(job.load, undefined);
  const res = await handlers['scenario.run']({ type: 'scenario.run', requestId: 'rq-4', reportId: 'sc-plain', job });
  assert.equal(res.load, undefined);
  assert.deepEqual(res.results.map((r) => r.status), ['passed', 'passed']);
  // Normal scenarios do not mark their requests as load traffic.
  assert.ok(target.seen.every((r) => r.headers[LOAD_HEADER] === undefined));
});

test('load sampling keeps every error and drops ~99% of the other load events (fixed random)', async () => {
  resetTarget(5); // every 5th Target answer is a 500
  events.length = 0;
  sampling.n = 0;
  const reportId = 'sc-load-errors';
  const job = buildJob({ name: 'categories', steps: [{ call: 'GET /categories', service: SERVICE }] }, { concurrency: 4, duration: '1s' });
  const { load } = await runLoad({ reportId, ...job }, {});
  assert.ok(load.requests >= 20, `requests ${load.requests}`);
  // The driver counts the failed steps (status 500 does not match the default 2xx expectation).
  assert.equal(load.errors, target.failures);
  assert.equal(load.steps[0].errors, target.failures);
  assert.equal(load.iterations, load.requests);
  assert.deepEqual(load.decisions, { bypass: load.requests });

  await waitFor(() => events.filter((e) => e.response?.status === 500).length === target.failures);
  await sleep(50);
  const loadEvents = events.filter((e) => e.load?.reportId === reportId);
  const errors = loadEvents.filter((e) => e.response.status >= 400);
  const others = loadEvents.filter((e) => e.response.status < 400);
  assert.equal(errors.length, target.failures);
  const okCount = load.requests - target.failures;
  // Only the non-error events consult the random source: exactly one in 100 is kept.
  assert.equal(sampling.n, okCount);
  assert.equal(others.length, Math.ceil(okCount / 100));
  assert.ok(others.length <= okCount * 0.02 + 1);
});

test('capture: load field, keep rules, plan loadSampleRate, withLoadSampling', async () => {
  const mk = (rate, random = () => 0.5) =>
    createCapture({ revision: 1, capture: rate === undefined ? {} : { loadSampleRate: rate } }, { serviceId: 's', runId: 'r', random });
  const finished = async (capture, { headers = { [LOAD_HEADER]: 'sc-9' }, status = 200, decision, error, validation } = {}) => {
    const rec = capture.startHttp({ method: 'GET', path: '/x', headers });
    if (decision) rec.setDecision({ decision });
    if (error) rec.setError(error, 'failed');
    if (validation) rec.setValidation(validation);
    rec.setResponse(status, { 'content-type': 'application/json' });
    rec.addResponseChunk(Buffer.from('{"a":1}'));
    return rec.finish();
  };

  assert.equal(loadReportIdOf({ 'X-Air-Load': ' sc-1 ' }), 'sc-1');
  assert.equal(loadReportIdOf({}), null);

  // Rate 0: every plain load event is dropped; errors, rejects and violations are kept.
  const none = mk(0);
  const dropped = await finished(none);
  assert.deepEqual(dropped.load, { reportId: 'sc-9' });
  assert.equal(isLoadDropped(dropped), true);
  assert.equal(JSON.stringify(dropped).includes('loadDropped'), false);
  assert.equal(isLoadDropped(await finished(none, { status: 404 })), false);
  assert.equal(isLoadDropped(await finished(none, { decision: 'reject', status: 200 })), false);
  assert.equal(isLoadDropped(await finished(none, { error: 'upstream-unreachable', status: 502 })), false);
  assert.equal(isLoadDropped(await finished(none, { validation: [{ where: 'response', path: '/a', message: 'bad' }] })), false);
  assert.equal(isLoadDropped(await finished(none, { validation: [{ skipped: true, reason: 'timeout' }] })), true);
  // Events without x-air-load are never sampled.
  const plain = await finished(none, { headers: {} });
  assert.equal(plain.load, undefined);
  assert.equal(isLoadDropped(plain), false);

  // Rate 1 keeps everything; an absent rate uses 0.01 against the injected random.
  assert.equal(isLoadDropped(await finished(mk(1))), false);
  assert.equal(isLoadDropped(await finished(mk(undefined, () => 0.009))), false);
  assert.equal(isLoadDropped(await finished(mk(undefined, () => 0.011))), true);
  assert.equal(isLoadDropped(await finished(mk(0.5, () => 0.4))), false);
  assert.equal(isLoadDropped(await finished(mk(0.5, () => 0.6))), true);

  // Message events (JSON-RPC elements) carry load and are sampled the same way.
  const rpc = none.startEvent({ kind: 'jsonrpc', request: { method: 'POST', path: '/rpc', headers: { [LOAD_HEADER]: 'sc-9' }, body: { a: 1 } } });
  rpc.setResponse({ status: 200, body: { result: 1 } });
  const rpcEvent = await rpc.finish();
  assert.deepEqual(rpcEvent.load, { reportId: 'sc-9' });
  assert.equal(isLoadDropped(rpcEvent), true);
  assert.equal(loadEventAlwaysKept({ response: { status: 200, rpcError: { code: -1 } } }), true);

  // withLoadSampling: dropped events are not enqueued; other members are delegated.
  const queued = [];
  const base = { enqueue: (e) => queued.push(e) > 0, post: async (p) => `posted ${p}`, queueLength: () => queued.length };
  const wrapped = withLoadSampling(base);
  assert.equal(wrapped.enqueue(dropped), false);
  assert.equal(wrapped.enqueue(plain), true);
  assert.deepEqual(queued, [plain]);
  assert.equal(await wrapped.post('/x'), 'posted /x');
  assert.equal(wrapped.queueLength(), 1);
});

test('latencyPercentiles uses nearest rank', () => {
  const samples = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.deepEqual(latencyPercentiles(samples), { p50: 50, p95: 95, p99: 99 });
  assert.deepEqual(latencyPercentiles([]), { p50: null, p95: null, p99: null });
  assert.deepEqual(latencyPercentiles([3.14159]), { p50: 3.14, p95: 3.14, p99: 3.14 });
});
