// Run dashboard / service page M4 render tests (docs/m4-contracts.md §G) against the real responses recorded by
// record-run-m4.mjs (fixtures/run-m4.json): replica count and per-replica state (services[].replicas, 3 replicas,
// one exited in the `degraded` snapshot), the "외부 egress" badge with run.externalEgress hosts and the TLS badge on
// TLS serves (run.config.services[].serves[].tls). Derived documents copy recorded values and keep their shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const fx = loadFixture('run-m4');
const RUN_ID = fx._recorded.runId;
const BASE = `/api/sim/runs/${RUN_ID}`;
const owner = loadFixture('me').body.user;
const openEvents = loadFixture('events-open');

const snap = (which) => {
  const rec = fx[which];
  const get = (suffix) => {
    const key = Object.keys(rec).find((k) => k.startsWith('GET ') && k.endsWith(suffix));
    assert.ok(key, `recorded ${which} response *${suffix}`);
    return clone(rec[key]);
  };
  return {
    run: get(RUN_ID).body,
    layout: get('/layout').body,
    ops: get('statusClass'),
    peers: get('direction'),
    coverage: get('/coverage'),
    storeLogs: get('/services/store/logs?tail=200&container=target'),
    webLogs: get('/services/web/logs?tail=200&container=target'),
  };
};

function fetchOf(s, { run = s.run, layout = s.layout } = {}) {
  return fixtureFetch({
    [`GET ${BASE}`]: () => ({ status: 200, body: clone(run) }),
    [`GET ${BASE}/layout`]: () => ({ status: 200, body: clone(layout) }),
    [`GET ${BASE}/metrics?*`]: (req) => (req.query.get('groupBy') === 'serviceId,operationKey,decision,statusClass,direction' ? s.ops : s.peers),
    [`GET ${BASE}/coverage`]: s.coverage,
    [`GET ${BASE}/events?*`]: openEvents,
    [`GET ${BASE}/services/store/logs?*`]: s.storeLogs,
    [`GET ${BASE}/services/web/logs?*`]: s.webLogs,
  });
}

const dash = (s, opts = {}, me = owner) => renderPage('pages/RunDashboardPage.jsx', { props: { runId: RUN_ID, me }, fetch: fetchOf(s, opts) });
const svcPage = (s, serviceId, opts = {}) => renderPage('pages/ServicePage.jsx', {
  hash: `#/runs/${RUN_ID}/services/${serviceId}`,
  props: { runId: RUN_ID, serviceId, me: owner },
  fetch: fetchOf(s, opts),
});
const card = (r, id) => r.query(`.dash-card[data-service="${id}"]`);

test('fixture: recorded responses have the shapes the pages render', () => {
  const healthy = snap('responses');
  const degraded = snap('degraded');
  const store = (s) => s.run.services.find((x) => x.serviceId === 'store');
  assert.deepEqual(store(healthy).replicas.map((x) => x.state), ['healthy', 'healthy', 'healthy']);
  assert.deepEqual(store(degraded).replicas.map((x) => x.state), ['healthy', 'healthy', 'exited']);
  assert.equal(degraded.run.status, 'degraded');
  assert.deepEqual(Object.keys(store(healthy).replicas[0]).sort(), ['containerId', 'ip', 'replica', 'restarts', 'state']);
  assert.equal(healthy.run.services.find((x) => x.serviceId === 'web').replicas, undefined);
  assert.deepEqual(healthy.run.externalEgress, [{ serviceId: 'web', hosts: ['api.stripe.com', '*.github.com:443', 'hooks.slack.com'] }]);
  assert.equal(healthy.run.config.services.find((c) => c.id === 'store').serves[0].tls, 'terminate');
  assert.ok(healthy.storeLogs.body.items.every((i) => Number.isInteger(i.replica)));
  assert.ok(healthy.webLogs.body.items.every((i) => i.replica === undefined));
});

test('dashboard cards: replica count and per-replica state, TLS badge, external egress badge and host panel', async () => {
  const s = snap('responses');
  const r = await dash(s);
  try {
    await r.waitFor(() => card(r, 'store') && card(r, 'web'));
    const store = card(r, 'store');
    const badge = store.querySelector('.dash-replicas-badge');
    assert.equal(r.textOf(badge), '복제본 3/3');
    assert.ok(!badge.classList.contains('badge-warn'));
    const chips = [...store.querySelectorAll('[data-testid="dash-replicas"] [data-replica]')];
    assert.deepEqual(chips.map((c) => [c.dataset.replica, c.dataset.state]), [['0', 'healthy'], ['1', 'healthy'], ['2', 'healthy']]);
    assert.ok(r.textOf(store.querySelector('.dash-tls-badge')).startsWith('TLS'));
    assert.ok(r.textOf(store.querySelector('.dash-tls-badge')).includes('terminate'));
    assert.equal(store.querySelector('.dash-egress-badge'), null);

    const web = card(r, 'web');
    const egress = web.querySelector('.dash-egress-badge');
    assert.equal(r.textOf(egress), '외부 egress');
    for (const h of s.run.externalEgress[0].hosts) assert.ok(egress.title.includes(h), h);
    assert.equal(web.querySelector('.dash-replicas-badge'), null, 'one Target: no replica badge');
    assert.equal(web.querySelector('.dash-tls-badge'), null);
    assert.equal(card(r, 'ledger').querySelector('.badge-warn.dash-egress-badge, .dash-replicas-badge, .dash-tls-badge'), null);

    const panel = r.query('[data-testid="dash-egress"]');
    assert.ok(panel);
    const hosts = [...panel.querySelectorAll('.dash-egress-host')].map((el) => r.textOf(el));
    assert.deepEqual(hosts, s.run.externalEgress[0].hosts);
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('dashboard: a replica that exited shows 2/3 as a warning and its state', async () => {
  const s = snap('degraded');
  const r = await dash(s);
  try {
    await r.waitFor(() => card(r, 'store'));
    const store = card(r, 'store');
    const badge = store.querySelector('.dash-replicas-badge');
    assert.equal(r.textOf(badge), '복제본 2/3');
    assert.ok(badge.classList.contains('badge-warn'));
    assert.deepEqual([...store.querySelectorAll('[data-replica]')].map((c) => c.dataset.state), ['healthy', 'healthy', 'exited']);
    assert.ok(badge.title.includes('#2 exited'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('dashboard: runs without replicas / egress / tls show none of the badges', async () => {
  const s = snap('responses');
  const plain = clone(s.run);
  delete plain.externalEgress;
  for (const sv of plain.services) delete sv.replicas;
  for (const c of plain.config.services) for (const sv of c.serves) delete sv.tls;
  const r = await dash(s, { run: plain });
  try {
    await r.waitFor(() => card(r, 'store'));
    assert.equal(r.queryAll('.dash-replicas-badge, .dash-tls-badge, .dash-egress-badge, [data-testid="dash-egress"], [data-testid="dash-replicas"]').length, 0);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('dashboard compact list: the same badges on the service rows', async () => {
  const s = snap('degraded');
  const layout = clone(s.layout);
  layout.mode = 'compact';
  const r = await dash(s, { layout });
  try {
    await r.waitFor(() => r.query('[data-testid="dash-compact"] .dash-crow[data-service="store"]'));
    const row = r.query('.dash-crow[data-service="store"]');
    assert.equal(r.textOf(row.querySelector('.dash-replicas-badge')), '복제본 2/3');
    assert.ok(row.querySelector('.dash-tls-badge'));
    assert.ok(r.query('.dash-crow[data-service="web"] .dash-egress-badge'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('service page: replica table with per-replica state, TLS badge on the serve, header badge', async () => {
  const s = snap('degraded');
  const r = await svcPage(s, 'store');
  try {
    await r.waitFor(() => r.query('[data-testid="svc-replicas"]'));
    const rows = [...r.queryAll('[data-testid="svc-replicas"] tbody tr')];
    const rec = s.run.services.find((x) => x.serviceId === 'store').replicas;
    assert.equal(rows.length, 3);
    rows.forEach((row, i) => {
      assert.equal(row.dataset.state, rec[i].state);
      const text = r.textOf(row);
      // The table shows the 12-character short id (full id in the title) so the other columns stay visible.
      assert.ok(text.includes(rec[i].ip) && text.includes(rec[i].containerId.slice(0, 12)) && text.includes(`#${i}`), text);
      assert.ok(!text.includes(rec[i].containerId) || rec[i].containerId.length <= 12, text);
      assert.equal(row.querySelectorAll('td')[1].getAttribute('title'), rec[i].containerId);
    });
    assert.equal(r.textOf(r.query('[data-testid="svc-replicas-badge"]')), '복제본 2/3');
    assert.ok(r.textOf(r.query('.svc-tls-badge')).includes('terminate'));
    assert.equal(r.query('[data-testid="svc-egress"]'), null);
    assert.ok(!r.text().includes('[object Object]'));

    // The container log lines of a replicated service carry the replica index.
    await r.click(r.byText('컨테이너 로그', '[role=tab], button'));
    await r.waitFor(() => r.queryAll('.clog-row').length > 0);
    const tags = r.queryAll('.clog-row .clog-replica').map((el) => r.textOf(el));
    assert.ok(tags.includes('#0') && tags.includes('#1') && tags.includes('#2'), tags.join());
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('service page: the egress service lists its allowed hosts and has no replica table or TLS badge', async () => {
  const s = snap('responses');
  const r = await svcPage(s, 'web');
  try {
    await r.waitFor(() => r.query('[data-testid="svc-egress"]'));
    const hosts = r.queryAll('[data-testid="svc-egress"] .svc-egress-host').map((el) => r.textOf(el));
    assert.deepEqual(hosts, s.run.externalEgress[0].hosts);
    assert.equal(r.query('[data-testid="svc-replicas"]'), null);
    assert.equal(r.query('.svc-tls-badge'), null);
    await r.click(r.byText('컨테이너 로그', '[role=tab], button'));
    await r.waitFor(() => r.queryAll('.clog-row').length > 0);
    assert.equal(r.queryAll('.clog-replica').length, 0, 'single Target: no replica tag');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
