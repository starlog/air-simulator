// RunDashboardPage render test against recorded server responses: run + layout (produced by the real
// layout service from the recorded run and service plan) + metrics + coverage, live service.status
// updates over the (fake) SSE stream, and owner/member control buttons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLayoutService } from '../../server/layout/index.js';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const run = loadFixture('run');
const plan = loadFixture('service-plan');
const ops = loadFixture('run-metrics-ops');
const peers = loadFixture('run-metrics-peers');
const coverage = loadFixture('run-coverage');
const me = loadFixture('me');
const RUN_ID = run.body.runId;
const owner = me.body.user;

/** A different member: derived from the recorded user with another id/email. */
const member = { ...clone(owner), id: `${owner.id.slice(0, -4)}beef`, email: 'bob@team.test', name: 'Bob' };

/** GET /runs/:id/layout as served by the real layout service over the recorded documents. */
function layoutService(getRun) {
  return createLayoutService({
    store: {
      runs: { get: async () => getRun().body },
      services: { listByRun: async () => getRun().body.services },
      plans: { latest: async (_runId, serviceId) => (serviceId === plan.body.serviceId ? clone(plan.body) : null) },
    },
  });
}

function fixtures(getRun = () => run) {
  const base = `/api/sim/runs/${RUN_ID}`;
  const layout = layoutService(getRun);
  return fixtureFetch({
    [`GET ${base}`]: () => getRun(),
    [`GET ${base}/layout`]: () => layout.get(RUN_ID),
    // The dashboard asks for the last minutes (from = now - 5 min): operations for KPIs/widgets, peers for widgets/topology.
    [`GET ${base}/metrics?*`]: (req) => {
      const q = req.query;
      assert.equal(q.get('step'), '5s');
      assert.ok(q.get('from'), 'from is set');
      if (q.get('groupBy') === 'serviceId,operationKey,decision,statusClass,direction') return ops.body;
      if (q.get('groupBy') === 'serviceId,peer,direction') return peers.body;
      throw new Error(`unexpected metrics query ${req.url}`);
    },
    [`GET ${base}/coverage`]: coverage,
  });
}

const card = (r, serviceId) => r.queryAll('.dash-card').find((c) => r.textOf(c.querySelector('h3')) === serviceId) || null;
const pillOf = (r, serviceId) => r.textOf(card(r, serviceId).querySelector('header .pill'));

test('RunDashboardPage: recorded run renders from the layout and a service.status SSE event updates the status pill', async () => {
  assert.equal(run.body.owner.id, owner.id, 'the recorded run belongs to the recorded user');
  const api = run.body.services.find((s) => s.serviceId === 'store-api');
  assert.equal(typeof api.image, 'object', 'service image is an object { ref, id, ... }');
  let current = run;
  const r = await renderPage('pages/RunDashboardPage.jsx', {
    hash: `#/runs/${RUN_ID}`,
    props: { runId: RUN_ID, me: owner },
    fetch: fixtures(() => current),
  });
  try {
    await r.waitFor(() => card(r, 'store-api'));
    assert.equal(pillOf(r, 'store-api'), api.status);
    assert.ok(r.text().includes(run.body.owner.email), 'owner shown as email');
    assert.ok(r.text().includes(api.image.ref.split('/').pop()), 'image tag of the object image');
    assert.ok(!r.text().includes('[object Object]'));
    // Every non-driver service has a card; the layout and both metrics queries were requested.
    for (const s of run.body.services.filter((x) => x.serviceId !== 'driver')) assert.ok(card(r, s.serviceId), s.serviceId);
    assert.ok(r.requests.some((q) => q.url === `/api/sim/runs/${RUN_ID}/layout`));
    assert.ok(r.query('[data-testid="topology"]'), 'topology panel');
    // KPI row in layout.kpis order.
    assert.deepEqual(r.queryAll('.dash-kpi').map((k) => k.getAttribute('data-kpi')), ['rps', 'errorRate', 'p95', 'decisionRatio', 'ingestLag', 'dropped', 'auditViolations']);
    // Metrics: the counters of store-web come from the recorded series.
    const webCalls = ops.body.series.filter((row) => row.group.serviceId === 'store-web').reduce((n, row) => n + row.count, 0);
    assert.ok(webCalls > 0);
    await r.waitFor(() => r.textOf(card(r, 'store-web').querySelector('.dash-counters')).includes(`호출 ${webCalls}`));
    // The store-api card shows the plan gap (simulate / reject of total) and its REST widgets.
    const gapOps = plan.body.protocols.flatMap((p) => p.operations);
    const sim = gapOps.filter((o) => o.decision === 'simulate').length;
    const rej = gapOps.filter((o) => o.decision === 'reject').length;
    assert.ok(r.textOf(card(r, 'store-api').querySelector('.dash-gap')).includes(`시뮬레이션 ${sim} / 거부 ${rej} (전체 ${gapOps.length})`));
    await r.waitFor(() => card(r, 'store-api').querySelector('[data-widget="statusCodes"]'));
    await r.waitFor(() => r.text().includes('실시간'));

    // The server publishes service.status { serviceId, status, reason } and the page reloads the run.
    const next = clone(run);
    next.body.services.find((s) => s.serviceId === 'store-api').status = 'unhealthy';
    current = next;
    await r.sse(RUN_ID).emit('service.status', { serviceId: 'store-api', status: 'unhealthy', reason: 'healthcheck failed' });
    assert.equal(pillOf(r, 'store-api'), 'unhealthy', 'updated at once');
    assert.ok(card(r, 'store-api').querySelector('.pill-unhealthy'));
    await r.waitFor(() => r.requests.filter((q) => q.url === `/api/sim/runs/${RUN_ID}`).length >= 2);
    // layout.updated -> the layout (now reporting unhealthy) is fetched again; the pill stays.
    await r.sse(RUN_ID).emit('layout.updated', { runId: RUN_ID, revision: 2 });
    await r.waitFor(() => r.requests.filter((q) => q.url === `/api/sim/runs/${RUN_ID}/layout`).length >= 2);
    await r.flush(20);
    assert.equal(pillOf(r, 'store-api'), 'unhealthy');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('RunDashboardPage: stop/restart shown for the owner', async () => {
  const r = await renderPage('pages/RunDashboardPage.jsx', { props: { runId: RUN_ID, me: owner }, fetch: fixtures() });
  try {
    await r.waitFor(() => card(r, 'store-api'));
    assert.equal(run.body.status, 'running');
    assert.ok(r.byText('Run 중지', 'button'), 'stop button for the owner');
    const restarts = r.queryAll('.dash-card button').filter((b) => r.textOf(b) === '재시작');
    assert.equal(restarts.length, r.queryAll('.dash-card').length, 'restart on every card');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('RunDashboardPage: stop/restart hidden for a member viewer (narrow width)', async () => {
  const r = await renderPage('pages/RunDashboardPage.jsx', { width: 420, props: { runId: RUN_ID, me: member }, fetch: fixtures() });
  try {
    await r.waitFor(() => card(r, 'store-api'));
    assert.equal(r.byText('Run 중지', 'button'), null);
    assert.equal(r.queryAll('.dash-card button').filter((b) => r.textOf(b) === '재시작').length, 0);
    assert.ok(r.text().includes(run.body.owner.email));
    // One column below 768px: every card spans the single column.
    assert.equal(r.query('.dash-cards').getAttribute('data-cols'), '1');
    for (const c of r.queryAll('.dash-card')) assert.ok(['1', 'full'].includes(c.getAttribute('data-span')));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
