// RunDashboardPage render test against recorded server responses: run + metrics + coverage, live
// service.status updates over the (fake) SSE stream, and owner/member control buttons.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const run = loadFixture('run');
const metrics = loadFixture('run-metrics-ops');
const coverage = loadFixture('run-coverage');
const me = loadFixture('me');
const RUN_ID = run.body.runId;
const owner = me.body.user;

/** A different member: derived from the recorded user with another id/email. */
const member = { ...clone(owner), id: `${owner.id.slice(0, -4)}beef`, email: 'bob@team.test', name: 'Bob' };

function fixtures(getRun = () => run) {
  const base = `/api/sim/runs/${RUN_ID}`;
  return fixtureFetch({
    [`GET ${base}`]: () => getRun(),
    // The dashboard asks for the last minutes (from = now - 5 min) grouped by service and decision.
    [`GET ${base}/metrics`]: {
      query: (q) => q.get('step') === '5s' && /decision/.test(q.get('groupBy') || '') && !!q.get('from'),
      body: metrics.body,
    },
    [`GET ${base}/coverage`]: coverage,
  });
}

const card = (r, serviceId) => r.queryAll('.dash-card').find((c) => r.textOf(c.querySelector('h3')) === serviceId) || null;
const pillOf = (r, serviceId) => r.textOf(card(r, serviceId).querySelector('header .pill'));

test('RunDashboardPage: recorded run renders and a service.status SSE event updates the status pill', async () => {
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
    // Every non-driver service has a card.
    for (const s of run.body.services.filter((x) => x.serviceId !== 'driver')) assert.ok(card(r, s.serviceId), s.serviceId);
    // Metrics: the counters of store-web come from the recorded series.
    const webCalls = metrics.body.series.filter((row) => row.group.serviceId === 'store-web').reduce((n, row) => n + row.count, 0);
    assert.ok(webCalls > 0);
    await r.waitFor(() => r.textOf(card(r, 'store-web').querySelector('.dash-counters')).includes(`호출 ${webCalls}`));
    await r.waitFor(() => r.text().includes('실시간'));

    // The server publishes service.status { serviceId, status, reason } and the page reloads the run.
    const next = clone(run);
    next.body.services.find((s) => s.serviceId === 'store-api').status = 'unhealthy';
    current = next;
    await r.sse(RUN_ID).emit('service.status', { serviceId: 'store-api', status: 'unhealthy', reason: 'healthcheck failed' });
    await r.waitFor(() => pillOf(r, 'store-api') === 'unhealthy');
    assert.ok(card(r, 'store-api').querySelector('.pill-unhealthy'));
    assert.equal(r.requests.filter((q) => q.url === `/api/sim/runs/${RUN_ID}`).length >= 2, true);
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
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
