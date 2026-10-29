// Topology render test: the layout comes from the real buildLayout (recorded run + service plan),
// peers from the recorded metrics response.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLayout } from '../../server/layout/index.js';
import { assertNoErrors, clone, loadFixture, renderComponent } from './harness.js';

const run = loadFixture('run').body;
const plan = loadFixture('service-plan').body;
const peers = loadFixture('run-metrics-peers').body;
const RUN_ID = run.runId;
const ENTRY = 'components/Topology.jsx';

/** The recorded store-web consumes store-api (observed in peers); store-api -> store-db is derived (never observed). */
function recordedLayout() {
  const r = clone(run);
  r.config.services.find((s) => s.id === 'store-api').consumes = ['store-db'];
  return buildLayout({ run: r, services: r.services, plans: [plan] });
}

const nodeEl = (r, id) => r.queryAll('.topo-node').find((n) => n.getAttribute('data-service') === id) || null;
const edgeEl = (r, from, to) => r.queryAll('.topo-edge').find((e) => e.getAttribute('data-from') === from && e.getAttribute('data-to') === to) || null;

test('Topology: nodes, clusters, observed and dashed expected edges, navigation', async () => {
  const layout = recordedLayout();
  assert.ok(layout.topology.nodes.length >= 3);
  const r = await renderComponent(ENTRY, 'Topology', { runId: RUN_ID, layout, peers });
  try {
    for (const n of layout.topology.nodes) assert.ok(nodeEl(r, n.serviceId), `node ${n.serviceId}`);
    for (const g of layout.groups) {
      const c = r.queryAll('.topo-cluster').find((x) => x.getAttribute('data-group') === g.id);
      assert.ok(c, `cluster ${g.id}`);
      // Built-in groups (infra, clients) are translated; others keep their title.
      const KO = { infra: '인프라', clients: '클라이언트' };
      assert.ok(r.textOf(c).includes(KO[g.id] && g.title === g.id ? KO[g.id] : g.title), `cluster title ${g.id}`);
    }
    const observed = edgeEl(r, 'store-web', 'store-api');
    assert.ok(observed, 'observed edge store-web -> store-api');
    assert.equal(observed.getAttribute('data-observed'), 'true');
    assert.ok(!observed.getAttribute('stroke-dasharray'));
    // Not observed: host -> store-web is external and ignored; no edge starts at the host.
    assert.equal(r.queryAll('.topo-edge').filter((e) => e.getAttribute('data-from') === 'host').length, 0);
    const dashed = edgeEl(r, 'store-api', 'store-db');
    assert.ok(dashed, 'expected edge store-api -> store-db');
    assert.equal(dashed.getAttribute('data-observed'), 'false');
    assert.ok(dashed.getAttribute('stroke-dasharray'));
    assert.ok(r.query('svg').getAttribute('viewBox'));
    assert.ok(!r.text().includes('[object Object]'));

    // SVG elements have no click() in happy-dom: dispatch the event like a browser would.
    const target = nodeEl(r, 'store-api');
    await r.act(async () => {
      target.dispatchEvent(new r.window.MouseEvent('click', { bubbles: true }));
    });
    assert.equal(globalThis.location.hash, `#/runs/${RUN_ID}/services/store-api`);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('Topology: 17 services (compact layout size) and the empty layout render without errors', async () => {
  const big = clone(run);
  const tpl = big.config.services.find((s) => s.id === 'store-api');
  big.config.services = [];
  for (let i = 0; i < 17; i++) {
    const s = clone(tpl);
    s.id = `svc-${String(i).padStart(2, '0')}`;
    s.consumes = i ? [`svc-${String(i - 1).padStart(2, '0')}`] : [];
    big.config.services.push(s);
  }
  const layout = buildLayout({ run: big, services: [], plans: [] });
  assert.equal(layout.topology.nodes.length, 17);
  let r = await renderComponent(ENTRY, 'Topology', { runId: RUN_ID, layout, peers });
  try {
    assert.equal(r.queryAll('.topo-node').length, 17);
    assert.equal(r.queryAll('.topo-edge.dashed').length, 16);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  r = await renderComponent(ENTRY, 'Topology', { runId: RUN_ID, layout: { runId: RUN_ID, topology: { nodes: [], expectedEdges: [] }, groups: [] }, peers: { series: [] } });
  try {
    assert.equal(r.queryAll('.topo-node').length, 0);
    assert.ok(r.query('.topology-empty'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});
