// Run dashboard driven by the Layout document (FR-8.2, FR-8-B, AC-13, AC-23).
// Layouts come from the real layout service (server/layout/index.js) over the recorded run, service documents
// and service plan; the full-golden run (store-api, store-db, fleet-gw, ledger virtual, store-web) and the
// 17-service run are derived by copying recorded config / service / plan entries and changing values.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLayout, createLayoutService } from '../../server/layout/index.js';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const recordedRun = loadFixture('run').body;
const recordedPlan = loadFixture('service-plan').body;
const ops = loadFixture('run-metrics-ops').body;
const peers = loadFixture('run-metrics-peers').body;
const coverage = loadFixture('run-coverage');
const owner = loadFixture('me').body.user;
const RUN_ID = recordedRun.runId;
const PAGE = 'pages/RunDashboardPage.jsx';

const FLEET = 'Fleet Dispatch Realtime API';
const LEDGER = 'Wallet Ledger RPC';
const FLEET_ID = '06d55784-4db3-4dbb-8b55-8c3f5e56de83';
const LEDGER_ID = '182d9a1d-ae3c-4fc2-8874-c17a689e40dc';

const member = { ...clone(owner), id: `${owner.id.slice(0, -4)}beef`, email: 'bob@team.test', name: 'Bob' };
const admin = { ...clone(owner), id: `${owner.id.slice(0, -4)}a11d`, email: 'root@team.test', name: 'Root', role: 'admin' };

// ---------------------------------------------------------------------------------------------
// Derived runs

const cfgOf = (id) => clone(recordedRun.config.services.find((s) => s.id === id));
const docOf = (id) => clone(recordedRun.services.find((s) => s.serviceId === id));

/** Copy of the recorded store-api config entry as another Designer-protocol service. */
function designerCfg(id, protocol, port, extra = {}) {
  const c = cfgOf('store-api');
  c.id = id;
  c.serves = [{ ...c.serves[0], protocol, port, systemPaths: [] }];
  c.dependsOn = [];
  c.consumes = [];
  c.env = {};
  c.healthcheck = { ...c.healthcheck, http: { ...c.healthcheck.http, port } };
  c.simulation = { ...c.simulation, stubs: [] };
  return Object.assign(c, extra);
}

/** Copy of the recorded store-api service document as another service. */
function designerDoc(id, serve, extra = {}) {
  const d = docOf('store-api');
  d.serviceId = id;
  d._id = `${RUN_ID}:${id}`;
  d.containers = { target: `airsim_${RUN_ID}_${id}`, proxy: `airsim_${RUN_ID}_${id}_proxy` };
  d.serves = [{ ...d.serves[0], ...serve }];
  return Object.assign(d, extra);
}

/** Copy of the recorded store-api plan for another service / protocol; operations copied from the recorded ones. */
function derivedPlan(serviceId, proto, opCount, opFn) {
  const p = clone(recordedPlan);
  p._id = `${RUN_ID}:${serviceId}:1`;
  p.serviceId = serviceId;
  p.egress = [];
  const base = p.protocols[0];
  const recordedOps = base.operations;
  const operations = [];
  for (let i = 0; i < opCount; i++) operations.push(opFn(clone(recordedOps[i % recordedOps.length]), i));
  p.protocols = [{ ...base, ...proto, operations }];
  return p;
}

/** Full golden run (PRD 6.1.1): store-api (commerce), store-db, fleet-gw (WS), ledger (virtual JSON-RPC), store-web (clients). */
function goldenRun() {
  const run = clone(recordedRun);
  const api = cfgOf('store-api');
  api.ui = { group: 'commerce', order: 1 };
  const web = cfgOf('store-web');
  web.consumes = ['store-api', 'fleet-gw'];
  web.ui = { group: 'clients' };
  const ledgerCfg = designerCfg('ledger', LEDGER, 7000, { virtual: true });
  delete ledgerCfg.image;
  run.config.services = [api, cfgOf('store-db'), designerCfg('fleet-gw', FLEET, 9000, { image: 'aircode/fleet-gw:1.8.0' }), ledgerCfg, web];

  const fleetDoc = designerDoc('fleet-gw', { protocol: FLEET, protocolId: FLEET_ID, name: FLEET, type: 'websocket', port: 9000, supportedVersion: '1.0.0', targetVersion: '2.0.0' });
  fleetDoc.image.ref = 'aircode/fleet-gw:1.8.0';
  const ledgerDoc = designerDoc('ledger', { protocol: LEDGER, protocolId: LEDGER_ID, name: LEDGER, type: 'jsonrpc', port: 7000, supportedVersion: 'none', targetVersion: '2.0.0' }, { virtual: true });
  delete ledgerDoc.image;
  delete ledgerDoc.containers.target;
  run.services = [docOf('driver'), docOf('store-api'), docOf('store-db'), fleetDoc, ledgerDoc, docOf('store-web')];

  const plans = new Map([
    ['store-api', clone(recordedPlan)],
    ['fleet-gw', derivedPlan('fleet-gw', {
      protocolId: FLEET_ID, name: FLEET, type: 'websocket', port: 9000,
      supported: { ...recordedPlan.protocols[0].supported, version: '1.0.0' }, target: { ...recordedPlan.protocols[0].target, version: '2.0.0' },
    }, 9, (op, i) => ({ ...op, key: `/trips/{tripId} › m${i}`, kind: 'message', decision: i < 4 ? 'simulate' : 'bypass' }))],
    ['ledger', derivedPlan('ledger', {
      protocolId: LEDGER_ID, name: LEDGER, type: 'jsonrpc', port: 7000, supported: null,
      target: { ...recordedPlan.protocols[0].target, version: '2.0.0', basePath: '/v2/rpc' },
    }, 45, (op, i) => ({ ...op, key: `ledger.m${i}`, kind: 'method', classification: 'added', decision: 'simulate' }))],
  ]);
  return { run, plans };
}

/** 17 copies of the recorded store-api (config, service document, plan): compact mode (> 16 services). */
function bigRun() {
  const run = clone(recordedRun);
  const plans = new Map();
  const ids = Array.from({ length: 17 }, (_, i) => `svc-${String(i).padStart(2, '0')}`);
  run.config.services = ids.map((id) => {
    const c = cfgOf('store-api');
    c.id = id;
    c.dependsOn = [];
    return c;
  });
  run.services = [docOf('driver'), ...ids.map((id) => designerDoc(id, {}))];
  for (const id of ids) {
    const p = clone(recordedPlan);
    p.serviceId = id;
    p._id = `${RUN_ID}:${id}:1`;
    plans.set(id, p);
  }
  return { run, plans };
}

/** Copy of a recorded metrics row for another service / operation. */
function deriveRow(row, group, values = {}) {
  const r = clone(row);
  Object.assign(r.group, group);
  return Object.assign(r, values);
}

function goldenOps() {
  const base = ops.series.find((x) => x.group.serviceId === 'store-api');
  return {
    ...clone(ops),
    series: [
      ...clone(ops.series),
      deriveRow(base, { serviceId: 'fleet-gw', operationKey: '/trips/{tripId} › etaUpdated', decision: 'simulate', statusClass: '2xx' }, { count: 50 }),
      deriveRow(base, { serviceId: 'fleet-gw', operationKey: '/trips/{tripId} › subscribe', decision: 'bypass', statusClass: '2xx' }, { count: 5 }),
      deriveRow(base, { serviceId: 'ledger', operationKey: 'account.get', decision: 'simulate', statusClass: '2xx' }, { count: 40 }),
      deriveRow(base, { serviceId: 'ledger', operationKey: 'account.get', decision: 'simulate', statusClass: 'rpc-error' }, { count: 10, errors: 10 }),
    ],
  };
}

// ---------------------------------------------------------------------------------------------
// Fixture server

/** Serves a derived run: run document, layout (real layout service), metrics and coverage. */
function server({ run, plans, opsBody = ops }) {
  const state = { run, plans };
  const layout = createLayoutService({
    store: {
      runs: { get: async () => clone(state.run) },
      services: { listByRun: async () => clone(state.run.services) },
      plans: { latest: async (_runId, serviceId) => (state.plans.has(serviceId) ? clone(state.plans.get(serviceId)) : null) },
    },
  });
  const base = `/api/sim/runs/${RUN_ID}`;
  const fetch = fixtureFetch({
    [`GET ${base}`]: () => ({ body: clone(state.run) }),
    [`GET ${base}/layout`]: () => layout.get(RUN_ID),
    [`GET ${base}/metrics?*`]: (req) => {
      const g = req.query.get('groupBy');
      assert.equal(req.query.get('step'), '5s');
      if (g === 'serviceId,operationKey,decision,statusClass,direction') return opsBody;
      if (g === 'serviceId,peer,direction') return peers;
      throw new Error(`unexpected metrics query ${req.url}`);
    },
    [`GET ${base}/coverage`]: coverage,
  });
  return { state, layout, fetch };
}

const section = (r, id) => r.queryAll('.dash-group').find((s) => s.getAttribute('data-group') === id) || null;
const cardEl = (r, id) => r.queryAll('.dash-card').find((c) => c.getAttribute('data-service') === id) || null;
const pill = (r, id) => r.textOf(cardEl(r, id).querySelector('header .pill'));
const tabsOf = (r, id) => [...cardEl(r, id).querySelectorAll('[role=tab]')].map((b) => r.textOf(b));
const widgetsOf = (r, id) => [...cardEl(r, id).querySelectorAll('.dash-widget')].map((w) => w.getAttribute('data-widget-type'));
const layoutRequests = (r) => r.requests.filter((q) => q.url === `/api/sim/runs/${RUN_ID}/layout`).length;

// ---------------------------------------------------------------------------------------------
// Tests

test('dashboard: recorded run -> one section per layout group, cards in layout order', async () => {
  const run = clone(recordedRun);
  const expected = buildLayout({ run, services: run.services, plans: [recordedPlan] });
  const srv = server({ run, plans: new Map([['store-api', clone(recordedPlan)]]) });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => r.queryAll('.dash-card').length === 3);
    assert.deepEqual(r.queryAll('.dash-group').map((s) => s.getAttribute('data-group')), expected.groups.map((g) => g.id));
    const KO = { infra: '인프라', clients: '클라이언트' };
    assert.deepEqual(r.queryAll('.dash-group > h2').map((h) => r.textOf(h)), expected.groups.map((g) => (KO[g.id] && g.title === g.id ? KO[g.id] : g.title)));
    assert.deepEqual(r.queryAll('.dash-card').map((c) => c.getAttribute('data-service')), expected.groups.flatMap((g) => g.cards.map((c) => c.serviceId)));
    // store-db: TCP tab; store-web: HTTP + Egress tabs.
    assert.deepEqual(tabsOf(r, 'store-db'), ['TCP']);
    assert.deepEqual(widgetsOf(r, 'store-db'), ['tcpConnections']);
    assert.deepEqual(tabsOf(r, 'store-web'), ['HTTP', 'Egress']);
    assert.deepEqual(widgetsOf(r, 'store-web'), ['statusCodes', 'topPaths']);
    assert.equal(r.queryAll('.badge-virtual').length, 0);
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('dashboard: full golden run -> 5 group sections, virtual ledger, WS / JSON-RPC tabs and widgets, grid sizes', async () => {
  const golden = goldenRun();
  const srv = server({ ...golden, opsBody: goldenOps() });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => r.queryAll('.dash-card').length === 5);
    const groups = ['commerce', FLEET, LEDGER, 'infra', 'clients'];
    assert.deepEqual(r.queryAll('.dash-group').map((s) => s.getAttribute('data-group')), groups);
    // Built-in group ids (FR-8.11 infra / clients) are translated; protocol and config names are shown as is.
    assert.deepEqual(r.queryAll('.dash-group > h2').map((h) => r.textOf(h)), ['commerce', FLEET, LEDGER, '인프라', '클라이언트']);
    assert.deepEqual(groups.map((g) => [...section(r, g).querySelectorAll('.dash-card')].map((c) => c.getAttribute('data-service'))),
      [['store-api'], ['fleet-gw'], ['ledger'], ['store-db'], ['store-web']]);

    // Virtual badge only on the ledger card; S -> T versions with '—' for the virtual S.
    assert.deepEqual(r.queryAll('.dash-card').filter((c) => c.querySelector('.badge-virtual')).map((c) => c.getAttribute('data-service')), ['ledger']);
    assert.ok(r.textOf(cardEl(r, 'ledger')).includes('— → 2.0.0'));
    assert.ok(r.textOf(cardEl(r, 'fleet-gw')).includes('1.0.0 → 2.0.0'));
    assert.ok(r.textOf(cardEl(r, 'fleet-gw')).includes('fleet-gw:1.8.0'));
    assert.equal(cardEl(r, 'ledger').querySelector('.dash-image'), null, 'virtual service without an image');
    assert.ok(r.textOf(cardEl(r, 'ledger').querySelector('.dash-gap')).includes('시뮬레이션 45 / 거부 0 (전체 45)'));
    assert.ok(r.textOf(cardEl(r, 'fleet-gw').querySelector('.dash-gap')).includes('시뮬레이션 4 / 거부 0 (전체 9)'));

    // WebSocket tab of fleet-gw and JSON-RPC tab of ledger with their widgets and data.
    assert.deepEqual(tabsOf(r, 'fleet-gw'), [FLEET]);
    assert.deepEqual(widgetsOf(r, 'fleet-gw'), ['wsConnections', 'wsRates', 'wsMessages']);
    await r.waitFor(() => r.textOf(cardEl(r, 'fleet-gw').querySelector('[data-widget="wsMessages"]') || r.document.createElement('i')).includes('etaUpdated'));
    assert.deepEqual(tabsOf(r, 'ledger'), [LEDGER]);
    assert.deepEqual(widgetsOf(r, 'ledger'), ['rpcMethods', 'rpcErrors']);
    await r.waitFor(() => cardEl(r, 'ledger').querySelector('[data-widget="rpcMethods"]'));
    assert.ok(r.textOf(cardEl(r, 'ledger').querySelector('[data-widget="rpcMethods"]')).includes('account.get'));
    assert.ok(cardEl(r, 'ledger').querySelector('[data-widget="rpcErrors"] svg'));

    // store-api: REST tab then Egress (store-db over tcp); switching tabs swaps the widgets.
    assert.deepEqual(tabsOf(r, 'store-api'), ['Online Store API', 'Egress']);
    assert.deepEqual(widgetsOf(r, 'store-api'), ['statusCodes', 'topOperations', 'decisionDonut']);
    await r.click([...cardEl(r, 'store-api').querySelectorAll('[role=tab]')][1]);
    assert.deepEqual(widgetsOf(r, 'store-api'), ['egressTargets']);
    assert.equal(cardEl(r, 'store-api').querySelector('[role=tab][aria-selected=true]').textContent, 'Egress');

    // Grid at 1920px: 4 columns; s = 1, m = 2 (store-api: 18 operations), l = full row (ledger: 45).
    assert.equal(r.query('.dash-cards').getAttribute('data-cols'), '4');
    assert.equal(cardEl(r, 'store-api').getAttribute('data-size'), 'm');
    assert.equal(cardEl(r, 'store-api').getAttribute('data-span'), '2');
    assert.equal(cardEl(r, 'store-api').style.gridColumn, 'span 2');
    assert.equal(cardEl(r, 'fleet-gw').getAttribute('data-span'), '1');
    assert.equal(cardEl(r, 'ledger').getAttribute('data-span'), 'full');

    // Topology panel: one node per service, collapsible.
    assert.equal(r.queryAll('.topo-node').length, 5);
    const details = r.query('details.dash-topology');
    assert.ok(details.open);
    await r.click(details.querySelector('summary'));
    await r.waitFor(() => !r.query('[data-testid="topology"]'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('dashboard: grid columns follow the viewport width (3 at 1280px, 2 at 1000px, 1 at 700px)', async () => {
  for (const [width, cols, apiSpan] of [[1280, '3', '2'], [1000, '2', '2'], [700, '1', '1']]) {
    const srv = server(goldenRun());
    const r = await renderPage(PAGE, { width, props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
    try {
      await r.waitFor(() => r.queryAll('.dash-card').length === 5);
      for (const grid of r.queryAll('.dash-cards')) assert.equal(grid.getAttribute('data-cols'), cols, `cols at ${width}`);
      assert.equal(cardEl(r, 'store-api').getAttribute('data-span'), apiSpan, `m span at ${width}`);
    } finally {
      await r.unmount();
    }
    assertNoErrors(r);
  }
});

test('dashboard: groups sit side by side in one grid and take the columns their cards need', async () => {
  const srv = server(goldenRun());
  const r = await renderPage(PAGE, { width: 1920, props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => r.queryAll('.dash-card').length === 5);
    const grid = r.query('.dash-groups');
    assert.equal(grid.getAttribute('data-cols'), '4');
    assert.equal(grid.style.gridTemplateColumns, 'repeat(4, minmax(0, 1fr))');
    for (const sec of r.queryAll('.dash-group')) {
      assert.equal(sec.parentElement, grid, 'every group is a cell of the shared grid');
      const spans = [...sec.querySelectorAll('.dash-card')].map((c) => c.getAttribute('data-span'));
      const need = spans.reduce((a, x) => a + (x === 'full' ? 4 : Number(x)), 0);
      const span = Math.min(need, 4);
      assert.equal(sec.getAttribute('data-span'), String(span), sec.getAttribute('data-group'));
      assert.equal(sec.style.gridColumn, `span ${span}`);
      // The group's own cards are laid out on exactly the columns it takes.
      assert.equal(sec.querySelector('.dash-cards').style.gridTemplateColumns, `repeat(${span}, minmax(0, 1fr))`);
    }
    // A small group takes one column, so several groups share a row.
    assert.ok(r.queryAll('.dash-group').some((sec) => sec.getAttribute('data-span') === '1'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('dashboard: on a phone-width screen every group takes the single column', async () => {
  const srv = server(goldenRun());
  const r = await renderPage(PAGE, { width: 700, props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => r.queryAll('.dash-card').length === 5);
    assert.equal(r.query('.dash-groups').getAttribute('data-cols'), '1');
    for (const sec of r.queryAll('.dash-group')) assert.equal(sec.getAttribute('data-span'), '1');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('dashboard: 17 services -> compact list (one row per service), restart only for the owner/admin', async () => {
  const big = bigRun();
  const expected = buildLayout({ run: big.run, services: big.run.services, plans: big.plans });
  assert.equal(expected.mode, 'compact');
  for (const [who, canControl] of [[owner, true], [member, false], [admin, true]]) {
    const srv = server(big);
    const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: who }, fetch: srv.fetch });
    try {
      await r.waitFor(() => r.queryAll('.dash-crow[data-service]').length === 17);
      assert.ok(r.query('[data-testid="dash-compact"]'));
      assert.ok(!r.query('[data-testid="dash-compact"]').classList.contains('narrow'), 'one-line rows at 1920px');
      assert.equal(r.queryAll('.dash-card').length, 0, 'no cards in compact mode');
      // The topology panel starts collapsed in compact mode (17 nodes would fill a whole screen).
      assert.equal(r.query('details.dash-topology').open, false, 'topology collapsed in compact mode');
      assert.equal(r.queryAll('.topo-node').length, 0);
      assert.ok(r.query('.dash-chead'), 'column header');
      const row = r.queryAll('.dash-crow[data-service]').find((x) => x.getAttribute('data-service') === 'svc-00');
      const text = r.textOf(row);
      assert.ok(text.includes('healthy'));
      assert.ok(text.includes('store-api:3.4.1'));
      assert.ok(text.includes('1.1.0 → 2.0.0'));
      assert.ok(row.querySelector('a[href$="/services/svc-00"]'));
      assert.ok(row.querySelector('a[href$="/logs?service=svc-00"]'));
      const restarts = r.queryAll('.dash-crow button').filter((b) => r.textOf(b) === '재시작').length;
      assert.equal(restarts, canControl ? 17 : 0, `restart buttons for ${who.email}`);
      assert.equal(!!r.byText('Run 중지', 'button'), canControl, `stop button for ${who.email}`);
      assert.ok(!r.text().includes('[object Object]'));
    } finally {
      await r.unmount();
    }
    assertNoErrors(r);
  }
});

test('dashboard: compact list at a narrow width uses two-line rows', async () => {
  const srv = server(bigRun());
  const r = await renderPage(PAGE, { width: 420, props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => r.queryAll('.dash-crow[data-service]').length > 0);
    assert.ok(r.query('[data-testid="dash-compact"]').classList.contains('narrow'));
    assert.equal(r.query('.dash-chead'), null);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('dashboard: SSE service.status restarting -> healthy updates the pill at once; layout.updated refetches the layout', async () => {
  const srv = server(goldenRun());
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => cardEl(r, 'store-api') && r.sse(RUN_ID).sources.length > 0);
    assert.equal(pill(r, 'store-api'), 'healthy');
    const before = layoutRequests(r);

    // restarting: shown immediately, before any layout refetch.
    await r.sse(RUN_ID).emit('service.status', { serviceId: 'store-api', status: 'restarting', reason: 'exited (137)' });
    assert.equal(pill(r, 'store-api'), 'restarting');
    assert.ok(cardEl(r, 'store-api').querySelector('.pill-restarting'));
    assert.equal(layoutRequests(r), before);
    assert.equal(r.query('.topo-node[data-service="store-api"] title').textContent, 'store-api (restarting)');
    // The (stale) run reload keeps the live status.
    await r.flush(400);
    assert.equal(pill(r, 'store-api'), 'restarting');

    // healthy again.
    await r.sse(RUN_ID).emit('service.status', { serviceId: 'store-api', status: 'healthy', reason: null });
    assert.equal(pill(r, 'store-api'), 'healthy');

    // layout.updated: the server layout changed (fleet-gw unhealthy, revision 2) -> refetch.
    srv.state.run.services.find((s) => s.serviceId === 'fleet-gw').status = 'unhealthy';
    const doc = await srv.layout.get(RUN_ID);
    assert.equal(doc.revision, 2);
    const mid = layoutRequests(r);
    await r.sse(RUN_ID).emit('layout.updated', { runId: RUN_ID, revision: 2 });
    await r.waitFor(() => layoutRequests(r) > mid);
    await r.waitFor(() => pill(r, 'fleet-gw') === 'unhealthy');
    assert.equal(pill(r, 'store-api'), 'healthy');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('dashboard: metrics.tick refetches the metrics (throttled) and feeds the live gauge', async () => {
  const srv = server({ ...goldenRun(), opsBody: goldenOps() });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => cardEl(r, 'fleet-gw')?.querySelector('[data-widget="wsConnections"]') && r.sse(RUN_ID).sources.length > 0);
    const metricsCalls = () => r.requests.filter((q) => q.url.startsWith(`/api/sim/runs/${RUN_ID}/metrics?`)).length;
    const before = metricsCalls();
    for (let i = 0; i < 5; i++) {
      await r.sse(RUN_ID).emit('metrics.tick', { serviceId: 'fleet-gw', ts: new Date().toISOString(), count: 3, errors: 0, bytesIn: 0, bytesOut: 0, gauges: { wsConnections: 7 } });
    }
    assert.equal(r.textOf(cardEl(r, 'fleet-gw').querySelector('.wg-gauge')), '7');
    await r.waitFor(() => metricsCalls() > before, { timeout: 3000 });
    await r.flush(50);
    assert.equal(metricsCalls() - before, 2, 'one ops + one peers query for 5 ticks');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('dashboard: a card counts the calls it received; the calls it made are shown apart and stay out of its widgets', async () => {
  const body = goldenOps();
  const received = body.series.filter((x) => x.group.serviceId === 'store-api');
  const base = received[0];
  const count = received.reduce((n, x) => n + x.count, 0);
  const errors = received.reduce((n, x) => n + (x.errors || 0), 0);
  for (const x of received) x.group.direction = 'ingress';
  // The shape of a recorded egress row: no operation, decision passthrough.
  body.series.push(deriveRow(base, { serviceId: 'store-api', operationKey: null, decision: 'passthrough', statusClass: '2xx', direction: 'egress' }, { count: 60, errors: 0 }));
  body.series.push(deriveRow(base, { serviceId: 'store-api', operationKey: null, decision: 'passthrough', statusClass: '5xx', direction: 'egress' }, { count: 2, errors: 2 }));
  const srv = server({ ...goldenRun(), opsBody: body });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    const counters = () => r.textOf(cardEl(r, 'store-api')?.querySelector('.dash-counters') || r.document.createElement('i'));
    await r.waitFor(() => counters().includes('보낸 호출 62'));
    assert.ok(counters().includes(`받은 호출 ${count}`), counters());
    assert.ok(counters().includes(`오류 ${errors}`), counters());
    assert.ok(counters().includes('(오류 2)'), counters());
    // A service that made no calls has no such counter.
    assert.equal(cardEl(r, 'fleet-gw').querySelector('[data-testid="dash-sent"]'), null);
    // The widgets of the protocol tab only hold received calls: no 5xx bar and no passthrough from the calls made.
    const bars = r.textOf(cardEl(r, 'store-api').querySelector('[data-widget="statusCodes"]'));
    assert.doesNotMatch(bars, /5xx/);
    assert.ok(bars.includes(String(count)), bars);
    const panel = r.textOf(cardEl(r, 'store-api').querySelector('[role=tabpanel]'));
    assert.doesNotMatch(panel, /패스스루/);
  } finally {
    await r.unmount();
  }
});
