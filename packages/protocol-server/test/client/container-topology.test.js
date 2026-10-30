// Container topology view (components/ContainerTopology.jsx, run dashboard "컨테이너" toggle) render tests.
// Responses are the real ones recorded from a running AIR Simulator by record-container-topology.mjs
// (fixtures/container-topology.json: inventory-demo, order-web -> inventory-api, host -> order-web, Docker
// networks/IPs/container ids of the real run, and the Target / proxy container logs the element dialog requests,
// GET .../services/<sid>/logs?container=target|proxy&tail=30). The replicas + virtual case uses the run recorded by
// record-run-m4.mjs (fixtures/run-m4.json: web -> store (3 replicas) + ledger (virtual)) as is; its replica logs
// are the recorded store logs (tail=200, every row tagged with `replica`) cut to the last 30 rows.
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
/** Recorded container logs response of a service ('target' | 'proxy'), as requested by the dialog. */
const recLogs = (sid, container) => rec(`/services/${sid}/logs?container=${container}&tail=30`);
/** Routes serving the recorded logs responses (exact query: container=<c>&tail=30). */
const logRoutes = () =>
  Object.fromEntries(Object.entries(fx.responses).filter(([k]) => k.includes('/logs?')).map(([k, v]) => [k, () => clone(v)]));

function fetchOf(s) {
  return fixtureFetch({
    [`GET ${BASE}`]: () => ({ status: 200, body: clone(s.run) }),
    [`GET ${BASE}/layout`]: () => ({ status: 200, body: clone(s.layout) }),
    [`GET ${BASE}/metrics?*`]: (req) => (req.query.get('groupBy') === 'serviceId,operationKey,decision,statusClass,direction' ? s.ops : s.peers),
    [`GET ${BASE}/coverage`]: s.coverage,
    [`GET ${BASE}/events?*`]: openEvents,
    ...logRoutes(),
  });
}

const dash = (s, opts = {}) => renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: fetchOf(s), ...opts });
const view = (props, opts = {}) => renderComponent(ENTRY, 'ContainerTopology', props, opts);
const proxyEl = (r, id) => r.query(`.ctopo-proxy[data-service="${id}"]`);
const targetsOf = (r, id) => r.queryAll(`.ctopo-target[data-service="${id}"]`);
const edge = (r, kind, attrs = {}) =>
  r.queryAll(`.ctopo-edge[data-kind="${kind}"]`).find((e) => Object.entries(attrs).every(([k, v]) => e.getAttribute(`data-${k}`) === v)) || null;
const countOf = (r, el) => r.textOf(el.querySelector('.ctopo-count text'));
/** What a card shows, without its tooltip. */
const faceOf = (r, el) => [...el.querySelectorAll('text')].map((t) => r.textOf(t)).join(' ');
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

test('container view: network caption, host and Protocol Server, simplified proxy, driver and Target cards', async () => {
  const s = recorded();
  const { run } = s;
  const r = await view({ runId: RUN_ID, run, layout: s.layout, peers: s.peers.body.series });
  try {
    // The horizontal network lanes are gone; the caption lists the networks.
    assert.equal(r.query('.ctopo-lane'), null);
    const ctl = run.topology.networks.find((n) => n.kind === 'ctl');
    const sim = run.topology.networks.find((n) => n.kind === 'sim');
    assert.equal(r.textOf(r.query('[data-testid="ctopo-net-ctl"]')), `ctl ${ctl.subnet}`);
    assert.equal(r.textOf(r.query('[data-testid="ctopo-net-sim"]')), `sim ${sim.subnet}`);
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
      const text = faceOf(r, card);
      assert.ok(text.includes(`${t.serviceId} proxy`));
      // The IPs left the card, the tooltip and the dialog (see container-layout.test.js) keep them.
      assert.ok(!text.includes(t.networks.sim.ip) && !text.includes(t.networks.ctl.ip) && !text.includes(t.networks.svc.proxyIp), text);
      const doc = run.services.find((x) => x.serviceId === t.serviceId);
      assert.equal(card.getAttribute('data-container'), t.containers.proxy);
      assert.ok(card.querySelector('title').textContent.includes(t.containers.proxy));
      assert.ok(card.querySelector('title').textContent.includes(doc.docker.proxyId.slice(0, 12)));
      assert.ok(!card.querySelector('title').textContent.includes(doc.docker.proxyId.slice(0, 13)), 'short id (12 chars)');
      for (const l of doc.proxy.listeners) assert.ok(r.textOf(card).includes(`:${l.port}`), `listener :${l.port}`);
    }
    assert.ok(faceOf(r, proxyEl(r, 'inventory-api')).includes('in :8080'));
    const driver = r.query('[data-testid="ctopo-driver"]');
    assert.ok(driver);
    assert.ok(faceOf(r, driver).includes('Driver'));
    assert.ok(!faceOf(r, driver).includes(run.topology.driver.sim.ip), 'no IP on the driver card');

    // Ranks: caller left of callee, the driver in the leftmost service rank.
    const xOf = (el) => Number(/translate\(([-\d.]+)/.exec(el.getAttribute('transform'))[1]);
    assert.equal(xOf(driver), xOf(proxyEl(r, 'order-web')));
    assert.ok(xOf(proxyEl(r, 'order-web')) < xOf(proxyEl(r, 'inventory-api')));
    assert.ok(xOf(host) < xOf(driver));

    // svc network per service (only its short name), its Target with image / state / restarts.
    for (const t of run.topology.services) {
      const net = run.topology.networks.find((n) => n.kind === 'svc' && n.serviceId === t.serviceId);
      const box = r.query(`.ctopo-svcnet[data-service="${t.serviceId}"]`);
      assert.ok(box, `svc box ${t.serviceId}`);
      assert.equal(box.getAttribute('data-network'), net.name);
      assert.equal(faceOf(r, box), net.name.replace(`airsim_${RUN_ID}_`, ''));
      const targets = targetsOf(r, t.serviceId);
      assert.equal(targets.length, 1);
      const doc = run.services.find((x) => x.serviceId === t.serviceId);
      const text = faceOf(r, targets[0]);
      assert.ok(!text.includes(t.networks.svc.targetIp), 'no IP on the Target card');
      assert.ok(r.textOf(targets[0]).includes(doc.image.ref));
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

test('container view: observed call chain with counts, host edge and control lines', async () => {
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
    assert.equal(countOf(r, egress), `REST ${calls}`);
    const sim = edge(r, 'sim', { from: 'order-web', to: 'inventory-api' });
    assert.ok(sim, 'order-web proxy -> inventory-api proxy');
    assert.equal(sim.getAttribute('data-observed'), 'true');
    assert.equal(sim.getAttribute('data-count'), String(calls));
    assert.equal(countOf(r, sim), `REST ${calls}`);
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
    assert.equal(countOf(r, host), `HTTP ${hostCalls}`);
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

    // Clicking an element never navigates (it opens the detail dialog, see the dialog tests below).
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('container view: an expected but unobserved call is dashed in its protocol colour (recorded run, no traffic)', async () => {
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
      assert.ok(!faceOf(r, t).includes(topo.networks.svc.targetIps[i]), 'no IP on the card');
      assert.ok(t.querySelector('title').textContent.includes(topo.networks.svc.targetIps[i]));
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

test('container view: one box per service holds its proxy and svc network box, boxes do not touch', async () => {
  const s = recorded();
  const { run } = s;
  const r = await view({ runId: RUN_ID, run, layout: s.layout, peers: s.peers.body.series });
  try {
    const pods = r.queryAll('[data-testid="ctopo-pod"]');
    assert.deepEqual(pods.map((p) => p.getAttribute('data-service')).sort(), run.topology.services.map((t) => t.serviceId).sort());
    const num = (el, a) => Number(el.getAttribute(a));
    const boxes = pods.map((p) => {
      const rect = p.querySelector('rect');
      return { id: p.getAttribute('data-service'), x: num(rect, 'x'), y: num(rect, 'y'), w: num(rect, 'width'), h: num(rect, 'height') };
    });
    // A visible gap between neighbours.
    const sorted = [...boxes].sort((a, b) => a.x - b.x);
    sorted.slice(1).forEach((b, i) => assert.ok(b.x >= sorted[i].x + sorted[i].w + 4, `${sorted[i].id} / ${b.id}`));
    // The proxy card and the svc network box of each service are inside its box.
    for (const b of boxes) {
      const tr = (el) => /translate\(([-\d.]+)[, ]+([-\d.]+)\)/.exec(el.getAttribute('transform')).slice(1).map(Number);
      const [cx, cy] = tr(proxyEl(r, b.id));
      assert.ok(cx >= b.x && cx < b.x + b.w && cy >= b.y, `proxy of ${b.id}`);
      const [sx, sy] = tr(r.query(`.ctopo-svcnet[data-service="${b.id}"]`));
      assert.ok(sx >= b.x && sx < b.x + b.w && sy < b.y + b.h, `svc box of ${b.id}`);
    }
    assert.ok(r.textOf(pods[0]).includes(`${boxes[0].id} · 프록시 + Target`));
    assert.ok(r.text().includes('서비스 (프록시 + Target)'), 'legend entry');
    // Every service box has its own pastel tint.
    const tints = pods.map((p) => /ctopo-pod-(\d+)/.exec(p.getAttribute('class'))?.[1]);
    assert.ok(tints.every(Boolean));
    assert.equal(new Set(tints).size, pods.length);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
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
    assert.equal(svg.style.width, svg.style.minWidth);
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

// ---------------------------------------------------------------------------------------------------------
// Element dialog: clicking (or Enter / Space on) any element opens a centered dialog, never navigates.

const dialog = (r) => r.query('[data-testid="ctopo-dialog"]');
const press = (r, el, key) => r.act(async () => {
  el.dispatchEvent(new r.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
});
const field = (r, name) => {
  const dd = dialog(r).querySelector(`[data-field="${name}"] dd`);
  assert.ok(dd, `dialog field ${name}`);
  return r.textOf(dd);
};
const tableRows = (r, testId, root = dialog(r)) =>
  [...root.querySelectorAll(`[data-testid="${testId}"] tbody tr`)].map((tr) => [...tr.querySelectorAll('td')].map((c) => r.textOf(c)));
const dlgTitle = (r) => r.textOf(r.document.getElementById(dialog(r).getAttribute('aria-labelledby')));
const logRequests = (r) => r.requests.filter((q) => q.url.includes('/logs')).map((q) => new URL(q.url, 'http://localhost'));
const sumCalls = (series, from, to) => series
  .filter((row) => row.group.direction === 'ingress' && row.group.peer.from === from && row.group.peer.to === to)
  .reduce((a, row) => a + row.count, 0);
const rowOf = (series, from, to, direction = 'ingress') =>
  series.find((row) => row.group.direction === direction && row.group.peer.from === from && row.group.peer.to === to);
const ms = (v) => `${Math.round(v * 10) / 10} ms`;
const viewLogs = (s, extra = {}, opts = {}) =>
  view({ runId: RUN_ID, run: s.run, layout: s.layout, peers: s.peers.body.series, ...extra }, { fetch: fixtureFetch({ ...logRoutes(), ...(opts.routes || {}) }), ...opts });

test('dialog: every element is a keyboard-focusable button', async () => {
  const s = recorded();
  const r = await viewLogs(s);
  try {
    const els = [
      ...r.queryAll('.ctopo-proxy'),
      ...r.queryAll('.ctopo-target'),
      ...r.queryAll('.ctopo-svcnet'),
      ...r.queryAll('.ctopo-edge'),
      r.query('[data-testid="ctopo-driver"]'),
      r.query('[data-testid="ctopo-host"]'),
      r.query('[data-testid="ctopo-ps"]'),
    ];
    assert.ok(r.queryAll('.ctopo-edge').length >= 5);
    // The network caption: native buttons that open the network dialogs.
    const nets = r.queryAll('.ctopo-net-btn');
    assert.deepEqual(nets.map((b) => b.getAttribute('data-net')), ['ctl', 'sim', 'svc']);
    for (const b of nets) {
      assert.equal(b.tagName, 'BUTTON');
      assert.equal(b.getAttribute('aria-haspopup'), 'dialog');
      assert.ok(b.getAttribute('aria-label'), 'accessible name');
    }
    for (const el of els) {
      assert.ok(el, 'element present');
      assert.equal(el.getAttribute('role'), 'button', el.getAttribute('class'));
      assert.equal(el.getAttribute('tabindex'), '0', el.getAttribute('class'));
      assert.equal(el.getAttribute('aria-haspopup'), 'dialog');
      assert.ok(el.getAttribute('aria-label'), 'accessible name');
      assert.ok(el.getAttribute('class').includes('ctopo-click'));
    }
    assert.equal(dialog(r), null, 'closed until clicked');
    assert.equal(r.queryAll('[role="link"]').length, 0, 'no element navigates');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dialog: proxy card — container, image, readiness, Target probe, IPs per network, listeners, calls, heartbeat, logs; Escape closes', async () => {
  const s = recorded();
  const { run } = s;
  const series = s.peers.body.series;
  const doc = run.services.find((x) => x.serviceId === 'order-web');
  const t = run.topology.services.find((x) => x.serviceId === 'order-web');
  const logs = recLogs('order-web', 'proxy').body.items;
  assert.ok(logs.length > 0, 'recorded proxy logs');
  const r = await viewLogs(s);
  try {
    const hash = r.window.location.hash;
    const card = proxyEl(r, 'order-web');
    await click(r, card);
    const dlg = dialog(r);
    assert.ok(dlg, 'dialog opened');
    assert.equal(r.window.location.hash, hash, 'clicking does not navigate');
    assert.equal(dlg.getAttribute('role'), 'dialog');
    assert.equal(dlg.getAttribute('aria-modal'), 'true');
    assert.equal(dlg.getAttribute('data-kind'), 'proxy');
    assert.equal(dlgTitle(r), 'order-web 프록시');
    assert.ok(dlg.contains(r.document.activeElement), 'focus moved into the dialog');

    // Container and image.
    assert.equal(field(r, 'container'), t.containers.proxy);
    assert.ok(field(r, 'containerId').includes(doc.docker.proxyId.slice(0, 12)));
    assert.ok(field(r, 'containerId').includes(doc.docker.proxyId), 'full id');
    assert.equal(dlg.querySelector('[data-field="containerId"] [data-copy]').getAttribute('data-copy'), doc.docker.proxyId);
    assert.equal(field(r, 'proxyImage'), run.proxyImage.ref);
    assert.equal(field(r, 'proxyImageId'), run.proxyImage.id);
    assert.equal(field(r, 'state'), 'running');
    // Readiness of the proxy itself vs. its probe of the Target (recorded: ready, probe 'starting').
    assert.equal(field(r, 'ready'), '예');
    assert.equal(field(r, 'readyAt'), doc.proxy.readyAt);
    assert.equal(field(r, 'version'), doc.proxy.version);
    assert.equal(field(r, 'epoch'), doc.proxy.epoch);
    const probe = dlg.querySelector('[data-section="probe"]');
    assert.ok(r.textOf(probe).startsWith('Target 점검 상태'));
    assert.equal(field(r, 'probeStatus'), doc.proxy.status);
    assert.equal(field(r, 'health'), doc.proxy.health.status);

    // IPs per network with the Docker network names.
    assert.deepEqual(tableRows(r, 'ctopo-proxy-ips'), [
      ['ctl', t.networks.ctl.name, t.networks.ctl.ip],
      ['sim', t.networks.sim.name, t.networks.sim.ip],
      ['svc', t.networks.svc.name, t.networks.svc.proxyIp],
    ]);
    // Listeners: direction, port, mode, bind IPs.
    assert.deepEqual(
      tableRows(r, 'ctopo-listeners'),
      doc.proxy.listeners.map((l) => [l.direction === 'egress' ? 'out (송신)' : 'in (수신)', `:${l.port}`, l.mode, l.ips.join(', ')]),
    );
    // Observed calls through it: in = host -> order-web, out = order-web -> inventory-api.
    assert.equal(field(r, 'in'), String(sumCalls(series, 'host', 'order-web')));
    assert.equal(field(r, 'out'), String(sumCalls(series, 'order-web', 'inventory-api')));
    assert.deepEqual(tableRows(r, 'ctopo-proxy-calls').map((row) => row.slice(0, 3)), [
      ['in (수신)', '호스트 (개발자 PC)', String(sumCalls(series, 'host', 'order-web'))],
      ['out (송신)', 'inventory-api proxy', String(sumCalls(series, 'order-web', 'inventory-api'))],
    ]);
    // Heartbeat counters present on the service doc.
    assert.equal(field(r, 'lastHeartbeatAt'), doc.proxy.lastHeartbeatAt);
    assert.equal(field(r, 'queue'), String(doc.proxy.queue));
    assert.equal(field(r, 'dropped'), String(doc.proxy.dropped));
    assert.equal(field(r, 'spoolBytes'), String(doc.proxy.spool.bytes));
    assert.equal(field(r, 'spoolSegments'), String(doc.proxy.spool.segments));
    assert.equal(field(r, 'gauge-wsConnections'), String(doc.proxy.gauges.wsConnections));

    // Proxy container logs (recorded).
    await r.waitFor(() => dlg.querySelectorAll('.ctopo-log-row').length === logs.length);
    const reqs = logRequests(r);
    assert.ok(reqs.length >= 1);
    for (const u of reqs) {
      assert.equal(u.pathname, `${BASE}/services/order-web/logs`);
      assert.equal(u.searchParams.get('container'), 'proxy');
      assert.equal(u.searchParams.get('tail'), '30');
    }
    assert.ok(r.textOf(dlg.querySelector('[data-testid="ctopo-logs"]')).includes(logs.at(-1).line));
    assert.ok(!r.textOf(dlg).includes('[object Object]'));

    // Escape closes it; focus goes back to the card; still no navigation.
    await press(r, dlg, 'Escape');
    assert.equal(dialog(r), null);
    assert.equal(r.window.location.hash, hash);
    assert.equal(r.document.activeElement, card, 'focus restored to the clicked card');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dialog: Target card — container, image, network, labels, protocols S → T, recent logs (tail=30) with refresh; backdrop closes', async () => {
  const s = recorded();
  const { run } = s;
  const doc = run.services.find((x) => x.serviceId === 'inventory-api');
  const t = run.topology.services.find((x) => x.serviceId === 'inventory-api');
  const net = run.topology.networks.find((n) => n.kind === 'svc' && n.serviceId === 'inventory-api');
  const card = s.layout.groups.flatMap((g) => g.cards).find((c) => c.serviceId === 'inventory-api');
  const logs = recLogs('inventory-api', 'target').body.items;
  assert.equal(logs.length, 30, 'recorded tail=30');
  const r = await viewLogs(s);
  try {
    const hash = r.window.location.hash;
    await click(r, targetsOf(r, 'inventory-api')[0]);
    const dlg = dialog(r);
    assert.ok(dlg);
    assert.equal(r.window.location.hash, hash);
    assert.equal(dlgTitle(r), 'inventory-api Target');
    assert.equal(field(r, 'container'), t.containers.target);
    assert.ok(field(r, 'containerId').includes(doc.docker.targetId));
    assert.equal(field(r, 'state'), doc.status);
    assert.equal(field(r, 'restarts'), String(doc.restarts));
    assert.equal(field(r, 'image'), doc.image.ref);
    assert.equal(field(r, 'imageId'), doc.image.id);
    assert.equal(field(r, 'platform'), doc.image.platform);
    assert.equal(field(r, 'ip'), t.networks.svc.targetIp);
    assert.equal(field(r, 'network'), net.name);
    assert.equal(field(r, 'subnet'), net.subnet);
    // Server metadata labels of the image.
    assert.equal(field(r, 'serverName'), doc.image.labels['io.aircode.sim.server.name']);
    assert.equal(field(r, 'serverVersion'), doc.image.labels['io.aircode.sim.server.version']);
    const protoLabel = JSON.parse(doc.image.labels['io.aircode.sim.protocols']).map((p) => `${p.name} ${p.version}`).join(', ');
    assert.equal(field(r, 'serverProtocols'), protoLabel);
    // Protocols served, S -> T as on the dashboard's service card.
    const v = card.header.versions[0];
    assert.deepEqual(tableRows(r, 'ctopo-protocols'), doc.serves.map((x) => [x.name, x.type, `:${x.port}`, `${v.supported} → ${v.target}`]));
    // Not exposed: no expose URLs section.
    assert.equal(dlg.querySelector('[data-section="expose"]'), null);

    // Recent Target logs: GET .../logs?container=target&tail=30, rows shown in order.
    await r.waitFor(() => dlg.querySelectorAll('.ctopo-log-row').length === logs.length);
    const reqs = logRequests(r);
    assert.ok(reqs.length >= 1);
    for (const u of reqs) {
      assert.equal(u.pathname, `${BASE}/services/inventory-api/logs`);
      assert.equal(u.search, '?container=target&tail=30');
    }
    const lines = [...dlg.querySelectorAll('.ctopo-log-line')].map((el) => r.textOf(el));
    assert.deepEqual(lines, logs.map((x) => x.line));
    assert.equal(r.textOf(dlg.querySelector('.ctopo-log-ts')), logs[0].ts.slice(11, 19));
    assert.ok(dlg.querySelector('.ctopo-logs-box').getAttribute('tabindex') === '0', 'scroll box reachable by keyboard');

    // Refresh fetches again.
    const before = logRequests(r).length;
    await r.click(dlg.querySelector('[data-action="refresh-logs"]'));
    await r.waitFor(() => logRequests(r).length > before && dlg.querySelectorAll('.ctopo-log-row').length === logs.length);

    // Clicking inside the panel keeps it open; the backdrop closes it.
    await click(r, dlg.querySelector('.ctopo-dlg-body'));
    assert.ok(dialog(r));
    await click(r, r.query('[data-testid="ctopo-dialog-backdrop"]'));
    assert.equal(dialog(r), null);
    assert.equal(r.window.location.hash, hash);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dialog: exposed Target shows its expose URL (new tab); ✕ closes; Enter / Space open from keyboard focus', async () => {
  const s = recorded();
  const { run } = s;
  const logs = recLogs('order-web', 'target').body.items;
  const r = await viewLogs(s);
  try {
    const target = targetsOf(r, 'order-web')[0];
    await r.act(async () => target.focus());
    await press(r, target, 'Enter');
    let dlg = dialog(r);
    assert.ok(dlg, 'Enter opens the dialog');
    assert.equal(dlgTitle(r), 'order-web Target');
    const link = dlg.querySelector('[data-section="expose"] a');
    assert.equal(link.getAttribute('href'), run.expose[0].url);
    assert.equal(link.getAttribute('target'), '_blank');
    assert.ok(link.getAttribute('rel').includes('noopener'));
    // order-web carries no protocol versions: '—'.
    const doc = run.services.find((x) => x.serviceId === 'order-web');
    assert.deepEqual(tableRows(r, 'ctopo-protocols'), doc.serves.map((x) => [x.protocol, x.type, `:${x.port}`, '—']));
    await r.waitFor(() => dlg.querySelectorAll('.ctopo-log-row').length === logs.length);
    assert.ok(r.textOf(dlg.querySelector('[data-testid="ctopo-logs"]')).includes(logs[0].line));
    await r.click(dlg.querySelector('[data-testid="ctopo-dialog-x"]'));
    assert.equal(dialog(r), null, '✕ closes');

    const host = r.query('[data-testid="ctopo-host"]');
    await press(r, host, ' ');
    dlg = dialog(r);
    assert.ok(dlg, 'Space opens the dialog');
    assert.equal(dlg.getAttribute('data-kind'), 'host');
    await r.click(dlg.querySelector('[data-action="close"]'));
    assert.equal(dialog(r), null, '닫기 closes');
    assert.equal(r.window.location.hash, '#/');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dialog: driver, host and Protocol Server', async () => {
  const s = recorded();
  const { run } = s;
  const drv = run.services.find((x) => x.role === 'driver');
  const ctl = run.topology.networks.find((n) => n.kind === 'ctl');
  const sim = run.topology.networks.find((n) => n.kind === 'sim');
  const r = await viewLogs(s);
  try {
    // Driver.
    await click(r, r.query('[data-testid="ctopo-driver"]'));
    let dlg = dialog(r);
    assert.equal(dlgTitle(r), 'Driver 컨테이너');
    assert.ok(r.textOf(dlg).includes('적합성 검사(conformance), 시나리오, 부하 테스트를 실행합니다'));
    assert.equal(field(r, 'container'), run.topology.driver.container);
    assert.ok(field(r, 'containerId').includes(drv.docker.proxyId));
    assert.deepEqual(tableRows(r, 'ctopo-driver-ips'), [
      ['ctl', ctl.name, run.topology.driver.ctl.ip],
      ['sim', sim.name, run.topology.driver.sim.ip],
    ]);
    assert.equal(dlg.querySelector('[data-action="open-service"]'), null, 'no service page for the driver');
    await press(r, dlg, 'Escape');

    // Host: expose list with clickable URLs and the entry route host -> proxy ctl IP -> Target.
    await click(r, r.query('[data-testid="ctopo-host"]'));
    dlg = dialog(r);
    assert.equal(dlgTitle(r), '호스트 (개발자 PC)');
    const e = run.expose[0];
    const t = run.topology.services.find((x) => x.serviceId === e.serviceId);
    const rows = tableRows(r, 'ctopo-host-expose');
    assert.deepEqual(rows, [[
      e.serviceId,
      e.url,
      `호스트 (개발자 PC) :${e.hostPort} → ${e.serviceId} proxy ${t.networks.ctl.ip}:${e.port} → Target ${t.networks.svc.targetIp}:${e.port}`,
    ]]);
    const a = dlg.querySelector('[data-testid="ctopo-host-expose"] a');
    assert.equal(a.getAttribute('href'), e.url);
    assert.equal(a.getAttribute('target'), '_blank');
    await press(r, dlg, 'Escape');

    // Protocol Server: ingest / control, ctl network, connected proxies with ctl IPs and readiness.
    await click(r, r.query('[data-testid="ctopo-ps"]'));
    dlg = dialog(r);
    assert.equal(dlgTitle(r), 'Protocol Server');
    assert.equal(field(r, 'ingest'), ':4310');
    assert.equal(field(r, 'network'), ctl.name);
    assert.equal(field(r, 'subnet'), ctl.subnet);
    assert.equal(field(r, 'gateway'), ctl.gateway);
    const proxies = tableRows(r, 'ctopo-ps-proxies');
    const expected = [
      ...run.topology.services.map((x) => {
        const d = run.services.find((y) => y.serviceId === x.serviceId);
        return [x.serviceId, x.containers.proxy.replace(`airsim_${RUN_ID}_`, ''), x.networks.ctl.ip, d.proxy.ready ? 'ready' : 'starting', d.proxy.lastHeartbeatAt];
      }),
      ['driver', run.topology.driver.container.replace(`airsim_${RUN_ID}_`, ''), run.topology.driver.ctl.ip, 'ready', drv.proxy.lastHeartbeatAt],
    ];
    assert.deepEqual(proxies.sort(), expected.sort());
    await press(r, dlg, 'Escape');
    assert.equal(dialog(r), null);
    assert.equal(r.window.location.hash, '#/');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dialog: network caption and svc network box — name, kind, subnet, gateway, members', async () => {
  const s = recorded();
  const { run } = s;
  const nets = run.topology.networks;
  const ctl = nets.find((n) => n.kind === 'ctl');
  const sim = nets.find((n) => n.kind === 'sim');
  const r = await viewLogs(s);
  try {
    const open = async (el) => {
      await click(r, el);
      assert.ok(dialog(r));
      assert.equal(dialog(r).getAttribute('data-kind'), 'network');
    };
    const ipsOf = (root = dialog(r)) => tableRows(r, 'ctopo-net-members', root).map((row) => row[2]).sort();

    await open(r.query('[data-testid="ctopo-net-ctl"]'));
    assert.equal(dlgTitle(r), `네트워크 ${ctl.name}`);
    assert.ok(r.textOf(dialog(r)).includes('ctl — 제어 및 외부 노출용 네트워크입니다.'));
    assert.equal(field(r, 'kind'), 'ctl');
    assert.equal(field(r, 'subnet'), ctl.subnet);
    assert.equal(field(r, 'gateway'), ctl.gateway);
    assert.deepEqual(ipsOf(), [run.topology.driver.ctl.ip, ...run.topology.services.map((x) => x.networks.ctl.ip)].sort());
    await press(r, dialog(r), 'Escape');

    await open(r.query('[data-testid="ctopo-net-sim"]'));
    assert.equal(dlgTitle(r), `네트워크 ${sim.name}`);
    assert.ok(r.textOf(dialog(r)).includes('sim — 서비스 간 통신 네트워크입니다.'));
    assert.equal(field(r, 'subnet'), sim.subnet);
    assert.equal(field(r, 'gateway'), sim.gateway);
    assert.deepEqual(ipsOf(), [run.topology.driver.sim.ip, ...run.topology.services.map((x) => x.networks.sim.ip)].sort());
    await press(r, dialog(r), 'Escape');

    // One svc network box: proxy + Target of that service; it offers the service page.
    const svc = nets.find((n) => n.kind === 'svc' && n.serviceId === 'inventory-api');
    await open(r.query('.ctopo-svcnet[data-service="inventory-api"]'));
    assert.equal(dlgTitle(r), `네트워크 ${svc.name}`);
    assert.ok(r.textOf(dialog(r)).includes('svc — 서비스별 격리 네트워크입니다.'));
    assert.equal(field(r, 'network'), svc.name);
    assert.equal(field(r, 'subnet'), svc.subnet);
    assert.equal(field(r, 'gateway'), svc.gateway);
    assert.deepEqual(tableRows(r, 'ctopo-net-members'), [
      ['프록시 (inventory-api)', run.topology.services.find((x) => x.serviceId === 'inventory-api').containers.proxy, svc.proxyIp],
      ['Target (inventory-api)', run.topology.services.find((x) => x.serviceId === 'inventory-api').containers.target, svc.targetIp],
    ]);
    assert.ok(dialog(r).querySelector('[data-action="open-service"]'));
    await press(r, dialog(r), 'Escape');

    // The svc entry of the caption lists every svc network.
    await open(r.query('[data-testid="ctopo-net-svc"]'));
    assert.equal(dlgTitle(r), 'svc 네트워크 (서비스별 격리망)');
    const svcNets = nets.filter((n) => n.kind === 'svc');
    for (const n of svcNets) {
      const sec = dialog(r).querySelector(`[data-section="net-${n.serviceId}"]`);
      assert.ok(sec, `section ${n.serviceId}`);
      assert.ok(r.textOf(sec).includes(n.name) && r.textOf(sec).includes(n.subnet) && r.textOf(sec).includes(n.gateway));
      assert.deepEqual(ipsOf(sec), [n.proxyIp, n.targetIp].sort());
    }
    await press(r, dialog(r), 'Escape');
    assert.equal(r.window.location.hash, '#/');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dialog: edges — observed calls with errors and p50/p95, chain segments, expected-only edge', async () => {
  const s = recorded();
  const { run } = s;
  const series = s.peers.body.series;
  const simRow = rowOf(series, 'order-web', 'inventory-api');
  const hostRow = rowOf(series, 'host', 'order-web');
  const egressRow = rowOf(series, 'order-web', 'inventory-api', 'egress');
  assert.ok(simRow && hostRow && egressRow);
  const r = await viewLogs(s);
  try {
    // order-web proxy -> inventory-api proxy (sim).
    await click(r, edge(r, 'sim', { from: 'order-web', to: 'inventory-api' }));
    let dlg = dialog(r);
    assert.equal(dlg.getAttribute('data-kind'), 'edge');
    assert.equal(dlgTitle(r), 'order-web proxy → inventory-api proxy');
    assert.equal(field(r, 'path'), '프록시 → 프록시 (sim 네트워크)');
    assert.equal(field(r, 'network'), run.topology.networks.find((n) => n.kind === 'sim').name);
    assert.equal(field(r, 'observed'), '관측됨');
    assert.equal(field(r, 'calls'), String(simRow.count));
    assert.equal(field(r, 'errors'), `${simRow.errors} (0%)`);
    assert.equal(field(r, 'p50'), ms(simRow.p50));
    assert.equal(field(r, 'p95'), ms(simRow.p95));
    await press(r, dlg, 'Escape');

    // host -> order-web proxy with its URL.
    await click(r, edge(r, 'host', { from: 'host', to: 'order-web' }));
    dlg = dialog(r);
    assert.equal(dlgTitle(r), '호스트 (개발자 PC) → order-web proxy');
    assert.equal(field(r, 'calls'), String(hostRow.count));
    assert.equal(field(r, 'p50'), ms(hostRow.p50));
    assert.equal(field(r, 'network'), run.topology.networks.find((n) => n.kind === 'ctl').name);
    assert.equal(dlg.querySelector('[data-field="urls"] a').getAttribute('href'), run.expose[0].url);
    await press(r, dlg, 'Escape');

    // order-web Target -> order-web proxy (egress segment, egress-direction latency).
    await click(r, edge(r, 'egress', { service: 'order-web' }));
    assert.equal(dlgTitle(r), 'order-web Target → order-web proxy');
    assert.equal(field(r, 'calls'), String(simRow.count));
    assert.equal(field(r, 'p50'), ms(egressRow.p50));
    assert.equal(field(r, 'p95'), ms(egressRow.p95));
    assert.equal(field(r, 'network'), run.topology.networks.find((n) => n.kind === 'svc' && n.serviceId === 'order-web').name);
    await press(r, dialog(r), 'Escape');

    // inventory-api proxy -> inventory-api Target (ingress segment).
    await click(r, edge(r, 'ingress', { service: 'inventory-api', replica: '0' }));
    assert.equal(dlgTitle(r), 'inventory-api proxy → inventory-api Target');
    assert.equal(field(r, 'calls'), String(simRow.count));
    assert.equal(field(r, 'p50'), ms(simRow.p50));
    await press(r, dialog(r), 'Escape');
    assert.equal(r.window.location.hash, '#/');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }

  // Without traffic the same edge is only expected.
  const r2 = await viewLogs(s, { peers: [] });
  try {
    await click(r2, edge(r2, 'sim', { from: 'order-web', to: 'inventory-api' }));
    assert.equal(field(r2, 'observed'), '예상되었으나 관측되지 않음');
    assert.equal(field(r2, 'calls'), '0');
    assert.equal(dialog(r2).querySelector('[data-field="p50"]'), null);
    assert.equal(dialog(r2).querySelector('[data-field="errors"]'), null);
    assertNoErrors(r2);
  } finally {
    await r2.unmount();
  }
});

// Requests of the pages embedded in the dialog. The service page uses the recorded run + coverage of this recording
// and the recorded (empty) open-connections list (fixtures/events-open.json); /me is fixtures/me.json. The
// container-topology recording holds no traffic events, so the traffic log list and the event detail are the
// ones recorded by record-logs-m4c.mjs (fixtures/logs-m4c.json, another run of the same server) served as is;
// only the request URL is this run's.
const m4c = loadFixture('logs-m4c');
const m4cList = () => clone(m4c.responses[`/api/sim/runs/${m4c._recorded.runId}/events?limit=100`]);
const m4cEventId = m4c._recorded.events.replica0;
const m4cEvent = () => clone(m4c.responses[`/api/sim/runs/${m4c._recorded.runId}/events/${m4cEventId}`]);
const meFx = loadFixture('me');
const embedRoutes = (s) => ({
  ...logRoutes(),
  'GET /api/sim/me': () => clone(meFx.body),
  [`GET ${BASE}`]: () => ({ status: 200, body: clone(s.run) }),
  [`GET ${BASE}/coverage`]: () => clone(s.coverage),
  [`GET ${BASE}/events?serviceId=inventory-api&phase=open&limit=200`]: () => clone(openEvents),
  [`GET ${BASE}/events?service=inventory-api&limit=100`]: () => m4cList(),
  [`GET ${BASE}/events?service=order-web&limit=100`]: () => m4cList(),
  [`GET ${BASE}/events/${m4cEventId}`]: () => m4cEvent(),
});
const viewEmbed = (s, extra = {}, opts = {}) =>
  view({ runId: RUN_ID, run: s.run, layout: s.layout, peers: s.peers.body.series, ...extra }, { fetch: fixtureFetch(embedRoutes(s)), ...opts });
const eventRequests = (r) => r.requests.map((q) => new URL(q.url, 'http://localhost')).filter((u) => u.pathname.endsWith('/events'));

test('dialog: "서비스 화면 열기" shows the real service page inside the dialog; the hash does not change; ← 뒤로 returns', async () => {
  const s = recorded();
  const r = await viewEmbed(s);
  try {
    await click(r, targetsOf(r, 'inventory-api')[0]);
    assert.equal(r.window.location.hash, '#/');
    assert.equal(dlgTitle(r), 'inventory-api Target');
    assert.equal(dialog(r).getAttribute('data-view'), 'info');
    assert.ok(!dialog(r).classList.contains('ctopo-dlg-wide'));
    assert.equal(dialog(r).querySelector('[data-action="back"]'), null);
    const btn = dialog(r).querySelector('[data-action="open-service"]');
    assert.equal(r.textOf(btn), '서비스 화면 열기');
    await r.click(btn);

    // Same dialog, large size, service page view with its own title, tabs and overview (recorded run document).
    assert.ok(dialog(r));
    assert.equal(r.window.location.hash, '#/');
    assert.equal(dialog(r).getAttribute('data-view'), 'service');
    assert.ok(dialog(r).classList.contains('ctopo-dlg-wide'));
    assert.equal(dlgTitle(r), 'inventory-api · 서비스 화면');
    const embed = dialog(r).querySelector('[data-testid="ctopo-embed"][data-view="service"]');
    assert.ok(embed);
    assert.equal(r.textOf(embed.querySelector('h1.page-title')), 'inventory-api');
    assert.deepEqual([...embed.querySelectorAll('[role=tab]')].map((el) => r.textOf(el)), ['개요', '커버리지', '보낸 요청', '컨테이너 로그', '적합성', 'Plan']);
    const doc = s.run.services.find((x) => x.serviceId === 'inventory-api');
    await r.waitFor(() => r.textOf(embed).includes(doc.image.ref));
    // Embedded: no "← 대시보드" link; the footer has no open-service / open-logs buttons.
    assert.ok(!r.textOf(embed).includes('← 대시보드'));
    assert.equal(embed.querySelector(`a[href="#/runs/${RUN_ID}"]`), null);
    assert.equal(dialog(r).querySelector('[data-action="open-service"]'), null);
    assert.equal(dialog(r).querySelector('[data-action="open-logs"]'), null);
    // /me was fetched once for the page (no `me` prop) and the run, coverage and open connections were requested.
    assert.equal(r.requests.filter((q) => q.url.endsWith('/api/sim/me')).length, 1);
    assert.ok(r.requests.some((q) => q.url.endsWith(`${BASE}/coverage`)));
    assert.equal(r.window.location.hash, '#/');

    // ← 뒤로 returns to the element details (same dialog, normal size).
    const back = dialog(r).querySelector('[data-action="back"]');
    assert.equal(r.textOf(back), '← 뒤로');
    await r.click(back);
    assert.equal(dialog(r).getAttribute('data-view'), 'info');
    assert.equal(dlgTitle(r), 'inventory-api Target');
    assert.ok(!dialog(r).classList.contains('ctopo-dlg-wide'));
    assert.equal(dialog(r).querySelector('[data-testid="ctopo-embed"]'), null);
    assert.ok(dialog(r).querySelector('[data-action="open-service"]'));
    assert.equal(r.window.location.hash, '#/');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dialog: "트래픽 로그 보기" shows the logs table filtered to the service; the hash does not change; Escape closes the drawer only', async () => {
  const s = recorded();
  const r = await viewEmbed(s);
  try {
    await click(r, proxyEl(r, 'inventory-api'));
    const btn = dialog(r).querySelector('[data-action="open-logs"]');
    assert.equal(r.textOf(btn), '트래픽 로그 보기');
    await r.click(btn);
    assert.equal(r.window.location.hash, '#/');
    assert.equal(dialog(r).getAttribute('data-view'), 'logs');
    assert.ok(dialog(r).classList.contains('ctopo-dlg-wide'));
    assert.equal(dlgTitle(r), 'inventory-api · 트래픽 로그');
    const embed = dialog(r).querySelector('[data-testid="ctopo-embed"][data-view="logs"]');
    assert.ok(embed.querySelector('.logs-page.logs-embedded'));

    // The events request carries service=inventory-api and the service filter input shows it.
    const list = m4cList();
    await r.waitFor(() => embed.querySelectorAll('.logs-row').length === list.items.length);
    const reqs = eventRequests(r).filter((u) => u.pathname === `${BASE}/events`);
    // (StrictMode runs the load effect twice; every request carries the filter.)
    assert.ok(reqs.length >= 1);
    for (const u of reqs) assert.equal(u.search, '?service=inventory-api&limit=100');
    assert.equal(embed.querySelector('.logs-filters input').value, 'inventory-api');
    assert.equal(r.window.location.hash, '#/');

    // Event drawer above the dialog; Escape closes only the drawer, a second Escape the dialog.
    await r.click(embed.querySelector(`.logs-row[data-event-id="${m4cEventId}"]`));
    await r.waitFor(() => embed.querySelector('.drawer .logs-drawer .actions'));
    assert.ok(embed.querySelector('.logs-embedded .drawer'));
    assert.equal(r.window.location.hash, '#/');
    await press(r, embed.querySelector('.drawer'), 'Escape');
    assert.equal(embed.querySelector('.drawer'), null);
    assert.ok(dialog(r));
    assert.equal(dialog(r).getAttribute('data-view'), 'logs');
    await press(r, dialog(r), 'Escape');
    assert.equal(dialog(r), null);
    assert.equal(r.window.location.hash, '#/');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dialog: service page "로그" opens the logs view in the dialog; an in-page link closes the dialog, then navigates', async () => {
  const s = recorded();
  const r = await viewEmbed(s, { me: meFx.body.user });
  try {
    await click(r, proxyEl(r, 'inventory-api'));
    await r.click(dialog(r).querySelector('[data-action="open-service"]'));
    await r.waitFor(() => r.requests.some((q) => q.url.endsWith(`${BASE}/coverage`)));
    // `me` was given: the service page needs no /me request.
    assert.equal(r.requests.filter((q) => q.url.endsWith('/api/sim/me')).length, 0);
    const svcLogs = dialog(r).querySelector('[data-action="svc-open-logs"]');
    assert.equal(r.textOf(svcLogs), '로그');
    await r.click(svcLogs);
    assert.equal(dialog(r).getAttribute('data-view'), 'logs');
    assert.equal(r.window.location.hash, '#/');
    await r.waitFor(() => eventRequests(r).some((u) => u.pathname === `${BASE}/events` && u.searchParams.get('service') === 'inventory-api'));
    // Back pops one level (logs -> service page -> element details).
    await r.click(dialog(r).querySelector('[data-action="back"]'));
    assert.equal(dialog(r).getAttribute('data-view'), 'service');

    // "Plan 격차" is a page link: the dialog closes and the hash moves to the plan gap page.
    const planLink = [...dialog(r).querySelectorAll('a')].find((a) => r.textOf(a) === 'Plan 격차');
    assert.ok(planLink);
    await r.click(planLink);
    assert.equal(dialog(r), null);
    assert.equal(r.window.location.hash, `#/runs/${RUN_ID}/services/inventory-api/plan`);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dialog: logs request failure shows the error inside the dialog', async () => {
  const s = recorded();
  // The logs route answers 503 { error: 'container logs are not available' } when the Docker log reader is off
  // (server/routes/logs.js).
  const r = await view(
    { runId: RUN_ID, run: s.run, layout: s.layout, peers: s.peers.body.series },
    { fetch: fixtureFetch({ [`GET ${BASE}/services/inventory-api/logs?*`]: { status: 503, body: { error: 'container logs are not available', code: 'unavailable' } } }) },
  );
  try {
    await click(r, targetsOf(r, 'inventory-api')[0]);
    await r.waitFor(() => dialog(r).querySelector('[data-testid="ctopo-logs"] [data-state="error"]'));
    assert.equal(
      r.textOf(dialog(r).querySelector('[data-testid="ctopo-logs"] [data-state="error"]')),
      '로그를 불러오지 못했습니다: container logs are not available',
    );
    assert.equal(dialog(r).querySelectorAll('.ctopo-log-row').length, 0);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dialog: replica #n shows its own container and only its log rows; a virtual service opens its proxy (recorded M4 run)', async () => {
  const m4 = loadFixture('run-m4');
  const runM4 = rec(m4._recorded.runId, m4.responses).body;
  const layoutM4 = rec('/layout', m4.responses).body;
  const peersM4 = rec('direction', m4.responses).body;
  const storeLogs = rec('/services/store/logs?tail=200&container=target', m4.responses).body;
  // Derived copy of the recorded rows: the last 30, as a tail=30 request would return them.
  const tail30 = { items: storeLogs.items.slice(-30) };
  assert.ok(tail30.items.some((x) => x.replica === 1) && tail30.items.some((x) => x.replica === 0));
  const B = `/api/sim/runs/${runM4.runId}`;
  const r = await view(
    { runId: runM4.runId, run: runM4, layout: layoutM4, peers: peersM4 },
    { fetch: fixtureFetch({ [`GET ${B}/services/store/logs?container=target&tail=30`]: () => clone(tail30) }) },
  );
  try {
    const doc = runM4.services.find((x) => x.serviceId === 'store');
    const topo = runM4.topology.services.find((x) => x.serviceId === 'store');
    await click(r, targetsOf(r, 'store')[1]);
    const dlg = dialog(r);
    assert.equal(dlgTitle(r), 'store Target #1');
    assert.equal(field(r, 'container'), topo.containers.targets[1]);
    assert.ok(field(r, 'containerId').includes(doc.replicas[1].containerId));
    assert.equal(field(r, 'ip'), topo.networks.svc.targetIps[1]);
    assert.equal(field(r, 'state'), doc.replicas[1].state);
    const mine = tail30.items.filter((x) => x.replica === 1);
    await r.waitFor(() => dlg.querySelectorAll('.ctopo-log-row').length === mine.length);
    assert.deepEqual([...dlg.querySelectorAll('.ctopo-log-line')].map((el) => r.textOf(el)), mine.map((x) => x.line));
    assert.ok(!r.textOf(dlg).includes('store replica 0 listening'));
    for (const u of logRequests(r)) assert.equal(u.search, '?container=target&tail=30');
    await press(r, dlg, 'Escape');

    assertNoErrors(r);

    // The virtual service box opens the ledger proxy dialog (no Target). Its proxy logs were not recorded for
    // this run, so the request (container=proxy&tail=30) goes unanswered: it must be the only reported error.
    await click(r, r.query('.ctopo-virtual[data-service="ledger"]'));
    assert.equal(dlgTitle(r), 'ledger 프록시');
    assert.ok(r.textOf(dialog(r)).includes('가상 서비스입니다.'));
    await r.flush(20);
    assert.ok(r.errors.length > 0);
    for (const e of r.errors) {
      assert.equal(e.kind, 'fetch-unmatched');
      assert.ok(e.message.includes(`GET ${B}/services/ledger/logs?container=proxy&tail=30`), e.message);
    }
    r.errors.length = 0;
    assert.ok(dialog(r).querySelector('[data-testid="ctopo-logs"][data-container="proxy"] [data-state="error"]'));
  } finally {
    await r.unmount();
  }
});

test('dashboard: clicking in the container view opens the dialog and keeps the dashboard', async () => {
  const s = recorded();
  const r = await dash(s, { hash: `#/runs/${RUN_ID}`, storage: { [VIEW_KEY]: 'containers' } });
  try {
    await r.waitFor(() => r.query('[data-testid="container-topology"]') && proxyEl(r, 'inventory-api'));
    await click(r, proxyEl(r, 'inventory-api'));
    assert.equal(r.window.location.hash, `#/runs/${RUN_ID}`);
    assert.equal(dlgTitle(r), 'inventory-api 프록시');
    await r.waitFor(() => dialog(r).querySelectorAll('.ctopo-log-row').length === recLogs('inventory-api', 'proxy').body.items.length);
    await press(r, dialog(r), 'Escape');
    assert.equal(dialog(r), null);
    assert.ok(r.query('[data-testid="container-topology"]'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
