// AC-P1-3: simulation.changedPolicy 'adapt' (M3 §C2, §P1, §X4) and AC-P1-9: stateful simulation (§X3) driven by
// the golden scenario examples/golden-store/scenarios/order-payment.yaml through POST /runs/:id/scenarios (§S16).
// Both runs use examples/golden-store/sim-rest.yaml with store-api 3.4.1 (S = Online Store API 1.1.0 on /v1,
// T = 2.0.0 on /v2).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import YAML from 'yaml';
import { E2E, GOLDEN_DIR, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STORE_API_IMAGE = 'aircode/store-api:3.4.1';
const SCENARIO_FILE = resolve(GOLDEN_DIR, 'scenarios/order-payment.yaml');

let stack;

before(async () => {
  if (E2E) stack = await startStack();
});

after(async () => {
  if (stack) await stack.stop();
});

async function poll(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** sim-rest with store-api pinned to 3.4.1 and extra store-api simulation settings. */
function restConfig(simulation) {
  return loadGolden('sim-rest', (config) => {
    const svc = config.services.find((s) => s.id === 'store-api');
    svc.image = STORE_API_IMAGE; // ignore a STORE_API_IMAGE from the environment
    svc.simulation = { ...(svc.simulation || {}), ...simulation };
    return config;
  });
}

async function startRun(config) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await stack.waitForStatus(r.body.runId, ['running'], 180000);
  return r.body.runId;
}

const stopRun = (runId) => stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});

async function storeOperations(runId) {
  const p = await stack.api(`/api/sim/runs/${runId}/services/store-api/plan`);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const proto = (p.body.protocols || []).find((x) => x.name === 'Online Store API');
  assert.ok(proto, JSON.stringify((p.body.protocols || []).map((x) => x.name)));
  assert.equal(proto.supported?.version, '1.1.0', JSON.stringify(proto.supported));
  return new Map(proto.operations.map((op) => [op.key, op]));
}

async function events(runId, query) {
  const r = await stack.api(`/api/sim/runs/${runId}/events?limit=500&${new URLSearchParams(query)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.items || [];
}

/** Recorded requests of the store-api Target (module-stub GET /__requests), read inside the container. */
function targetRequests(runId) {
  const id = stack.docker([
    'ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
    '--filter', 'label=io.aircode.sim.role=target', '--filter', 'label=io.aircode.sim.service=store-api',
  ]).trim().split('\n')[0];
  assert.ok(id, 'store-api Target container');
  return JSON.parse(stack.docker(['exec', id, 'wget', '-T', '5', '-q', '-O', '-', 'http://127.0.0.1:8080/__requests']));
}

/** Full stored event (the list route omits bodies). */
async function fullEvent(runId, e) {
  const r = await stack.api(`/api/sim/runs/${runId}/events/${encodeURIComponent(e.id ?? e._id)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

const parseBody = (part) => {
  if (!part || part.body === undefined || part.body === null || part.body === '') return undefined;
  if (typeof part.body === 'object') return part.body;
  try { return JSON.parse(part.body); } catch { return undefined; }
};

t('AC-P1-3: changedPolicy adapt: GET /v2/products/p1 reaches the 1.1.0 Target on /v1, client gets price as Money', async () => {
  const runId = await startRun(restConfig({ changedPolicy: 'adapt' }));
  try {
    const ops = await storeOperations(runId);
    const op = ops.get('GET /products/{productId}');
    assert.ok(op, [...ops.keys()].join(', '));
    assert.equal(op.decision, 'adapt', JSON.stringify({ decision: op.decision, change: op.change ?? op.status }));
    // Added operations (no S counterpart) are still simulated.
    assert.equal(ops.get('POST /orders/{orderId}/payments')?.decision, 'simulate');

    const before = targetRequests(runId).length;
    const r = await stack.call(runId, 'GET', '/v2/products/p1');
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(r.headers['x-air-decision'], 'adapt', JSON.stringify(r.headers));
    // T 2.0.0 shape: price is a Money object; the S-only top-level currency is gone; required T fields present.
    assert.ok(r.body && typeof r.body === 'object', JSON.stringify(r.body));
    assert.ok(r.body.price && typeof r.body.price === 'object', `price is not Money: ${JSON.stringify(r.body.price)}`);
    assert.equal(typeof r.body.price.amount, 'string', JSON.stringify(r.body.price));
    assert.equal(Number(r.body.price.amount), 129.9, JSON.stringify(r.body.price));
    assert.equal(r.body.price.currency, 'USD', JSON.stringify(r.body.price));
    assert.equal(r.body.currency, undefined, 'S-only field removed');
    assert.equal(r.body.status, 'active', 'required T field filled');

    // The Target (S 1.1.0) received the request on its /v1 base path.
    const seen = targetRequests(runId).slice(before);
    assert.ok(seen.some((x) => x.method === 'GET' && x.path === '/v1/products/p1'), JSON.stringify(seen));
    assert.ok(!seen.some((x) => String(x.path).startsWith('/v2/')), JSON.stringify(seen));

    // Ingress event: decision adapt, rewrite /v2 -> /v1, transform recorded (price coerced in the response).
    const ev = await poll(async () => (await events(runId, { service: 'store-api', decision: 'adapt' }))
      .find((e) => e.direction === 'ingress' && e.request?.path === '/v2/products/p1' && Array.isArray(e.transform)), 30000,
    'adapt event with transform');
    assert.equal(ev.operationKey, 'GET /products/{productId}');
    assert.equal(ev.response?.status, 200);
    assert.equal(ev.rewrite?.to, '/v1/products/p1', JSON.stringify(ev.rewrite));
    const price = ev.transform.find((x) => x.where === 'response' && x.path === 'price');
    assert.ok(price, JSON.stringify(ev.transform));
    assert.equal(price.action, 'coerced', JSON.stringify(price));
    assert.ok(ev.transform.some((x) => x.where === 'response' && x.path === 'currency' && x.action === 'removed'),
      JSON.stringify(ev.transform));
    assert.ok(!ev.transform.some((x) => x.action === 'failed'), JSON.stringify(ev.transform));
    // The converted answer conforms to T.
    assert.ok(!(ev.validation || []).some((v) => v.where === 'response' && !v.skipped), JSON.stringify(ev.validation));
    const recorded = parseBody((await fullEvent(runId, ev)).response);
    assert.ok(recorded, 'adapted response body recorded');
    assert.equal(typeof recorded.price, 'object', JSON.stringify(recorded.price));
    assert.equal(recorded.price.currency, 'USD', JSON.stringify(recorded.price));
  } finally {
    await stopRun(runId);
  }
});

t('AC-P1-9: stateful + scenarios/order-payment.yaml: captured order id flows into payment and get, every step passed', async () => {
  const runId = await startRun(restConfig({ stateful: true }));
  try {
    const ops = await storeOperations(runId);
    for (const key of ['POST /orders', 'POST /orders/{orderId}/payments', 'GET /orders/{orderId}']) {
      assert.equal(ops.get(key)?.decision, 'simulate', `${key}: ${ops.get(key)?.decision}`);
    }

    const scenario = YAML.parse(readFileSync(SCENARIO_FILE, 'utf8'));
    assert.equal(scenario.name, 'order-payment');
    const r = await stack.api(`/api/sim/runs/${runId}/scenarios`, { method: 'POST', body: { scenario } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const { reportId } = r.body;
    assert.ok(typeof reportId === 'string' && reportId, JSON.stringify(r.body));

    const report = await poll(async () => {
      const g = await stack.api(`/api/sim/runs/${runId}/scenarios/${reportId}`);
      assert.equal(g.status, 200, JSON.stringify(g.body));
      return g.body.status !== 'running' ? g.body : null;
    }, 90000, 'scenario report finished');

    assert.equal(report.kind, 'scenario');
    assert.equal(report.scenario, 'order-payment');
    assert.equal(report.runId, runId);
    assert.equal(report.results.length, 3, JSON.stringify(report.results));
    if (!report.results.every((x) => x.status === 'passed')) {
      // Diagnostics: the ingress events of the failed steps (answer body and request validation).
      await sleep(3000);
      const detail = [];
      for (const res of report.results.filter((x) => x.status === 'failed' && x.traceId)) {
        const evs = await events(runId, { trace: res.traceId });
        detail.push({
          step: res.step,
          events: evs.map((e) => ({
            direction: e.direction, decision: e.decision, path: e.request?.path, requestBody: e.request?.body,
            status: e.response?.status, responseBody: e.response?.body, validation: e.validation,
          })),
        });
      }
      assert.fail(`scenario steps not all passed: ${JSON.stringify(report.results)}\nevents: ${JSON.stringify(detail)}`);
    }
    assert.equal(report.status, 'passed', JSON.stringify(report.summary));
    assert.equal(report.summary.passed, 3);
    assert.equal(report.summary.failed, 0);
    assert.deepEqual(report.results.map((x) => x.operation),
      ['POST /orders', 'POST /orders/{orderId}/payments', 'GET /orders/{orderId}']);
    assert.deepEqual(report.results.map((x) => x.httpStatus), [201, 201, 200], JSON.stringify(report.results));

    const orderId = report.results[0].captured?.orderId;
    assert.ok(typeof orderId === 'string' && orderId, JSON.stringify(report.results[0]));

    // The events of each step (by its trace id) show the captured id flowing through the stateful store.
    const stepEvent = (i) => poll(async () => (await events(runId, { service: 'store-api', trace: report.results[i].traceId }))
      .find((e) => e.direction === 'ingress' && e.response?.status), 30000, `ingress event of step ${i}`)
      .then((e) => fullEvent(runId, e));
    const [create, pay, get] = await Promise.all([0, 1, 2].map(stepEvent));

    assert.equal(create.decision, 'simulate');
    assert.equal(create.request?.path, '/v2/orders');
    assert.deepEqual(create.stateful, { action: 'stored', collection: '/orders', id: orderId }, JSON.stringify(create.stateful));
    const created = parseBody(create.response);
    assert.ok(created, 'order creation response body recorded');
    assert.equal(created.id, orderId);

    assert.equal(pay.decision, 'simulate');
    assert.equal(pay.request?.path, `/v2/orders/${encodeURIComponent(orderId)}/payments`);
    assert.equal(pay.response?.status, 201);
    const payment = parseBody(pay.response);
    assert.ok(payment, 'payment response body captured');
    assert.equal(payment.orderId, orderId, 'payment carries the captured order id');
    assert.equal(payment.status, 'succeeded', 'golden stub merged');

    assert.equal(get.decision, 'simulate');
    assert.equal(get.request?.path, `/v2/orders/${encodeURIComponent(orderId)}`);
    assert.equal(get.response?.status, 200);
    assert.deepEqual(get.stateful, { action: 'found', collection: '/orders', id: orderId }, JSON.stringify(get.stateful));
    const fetched = parseBody(get.response);
    assert.ok(fetched, 'order response body captured');
    assert.equal(fetched.id, orderId);
    assert.deepEqual(fetched, created, 'GET returns the order stored by POST');

    // Stateful store: the same proxy answers the stored order to other clients and 404 for unknown ids.
    const again = await stack.call(runId, 'GET', `/v2/orders/${encodeURIComponent(orderId)}`);
    assert.equal(again.status, 200, JSON.stringify(again));
    assert.equal(again.body.id, orderId);
    const unknown = await stack.call(runId, 'GET', '/v2/orders/ord-does-not-exist');
    assert.equal(unknown.status, 404, JSON.stringify(unknown));
    assert.equal(unknown.body.code, 'not-found');
  } finally {
    await stopRun(runId);
  }
});
