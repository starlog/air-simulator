// Container topology view (components/ContainerTopology.jsx, run dashboard "컨테이너" toggle) render tests.
// Responses are the real ones recorded from a running AIR Simulator by record-container-topology.mjs
// (fixtures/container-topology.json: inventory-demo, order-web -> inventory-api, host -> order-web, Docker
// networks/IPs/container ids of the real run). The replicas + virtual case uses the run recorded by
// record-run-m4.mjs (fixtures/run-m4.json: web -> store (3 replicas) + ledger (virtual)) as is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderComponent, renderPage } from './harness.js';

const fx = loadFixture('container-topology');
const RUN_ID = fx._recorded.runId;
const BASE = `/api/sim/runs/${RUN_ID}`;
const ENTRY = 'components/ContainerTopology.jsx';
const PAGE = 'pages/RunDashboardPage.jsx';
const VIEW_KEY = 'airsim.dashboard.topologyView';
const owner = loadFixture('me').body.user;
const openEvents = loadFixture('events-open');

const rec = (suffix, src = fx.responses) => {
  const key = Object.keys(src).find((k) => k.startsWith('GET ') && k.endsWith(suffix));
  assert.ok(key, `recorded response *${suffix}`);
  return clone(src[key]);
};
const recorded = () => ({
  run: rec(RUN_ID).body,
  layout: rec('/layout').body,
  ops: rec('statusClass'),
  peers: rec('direction'),
  coverage: rec('/coverage'),
});

function fetchOf(s) {
  return fixtureFetch({
    [`GET ${BASE}`]: () => ({ status: 200, body: clone(s.run) }),
    [`GET ${BASE}/layout`]: () => ({ status: 200, body: clone(s.layout) }),
    [`GET ${BASE}/metrics?*`]: (req) => (req.query.get('groupBy') === 'serviceId,operationKey,decision,statusClass' ? s.ops : s.peers),
    [`GET ${BASE}/coverage`]: s.coverage,
    [`GET ${BASE}/events?*`]: openEvents,
  });
}

const dash = (s, opts = {}) => renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: fetchOf(s), ...opts });
const view = (props, opts = {}) => renderComponent(ENTRY, 'ContainerTopology', props, opts);
const proxyEl = (r, id) => r.query(`.ctopo-proxy[data-service="${id}"]`);
const targetsOf = (r, id) => r.queryAll(`.ctopo-target[data-service="${id}"]`);
const edge = (r, kind, attrs = {}) =>
  r.queryAll(`.ctopo-edge[data-kind="${kind}"]`).find((e) => Object.entries(attrs).every(([k, v]) => e.getAttribute(`data-${k}`) === v)) || null;
const countOf = (r, el) => r.textOf(el.querySelector('.ctopo-count text'));
const click = (r, el) => r.act(async () => {
  el.dispatchEvent(new r.window.MouseEvent('click', { bubbles: true }));
});

test('fixture: recorded from a real run (topology, services, expose, peers)', () => {
  const s = recorded();
  assert.equal(s.run.runId, RUN_ID);
  const kinds = s.run.topology.networks.map((n) => n.kind).sort();
  assert.deepEqual(kinds, ['ctl', 'sim', 'svc', 'svc']);
  assert.deepEqual(s.run.topology.services.map((x) => x.serviceId).sort(), ['inventory-api', 'order-web']);
  assert.ok(s.run.topology.driver?.container);
  assert.equal(s.run.expose[0].serviceId, 'order-web');
  const peers = s.peers.body.series.filter((row) => row.group.direction === 'ingress');
  assert.ok(peers.some((row) => row.group.peer.from === 'order-web' && row.group.peer.to === 'inventory-api' && row.count > 0));
  assert.ok(peers.some((row) => row.group.peer.from === 'host' && row.group.peer.to === 'order-web' && row.count > 0));
});

test('dashboard: 서비스 | 컨테이너 switch shows the views and remembers the choice', async () => {
  const s = recorded();
  let r = await dash(s);
  try {
    await r.waitFor(() => r.query('[data-testid="topo-view-switch"]') && r.query('[data-testid="topology"]'));
    const btn = (v) => r.query(`[data-testid="topo-view-switch"] button[data-view="${v}"]`);
    assert.equal(r.textOf(btn('services')), '서비스');
    assert.equal(r.textOf(btn('containers')), '컨테이너');
    assert.equal(btn('services').getAttribute('aria-pressed'), 'true');
    assert.equal(r.query('[data-testid="container-topology"]'), null, 'services view by default');

    await r.click(btn('containers'));
    await r.waitFor(() => r.query('[data-testid="container-topology"]'));
    assert.equal(r.query('[data-testid="topology"]'), null);
    assert.equal(btn('containers').getAttribute('aria-pressed'), 'true');
    assert.equal(r.window.localStorage.getItem(VIEW_KEY), 'containers');
    assert.ok(proxyEl(r, 'order-web') && proxyEl(r, 'inventory-api'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);

  // A new visit starts with the remembered view; switching back is remembered too.
  r = await dash(s, { storage: { [VIEW_KEY]: 'containers' } });
  try {
    await r.waitFor(() => r.query('[data-testid="container-topology"]') && proxyEl(r, 'order-web'));
    assert.equal(r.query('[data-testid="topology"]'), null);
    await r.click(r.query('[data-testid="topo-view-switch"] button[data-view="services"]'));
    await r.waitFor(() => r.query('[data-testid="topology"]'));
    assert.equal(r.query('[data-testid="container-topology"]'), null);
    assert.equal(r.window.localStorage.getItem(VIEW_KEY), 'services');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);

  // A broken stored value falls back to the services view.
  r = await dash(s, { storage: { [VIEW_KEY]: 'bogus' } });
  try {
    await r.waitFor(() => r.query('[data-testid="topology"]'));
    assert.equal(r.query('[data-testid="container-topology"]'), null);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('container view: lanes with network names/subnets, host and Protocol Server, proxies, driver and Targets', async () => {
  const s = recorded();
  const { run } = s;
  const r = await view({ runId: RUN_ID, run, layout: s.layout, peers: s.peers.body.series });
  try {
    const lane = (k) => r.query(`.ctopo-lane[data-lane="${k}"]`);
    const ctl = run.topology.networks.find((n) => n.kind === 'ctl');
    const sim = run.topology.networks.find((n) => n.kind === 'sim');
    assert.ok(r.textOf(lane('ctl')).includes('외부 / 제어'));
    assert.ok(r.textOf(lane('ctl')).includes(ctl.name) && r.textOf(lane('ctl')).includes(ctl.subnet));
    assert.ok(r.textOf(lane('sim')).includes('sim 네트워크 (서비스 간 통신)'));
    assert.ok(r.textOf(lane('sim')).includes(sim.name) && r.textOf(lane('sim')).includes(sim.subnet));
    assert.ok(r.textOf(lane('svc')).includes('svc 네트워크 (서비스별 격리망)'));
    assert.ok(r.text().includes('Target 컨테이너는 자기 svc 네트워크에만 연결되어 있어 모든 호출이 프록시를 거칩니다.'));

    const host = r.query('[data-testid="ctopo-host"]');
    assert.ok(r.textOf(host).includes('호스트 (개발자 PC)'));
    assert.ok(r.textOf(host).includes(run.expose[0].url));
    assert.ok(r.textOf(r.query('[data-testid="ctopo-ps"]')).includes('Protocol Server'));
    assert.ok(r.textOf(r.query('[data-testid="ctopo-ps"]')).includes('ingest :4310 / control'));

    // One proxy card per service, plus the driver.
    assert.equal(r.queryAll('.ctopo-proxy').length, run.topology.services.length);
    for (const t of run.topology.services) {
      const card = proxyEl(r, t.serviceId);
      assert.ok(card, `proxy ${t.serviceId}`);
      const text = r.textOf(card);
      assert.ok(text.includes(`${t.serviceId} proxy`));
      assert.ok(text.includes(`sim ${t.networks.sim.ip}`));
      assert.ok(text.includes(`ctl ${t.networks.ctl.ip}`));
      const doc = run.services.find((x) => x.serviceId === t.serviceId);
      assert.equal(card.getAttribute('data-container'), t.containers.proxy);
      assert.ok(card.querySelector('title').textContent.includes(t.containers.proxy));
      assert.ok(card.querySelector('title').textContent.includes(doc.docker.proxyId.slice(0, 12)));
      assert.ok(!card.querySelector('title').textContent.includes(doc.docker.proxyId.slice(0, 13)), 'short id (12 chars)');
      for (const l of doc.proxy.listeners) assert.ok(text.includes(`:${l.port}`), `listener :${l.port}`);
    }
    assert.ok(r.textOf(proxyEl(r, 'inventory-api')).includes('in :8080'));
    const driver = r.query('[data-testid="ctopo-driver"]');
    assert.ok(driver);
    assert.ok(r.textOf(driver).includes(`sim ${run.topology.driver.sim.ip}`));

    // Columns: caller left of callee (driver first).
    const xOf = (el) => Number(/translate\(([-\d.]+)/.exec(el.getAttribute('transform'))[1]);
    assert.ok(xOf(driver) < xOf(proxyEl(r, 'order-web')));
    assert.ok(xOf(proxyEl(r, 'order-web')) < xOf(proxyEl(r, 'inventory-api')));

    // svc network per service, its Target with IP / image / state / restarts.
    for (const t of run.topology.services) {
      const net = run.topology.networks.find((n) => n.kind === 'svc' && n.serviceId === t.serviceId);
      const box = r.query(`.ctopo-svcnet[data-service="${t.serviceId}"]`);
      assert.ok(box, `svc box ${t.serviceId}`);
      assert.equal(box.getAttribute('data-network'), net.name);
      assert.ok(r.textOf(box).includes(net.subnet));
      const targets = targetsOf(r, t.serviceId);
      assert.equal(targets.length, 1);
      const doc = run.services.find((x) => x.serviceId === t.serviceId);
      const text = r.textOf(targets[0]);
      assert.ok(text.includes(`IP ${t.networks.svc.targetIp}`));
      assert.ok(text.includes(doc.image.ref));
      assert.ok(text.includes(doc.status));
      assert.ok(text.includes(`재시작 ${doc.restarts}`));
      assert.equal(targets[0].getAttribute('data-container'), t.containers.target);
      assert.ok(targets[0].querySelector('title').textContent.includes(doc.docker.targetId.slice(0, 12)));
    }
    assert.equal(r.query('.ctopo-virtual'), null);
    assert.ok(!r.text().includes('[object Object]'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('container view: a ready proxy is green even when its Target has no health check (proxy.status = probe state)', async () => {
  const s = recorded();
  const { run } = s;
  // Recorded: order-web has no health check, so its proxy probe reports 'starting' while the proxy itself is ready.
  const doc = run.services.find((x) => x.serviceId === 'order-web');
  assert.equal(doc.proxy.ready, true);
  assert.notEqual(doc.proxy.status, 'healthy');
  const r = await view({ runId: RUN_ID, run, layout: s.layout, peers: s.peers.body.series });
  try {
    for (const id of ['order-web', 'inventory-api']) {
      assert.ok(proxyEl(r, id).getAttribute('class').includes('ctopo-st-ok'), `${id}: ${proxyEl(r, id).getAttribute('class')}`);
    }
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
  // A proxy that has not reported ready yet is shown as starting.
  const notReady = clone(run);
  notReady.services.find((x) => x.serviceId === 'order-web').proxy.ready = false;
  const r2 = await view({ runId: RUN_ID, run: notReady, layout: s.layout, peers: s.peers.body.series });
  try {
    assert.ok(proxyEl(r2, 'order-web').getAttribute('class').includes('ctopo-st-warn'));
  } finally {
    await r2.unmount();
  }
  assertNoErrors(r2);
});

test('container view: observed call chain with counts, host edge, control lines and navigation', async () => {
  const s = recorded();
  const { run } = s;
  const series = s.peers.body.series;
  const sum = (from, to) => series
    .filter((row) => row.group.direction === 'ingress' && row.group.peer.from === from && row.group.peer.to === to)
    .reduce((a, row) => a + row.count, 0);
  const calls = sum('order-web', 'inventory-api');
  const hostCalls = sum('host', 'order-web');
  assert.ok(calls > 0 && hostCalls > 0);

  const r = await view({ runId: RUN_ID, run, layout: s.layout, peers: series });
  try {
    // order-web Target -> order-web proxy -> inventory-api proxy -> inventory-api Target.
    const egress = edge(r, 'egress', { service: 'order-web' });
    assert.ok(egress, 'order-web Target -> order-web proxy');
    assert.equal(egress.getAttribute('data-count'), String(calls));
    assert.equal(countOf(r, egress), String(calls));
    const sim = edge(r, 'sim', { from: 'order-web', to: 'inventory-api' });
    assert.ok(sim, 'order-web proxy -> inventory-api proxy');
    assert.equal(sim.getAttribute('data-observed'), 'true');
    assert.equal(sim.getAttribute('data-count'), String(calls));
    assert.equal(countOf(r, sim), String(calls));
    assert.ok(!sim.querySelector('path').getAttribute('stroke-dasharray'));
    assert.ok(sim.querySelector('path').getAttribute('marker-end').startsWith('url(#'));
    assert.ok(sim.querySelector('title').textContent.includes(`호출 ${calls}`));
    const ingress = edge(r, 'ingress', { service: 'inventory-api', replica: '0' });
    assert.ok(ingress, 'inventory-api proxy -> inventory-api Target');
    assert.equal(ingress.getAttribute('data-count'), String(calls));
    // host -> order-web proxy, then order-web proxy -> order-web Target.
    const host = edge(r, 'host', { from: 'host', to: 'order-web' });
    assert.ok(host);
    assert.equal(host.getAttribute('data-observed'), 'true');
    assert.equal(countOf(r, host), String(hostCalls));
    assert.equal(edge(r, 'ingress', { service: 'order-web' }).getAttribute('data-count'), String(hostCalls));
    // inventory-api calls nobody: no egress segment; no expected-only edges in this run.
    assert.equal(edge(r, 'egress', { service: 'inventory-api' }), null);
    assert.equal(r.queryAll('.ctopo-edge.expected').length, 0);

    // Control connections: hidden by default, one per proxy + driver with the checkbox.
    assert.equal(r.queryAll('.ctopo-ctl').length, 0);
    const box = r.query('[data-testid="ctopo-ctl-toggle"]');
    assert.equal(box.checked, false);
    assert.ok(r.textOf(box.parentElement).includes('제어 연결 보기'));
    await r.click(box);
    assert.equal(r.queryAll('.ctopo-ctl').length, run.topology.services.length + 1);
    assert.deepEqual(r.queryAll('.ctopo-ctl').map((p) => p.getAttribute('data-service')).sort(), ['driver', 'inventory-api', 'order-web']);
    await r.click(box);
    assert.equal(r.queryAll('.ctopo-ctl').length, 0);

    // Clicking a Target / proxy opens the service page.
    await click(r, targetsOf(r, 'inventory-api')[0]);
    assert.equal(globalThis.location.hash, `#/runs/${RUN_ID}/services/inventory-api`);
    await click(r, proxyEl(r, 'order-web'));
    assert.equal(globalThis.location.hash, `#/runs/${RUN_ID}/services/order-web`);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('container view: an expected but unobserved call is dashed grey (recorded run, no traffic)', async () => {
  const s = recorded();
  const r = await view({ runId: RUN_ID, run: s.run, layout: s.layout, peers: [] });
  try {
    const sim = edge(r, 'sim', { from: 'order-web', to: 'inventory-api' });
    assert.ok(sim);
    assert.equal(sim.getAttribute('data-observed'), 'false');
    assert.ok(sim.querySelector('path').getAttribute('stroke-dasharray'));
    assert.ok(sim.classList.contains('ctopo-edge-expected'));
    assert.equal(sim.querySelector('.ctopo-count'), null);
    const host = edge(r, 'host', { to: 'order-web' });
    assert.equal(host.getAttribute('data-observed'), 'false', 'exposed but not called: dashed');
    assert.equal(r.queryAll('.ctopo-edge[data-kind="egress"], .ctopo-edge[data-kind="ingress"]').length, 0);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('container view: replicated Targets #0..#2 and a virtual service (recorded M4 run)', async () => {
  const m4 = loadFixture('run-m4');
  const runM4 = rec(m4._recorded.runId, m4.responses).body;
  const layoutM4 = rec('/layout', m4.responses).body;
  const peersM4 = rec('direction', m4.responses).body;
  const r = await view({ runId: runM4.runId, run: runM4, layout: layoutM4, peers: peersM4 });
  try {
    const topo = runM4.topology.services.find((x) => x.serviceId === 'store');
    const doc = runM4.services.find((x) => x.serviceId === 'store');
    const targets = targetsOf(r, 'store');
    assert.deepEqual(targets.map((t) => t.getAttribute('data-replica')), ['0', '1', '2']);
    targets.forEach((t, i) => {
      const text = r.textOf(t);
      assert.ok(r.textOf(t.querySelector('.ctopo-target-name')).startsWith(`#${i} `), `replica label #${i}`);
      assert.ok(text.includes(`IP ${topo.networks.svc.targetIps[i]}`));
      assert.ok(text.includes(doc.replicas[i].state));
      assert.ok(text.includes(doc.image.ref));
      assert.equal(t.getAttribute('data-container'), topo.containers.targets[i]);
      assert.ok(t.querySelector('title').textContent.includes(doc.replicas[i].containerId));
    });
    // Stacked vertically.
    const yOf = (el) => Number(/translate\([-\d.]+,([-\d.]+)/.exec(el.getAttribute('transform'))[1]);
    assert.ok(yOf(targets[0]) < yOf(targets[1]) && yOf(targets[1]) < yOf(targets[2]));

    // ledger is virtual: no Target, dashed box, its proxy still drawn.
    assert.equal(targetsOf(r, 'ledger').length, 0);
    const virtual = r.query('.ctopo-virtual[data-service="ledger"]');
    assert.ok(virtual);
    assert.ok(virtual.querySelector('rect').getAttribute('stroke-dasharray'));
    assert.ok(r.textOf(virtual).includes('가상 서비스 — Target 없음'));
    assert.ok(r.textOf(virtual).includes('프록시가 응답(simulate)'));
    assert.ok(proxyEl(r, 'ledger'));
    assert.equal(r.query('.ctopo-svcnet[data-service="ledger"]'), null);
    // Expected (config consumes web -> store) and nothing observed in this recording.
    const expected = edge(r, 'sim', { from: 'web', to: 'store' });
    assert.ok(expected);
    assert.equal(expected.getAttribute('data-observed'), 'false');
    assert.ok(!r.text().includes('[object Object]'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('container view at 420px: the diagram scrolls inside its own box, the page does not', async () => {
  const s = recorded();
  const r = await dash(s, { width: 420, storage: { [VIEW_KEY]: 'containers' } });
  try {
    await r.waitFor(() => r.query('[data-testid="container-topology"]') && proxyEl(r, 'order-web'));
    const fig = r.query('[data-testid="container-topology"]');
    assert.equal(fig.style.maxWidth, '100%');
    assert.ok(['0', '0px'].includes(fig.style.minWidth));
    const scroll = r.query('[data-testid="ctopo-scroll"]');
    assert.equal(scroll.style.overflowX, 'auto');
    assert.equal(scroll.style.maxWidth, '100%');
    const svg = scroll.querySelector('svg');
    assert.ok(parseFloat(svg.style.minWidth) > 420, 'the diagram is wider than the viewport');
    assert.equal(svg.style.minWidth, `${svg.getAttribute('data-width')}px`);
    assert.equal(svg.style.width, '100%');
    // The only element with a fixed width wider than the viewport is the SVG inside the scroll box.
    const wide = r.queryAll('[data-testid="container-topology"] *').filter((el) => {
      if (el.closest('[data-testid="ctopo-scroll"]')) return false;
      const w = parseFloat(el.style?.width || el.getAttribute('width') || '0');
      return w > 420;
    });
    assert.deepEqual(wide, []);
    assert.ok(r.document.documentElement.scrollWidth <= 420);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
