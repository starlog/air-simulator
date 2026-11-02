// Layered layout of the container topology view (components/ContainerTopology.jsx): dagre placement from the declared
// structure, stable positions, simplified cards, focus highlighting and the network caption.
// Responses are the real recorded ones (fixtures/topology-delivery.json: ops-console -> order-api -> payment-rpc,
// ops-console -> payment-rpc, ops-console -> tracker-gw, host -> ops-console; container-topology.json; run-m4.json with
// replicas and a virtual service). Larger graphs and cycles are derived: copies of the recorded documents and peers rows.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderComponent, renderPage } from './harness.js';

const fx = loadFixture('topology-delivery');
const RUN_ID = fx._recorded.runId;
const ENTRY = 'components/ContainerTopology.jsx';
const PILL_H = 17;

const recOf = (f, suffix) => {
  const key = Object.keys(f.responses).find((k) => k.endsWith(suffix));
  assert.ok(key, `recorded response *${suffix}`);
  return clone(f.responses[key].body);
};
const recorded = () => ({ run: recOf(fx, RUN_ID), layout: recOf(fx, '/layout'), peers: recOf(fx, 'direction').series });
const inventory = () => {
  const f = loadFixture('container-topology');
  return { run: recOf(f, f._recorded.runId), layout: recOf(f, '/layout'), peers: recOf(f, 'direction').series };
};
const m4 = () => {
  const f = loadFixture('run-m4');
  return { run: recOf(f, f._recorded.runId), layout: recOf(f, '/layout'), peers: recOf(f, 'direction') };
};
// The element dialogs request the container logs: the recorded responses.
const logRoutes = () => Object.fromEntries(Object.entries(fx.responses).filter(([k]) => k.includes('/logs?')).map(([k, v]) => [k, () => clone(v)]));
const render = (s, extra = {}, opts = {}) =>
  renderComponent(ENTRY, 'ContainerTopology', { runId: s.run.runId, run: s.run, layout: s.layout, peers: s.peers, ...extra }, { fetch: fixtureFetch(logRoutes()), ...opts });

/**
 * The recorded run grown to `n` services with `declared` calls (indexes into the service list, the recorded ids first) as
 * the layout's expected edges: documents copied from payment-rpc, peers rows from a recorded row. `observed` [from, to,
 * count] rows default to one per declared call.
 */
function derived(n, declared, { observed, expose = [0] } = {}) {
  const s = recorded();
  const tpl = s.run.topology.services.find((x) => x.serviceId === 'payment-rpc');
  const doc = s.run.services.find((x) => x.serviceId === 'payment-rpc');
  const cfg = s.run.config.services.find((x) => x.id === 'payment-rpc');
  const row = s.peers.find((x) => x.group.direction === 'ingress' && x.group.peer.to === 'payment-rpc');
  for (let i = s.run.topology.services.length; i < n; i++) {
    const id = `svc-${String(i).padStart(2, '0')}`;
    s.run.topology.services.push({ ...clone(tpl), serviceId: id });
    s.run.services.push({ ...clone(doc), serviceId: id });
    s.run.config.services.push({ ...clone(cfg), id, consumes: [] });
  }
  const ids = s.run.topology.services.map((x) => x.serviceId);
  for (const c of s.run.config.services) c.consumes = [];
  s.layout.topology.expectedEdges = declared.map(([a, b]) => ({ from: ids[a], to: ids[b] }));
  s.peers = (observed || declared.map(([a, b], i) => [a, b, (i + 1) * 17])).map(([a, b, count]) => ({
    ...clone(row),
    count,
    group: { serviceId: ids[b], peer: { from: ids[a], to: ids[b] }, direction: 'ingress' },
  }));
  s.run.expose = expose.map((i, k) => ({ serviceId: ids[i], port: 3000, hostPort: 20001 + k, url: `http://127.0.0.1:${20001 + k}` }));
  return s;
}

// A gateway, three APIs, their backends, one shared sink: 12 services in 5 ranks.
const TWELVE = [[0, 1], [0, 2], [0, 3], [1, 4], [1, 5], [2, 5], [2, 6], [3, 6], [3, 7], [4, 8], [5, 8], [5, 9], [6, 9], [6, 10], [7, 10], [8, 11], [9, 11], [10, 11]];

const rectBox = (rect) => {
  const x = Number(rect.getAttribute('x') ?? 0);
  const y = Number(rect.getAttribute('y') ?? 0);
  const w = Number(rect.getAttribute('width'));
  const h = Number(rect.getAttribute('height'));
  return { left: x, top: y, right: x + w, bottom: y + h };
};
/** Box of a `translate`d card. */
const cardBox = (el) => {
  const [, x, y] = /translate\(([-\d.]+),([-\d.]+)\)/.exec(el.getAttribute('transform'));
  const b = rectBox(el.querySelector(':scope > rect'));
  return { left: Number(x) + b.left, top: Number(y) + b.top, right: Number(x) + b.right, bottom: Number(y) + b.bottom };
};
const podBox = (r, id) => rectBox(r.query(`[data-testid="ctopo-pod"][data-service="${id}"] > rect`));
const proxy = (r, id) => r.query(`.ctopo-proxy[data-service="${id}"]`);
const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
const inside = (a, b) => a.left >= b.left && a.right <= b.right && a.top >= b.top && a.bottom <= b.bottom;
const faceOf = (r, el) => [...el.querySelectorAll('text')].map((t) => r.textOf(t)).join(' ');
const click = (r, el) => r.act(async () => {
  el.dispatchEvent(new r.window.MouseEvent('click', { bubbles: true }));
});
const press = (r, el, key) => r.act(async () => {
  el.dispatchEvent(new r.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
});
const hover = (r, el) => r.act(async () => {
  el.dispatchEvent(new r.window.MouseEvent('mouseover', { bubbles: true }));
});
const dialog = (r) => r.query('[data-testid="ctopo-dialog"]');
const closeDialog = (r) => press(r, dialog(r), 'Escape');
const field = (r, name) => r.textOf(dialog(r).querySelector(`[data-field="${name}"] dd`));
const tableText = (r, testId) => r.textOf(dialog(r).querySelector(`[data-testid="${testId}"]`));

function pointsOf(d) {
  const points = [];
  for (const m of d.matchAll(/[MLQ]\s*([-\d.]+),([-\d.]+)(?:\s+([-\d.]+),([-\d.]+))?/g)) {
    points.push({ x: Number(m[1]), y: Number(m[2]) });
    if (m[3] !== undefined) points.push({ x: Number(m[3]), y: Number(m[4]) });
  }
  return points;
}
const linesOf = (r) =>
  r.queryAll('.ctopo-edge[data-kind="sim"], .ctopo-edge[data-kind="driver"], .ctopo-edge[data-kind="host"]').map((e) => ({
    from: e.getAttribute('data-from'),
    to: e.getAttribute('data-to'),
    el: e,
    points: pointsOf(e.querySelector('path').getAttribute('d')),
  }));
const side = (a, b, c) => (c.y - a.y) * (b.x - a.x) - (b.y - a.y) * (c.x - a.x);
const segmentsCross = (a, b, c, d) => side(a, c, d) * side(b, c, d) < 0 && side(a, b, c) * side(a, b, d) < 0;
/** Number of pairs of lines that cross, from the rendered geometry. */
function crossings(lines) {
  let n = 0;
  lines.forEach((l, i) => lines.slice(i + 1).forEach((m) => {
    for (let a = 1; a < l.points.length; a++) {
      for (let b = 1; b < m.points.length; b++) {
        if (segmentsCross(l.points[a - 1], l.points[a], m.points[b - 1], m.points[b])) {
          n += 1;
          return;
        }
      }
    }
  }));
  return n;
}
const pillBoxes = (r) => r.queryAll('.ctopo-count').map((p) => {
  const [, x, y] = /translate\(([-\d.]+),([-\d.]+)\)/.exec(p.getAttribute('transform'));
  const w = Number(p.getAttribute('data-pill-w'));
  return { left: Number(x) - w / 2, right: Number(x) + w / 2, top: Number(y) - PILL_H / 2, bottom: Number(y) + PILL_H / 2 };
});
function assertNoPillOverlap(r) {
  const boxes = pillBoxes(r);
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => assert.ok(!overlap(a, b), `pills overlap ${JSON.stringify([a, b])}`)));
}
/** Pods, the driver, the host and the Protocol Server never overlap; every proxy, svc box and Target stays inside its pod. */
function assertBoxes(r) {
  const boxes = [
    ...r.queryAll('[data-testid="ctopo-pod"]').map((p) => ({ name: p.getAttribute('data-service'), ...rectBox(p.querySelector('rect')) })),
    ...['ctopo-host', 'ctopo-ps', 'ctopo-driver'].map((id) => r.query(`[data-testid="${id}"]`)).filter(Boolean).map((el) => ({ name: el.getAttribute('data-testid'), ...cardBox(el) })),
  ];
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => assert.ok(!overlap(a, b), `${a.name} / ${b.name}: ${JSON.stringify([a, b])}`)));
  for (const pod of r.queryAll('[data-testid="ctopo-pod"]')) {
    const id = pod.getAttribute('data-service');
    const box = rectBox(pod.querySelector('rect'));
    const parts = r.queryAll(`.ctopo-proxy[data-service="${id}"], .ctopo-target[data-service="${id}"], .ctopo-svcnet[data-service="${id}"], .ctopo-virtual[data-service="${id}"]`);
    assert.ok(parts.length >= 2, `${id} has its parts`);
    for (const el of parts) assert.ok(inside(cardBox(el), box), `${el.getAttribute('class')} of ${id} inside its box`);
  }
}
/** True when the segment a-b passes through the inside of the box (sampled every 2 px; its border does not count). */
function segmentInBox(box, a, b) {
  const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 2));
  for (let i = 0; i <= n; i++) {
    const x = a.x + ((b.x - a.x) * i) / n;
    const y = a.y + ((b.y - a.y) * i) / n;
    if (x > box.left && x < box.right && y > box.top && y < box.bottom) return true;
  }
  return false;
}
/** No line runs through a card or an svc box, no pill sits on one. */
function assertLinesClearOfCards(r) {
  const cards = ['.ctopo-proxy', '.ctopo-target', '.ctopo-svcnet', '.ctopo-virtual', '.ctopo-driver', '[data-testid="ctopo-host"]', '[data-testid="ctopo-ps"]']
    .flatMap((sel) => r.queryAll(sel))
    .map((el) => ({ name: `${el.getAttribute('class')} ${el.getAttribute('data-service')}`, box: cardBox(el) }));
  for (const l of linesOf(r)) {
    for (const c of cards) {
      for (let i = 1; i < l.points.length; i++) assert.ok(!segmentInBox(c.box, l.points[i - 1], l.points[i]), `${l.from}>${l.to} through ${c.name}`);
    }
  }
  for (const p of r.queryAll('.ctopo-edge[data-kind="sim"] .ctopo-count, .ctopo-edge[data-kind="host"] .ctopo-count, .ctopo-edge[data-kind="driver"] .ctopo-count')) {
    const [, x, y] = /translate\(([-\d.]+),([-\d.]+)\)/.exec(p.getAttribute('transform'));
    const w = Number(p.getAttribute('data-pill-w'));
    const box = { left: Number(x) - w / 2, right: Number(x) + w / 2, top: Number(y) - PILL_H / 2, bottom: Number(y) + PILL_H / 2 };
    for (const c of cards) assert.ok(!overlap(box, c.box), `pill on ${c.name}: ${JSON.stringify(box)}`);
  }
}
/** Every box and card of the diagram and the size of the diagram. */
function positions(r) {
  const snap = {};
  for (const el of r.queryAll('[data-testid="ctopo-pod"]')) snap[`pod:${el.getAttribute('data-service')}`] = rectBox(el.querySelector('rect'));
  for (const sel of ['.ctopo-proxy', '.ctopo-target', '.ctopo-svcnet', '.ctopo-virtual']) {
    for (const el of r.queryAll(sel)) snap[`${sel}:${el.getAttribute('data-service')}:${el.getAttribute('data-replica') ?? ''}`] = cardBox(el);
  }
  for (const id of ['ctopo-host', 'ctopo-ps', 'ctopo-driver']) snap[id] = cardBox(r.query(`[data-testid="${id}"]`));
  const svg = r.query('.ctopo-svg');
  snap.size = [svg.getAttribute('data-width'), svg.getAttribute('height')];
  return snap;
}
const peerRow = (s, from, to, count) => {
  const row = s.peers.find((x) => x.group.direction === 'ingress');
  return { ...clone(row), count, group: { serviceId: to, peer: { from, to }, direction: 'ingress' } };
};

// ---------------------------------------------------------------------------------------------------------
// Placement

test('layered placement of the delivery demo: callers left of callees, same depth stacked, host far left', async () => {
  const r = await render(recorded());
  try {
    const left = (id) => cardBox(proxy(r, id)).left;
    assert.ok(left('ops-console') < left('order-api'), 'ops-console left of order-api');
    assert.ok(left('order-api') < left('payment-rpc'), 'order-api left of payment-rpc');
    assert.equal(left('tracker-gw'), left('order-api'), 'tracker-gw has the rank of order-api');
    assert.notEqual(cardBox(proxy(r, 'tracker-gw')).top, cardBox(proxy(r, 'order-api')).top, 'stacked');
    const stacked = [podBox(r, 'tracker-gw'), podBox(r, 'order-api')];
    assert.ok(!overlap(stacked[0], stacked[1]));
    // One host box at the far left, its edge to the exposed service; the driver in the leftmost service rank, without
    // chain and without lines (nothing observed from it in this recording).
    const host = cardBox(r.query('[data-testid="ctopo-host"]'));
    assert.equal(r.queryAll('[data-testid="ctopo-host"]').length, 1);
    assert.ok(host.right < podBox(r, 'ops-console').left);
    const driver = r.query('[data-testid="ctopo-driver"]');
    assert.equal(cardBox(driver).left, left('ops-console'));
    assert.equal(r.queryAll('.ctopo-edge[data-kind="driver"]').length, 0);
    assert.equal(r.queryAll('.ctopo-edge[data-from="driver"], .ctopo-edge[data-service="driver"]').length, 0);
    // The Protocol Server: top right corner, above the graph flow.
    const ps = cardBox(r.query('[data-testid="ctopo-ps"]'));
    assert.equal(ps.right + 12, Number(r.query('.ctopo-svg').getAttribute('data-width')));
    for (const p of r.queryAll('[data-testid="ctopo-pod"] > rect')) assert.ok(ps.bottom < rectBox(p).top, 'above every box');
    assertBoxes(r);
    assertNoPillOverlap(r);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('boxes: replicas make a box taller, a virtual one is shorter, boxes never overlap (three recordings)', async () => {
  for (const s of [recorded(), inventory(), m4()]) {
    const r = await render(s);
    try {
      assertBoxes(r);
      assertNoPillOverlap(r);
      assertNoErrors(r);
    } finally {
      await r.unmount();
    }
  }
  const r = await render(m4());
  try {
    const h = (id) => { const b = podBox(r, id); return b.bottom - b.top; };
    const targets = r.queryAll('.ctopo-target[data-service="store"]').map(cardBox);
    assert.equal(targets.length, 3);
    const step = targets[1].top - targets[0].top;
    assert.ok(step >= targets[0].bottom - targets[0].top, 'stacked, not overlapping');
    // web and store have the same pill rows (one declared kind + ingress): the difference is the 2 extra replicas.
    assert.equal(h('store') - h('web'), 2 * step);
    assert.ok(h('ledger') < h('web'), 'the virtual box is shorter');
    assert.equal(r.textOf(r.query('[data-testid="ctopo-pod"][data-service="ledger"]')), 'ledger · 프록시 (가상)');
    assert.equal(r.textOf(r.query('[data-testid="ctopo-pod"][data-service="web"]')), 'web · 프록시 + Target');
    const dashed = r.query('.ctopo-virtual[data-service="ledger"]');
    assert.ok(dashed.querySelector('rect').getAttribute('stroke-dasharray'));
    assert.ok(r.textOf(dashed).includes('Target 없음'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('a long service id is shortened in its box label, the label stays inside the box', async () => {
  const s = derived(4, [[0, 1]]);
  const r = await render(s);
  try {
    const label = r.textOf(r.query('[data-testid="ctopo-pod"][data-service="order-api"] text'));
    assert.equal(label, 'order-api · 프록시 + Target');
  } finally {
    await r.unmount();
  }
  const long = recorded();
  const id = 'a-very-long-service-identifier-of-a-real-system';
  long.run.topology.services.find((x) => x.serviceId === 'order-api').serviceId = id;
  long.run.config.services.find((x) => x.id === 'order-api').id = id;
  long.run.services.find((x) => x.serviceId === 'order-api').serviceId = id;
  long.layout.topology.expectedEdges = [];
  long.peers = [];
  const r2 = await render(long);
  try {
    const text = r2.textOf(r2.query(`[data-testid="ctopo-pod"][data-service="${id}"] text`));
    assert.ok(text.includes('…') && text.endsWith(' · 프록시 + Target'), text);
    assert.ok(text.length < 36, text);
    assertNoErrors(r2);
  } finally {
    await r2.unmount();
  }
});

test('12 services: at most 1800 px wide, boxes and pills do not overlap, few crossings, no line through a card', async () => {
  const s = derived(12, TWELVE);
  const r = await render(s);
  try {
    const width = Number(r.query('.ctopo-svg').getAttribute('data-width'));
    assert.ok(width <= 1800, `width ${width}`);
    assertBoxes(r);
    assertNoPillOverlap(r);
    const lines = linesOf(r);
    assert.equal(lines.length, TWELVE.length + 1, 'every declared call and the host');
    const n = crossings(lines);
    assert.ok(n <= 6, `${n} crossings`);
    assertLinesClearOfCards(r);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  const wide = derived(12, TWELVE, { observed: TWELVE.map(([a, b], i) => [a, b, 100000 + i]) });
  for (const row of wide.peers) {
    row.errors = 5000;
    row.errorRate = 0.05;
  }
  // Wide pills (errors, big counts): the same.
  const r2 = await render(wide);
  try {
    assertBoxes(r2);
    assertNoPillOverlap(r2);
    assertLinesClearOfCards(r2);
    assertNoErrors(r2);
  } finally {
    await r2.unmount();
  }
});

test('2 to 16+ services: the diagram fits its services, no overlap', async () => {
  const sixteen = [...TWELVE, [11, 12], [10, 13], [12, 14], [13, 15], [0, 12]];
  const small = inventory();
  const r = await render(small);
  try {
    assert.ok(Number(r.query('.ctopo-svg').getAttribute('data-width')) < 1000, 'two services stay small');
    assertBoxes(r);
  } finally {
    await r.unmount();
  }
  const r2 = await render(derived(16, sixteen));
  try {
    assert.equal(r2.queryAll('.ctopo-proxy').length, 16);
    assertBoxes(r2);
    assertNoPillOverlap(r2);
    assertLinesClearOfCards(r2);
    assert.ok(crossings(linesOf(r2)) <= 12);
    assertNoErrors(r2);
  } finally {
    await r2.unmount();
  }
  // Nothing at all: the host and the Protocol Server alone.
  const empty = recorded();
  empty.run.topology.services = [];
  empty.peers = [];
  const r3 = await render(empty);
  try {
    assert.equal(r3.queryAll('.ctopo-proxy').length, 0);
    assert.ok(r3.query('[data-testid="ctopo-host"]'));
    assertNoErrors(r3);
  } finally {
    await r3.unmount();
  }
});

// ---------------------------------------------------------------------------------------------------------
// Stable positions

test('positions come only from the declared structure: no peers, other counts, unknown edges, input order', async () => {
  const base = recorded();
  const ref = await render(base);
  let want;
  let declaredLines;
  try {
    want = positions(ref);
    declaredLines = Object.fromEntries(linesOf(ref).map((l) => [`${l.from}>${l.to}`, l.el.querySelector('path').getAttribute('d')]));
    assertNoErrors(ref);
  } finally {
    await ref.unmount();
  }

  const same = async (s, what, extra = {}) => {
    const r = await render(s, extra);
    try {
      assert.deepEqual(positions(r), want, what);
      assertNoErrors(r);
      return Object.fromEntries(linesOf(r).map((l) => [`${l.from}>${l.to}`, l.el.querySelector('path').getAttribute('d')]));
    } finally {
      await r.unmount();
    }
  };

  // The same inputs give the same coordinates.
  await same(recorded(), 'same inputs');
  // Without any traffic.
  const noPeers = await same({ ...recorded(), peers: [] }, 'without peers');
  assert.deepEqual(noPeers, declaredLines, 'the declared lines do not move either');
  // Other counts and errors: pills get wider, nothing moves.
  const counts = recorded();
  for (const row of counts.peers) {
    row.count = row.count * 1000 + 7;
    row.errors = 50;
    row.errorRate = 0.04;
  }
  assert.deepEqual(await same(counts, 'other counts'), declaredLines);
  // Observed but not declared calls (a new pair, a back call, the driver): routed on top, without re-layout.
  const extra = recorded();
  extra.peers.push(peerRow(extra, 'tracker-gw', 'payment-rpc', 5), peerRow(extra, 'payment-rpc', 'ops-console', 6), peerRow(extra, 'order-api', 'tracker-gw', 7), peerRow(extra, 'driver', 'order-api', 8));
  const r = await render(extra);
  try {
    assert.deepEqual(positions(r), want, 'observed, not declared');
    for (const [from, to] of [['tracker-gw', 'payment-rpc'], ['payment-rpc', 'ops-console'], ['order-api', 'tracker-gw']]) {
      const e = r.query(`.ctopo-edge[data-kind="sim"][data-from="${from}"][data-to="${to}"]`);
      assert.ok(e, `${from} -> ${to}`);
      assert.equal(e.getAttribute('data-routed'), 'true');
      assert.equal(e.getAttribute('data-observed'), 'true');
      assert.ok(!e.querySelector('path').getAttribute('stroke-dasharray'), 'observed = solid');
      assert.ok(e.querySelector('.ctopo-count'));
    }
    assert.equal(r.query('.ctopo-edge[data-kind="sim"][data-from="ops-console"][data-to="order-api"]').getAttribute('data-routed'), 'false');
    assertLinesClearOfCards(r);
    const drv = r.query('.ctopo-edge[data-kind="driver"][data-to="order-api"]');
    assert.ok(drv, 'driver line once observed');
    assert.equal(drv.getAttribute('data-routed'), 'true');
    assertBoxes(r);
    assertNoPillOverlap(r);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  // A live status override is not structure either.
  await same(recorded(), 'status override', { statusOverrides: { 'order-api': 'starting' } });
  // Input order does not matter: services, config, documents, expected edges and rows reversed.
  const shuffled = recorded();
  shuffled.run.topology.services.reverse();
  shuffled.run.config.services.reverse();
  shuffled.run.services.reverse();
  shuffled.layout.topology.expectedEdges.reverse();
  shuffled.peers.reverse();
  await same(shuffled, 'input order');
});

test('tints stay with the service whatever the input order is', async () => {
  const tintOf = (r) => Object.fromEntries(r.queryAll('[data-testid="ctopo-pod"]').map((p) => [p.getAttribute('data-service'), /ctopo-pod-(\d+)/.exec(p.getAttribute('class'))[1]]));
  const a = await render(recorded());
  const want = tintOf(a);
  await a.unmount();
  assert.equal(new Set(Object.values(want)).size, 4, 'one tint per service');
  const s = recorded();
  s.run.topology.services.reverse();
  const b = await render(s);
  assert.deepEqual(tintOf(b), want);
  await b.unmount();
});

// ---------------------------------------------------------------------------------------------------------
// Cycles

/** The arrowhead (marker at the end of the path) points at the callee's card, from outside it. */
function assertArrow(r, line) {
  assert.ok(line.el.querySelector('path').getAttribute('marker-end').startsWith('url(#'));
  const a = cardBox(proxy(r, line.from));
  const b = cardBox(proxy(r, line.to));
  const end = line.points.at(-1);
  const prev = line.points.at(-2);
  assert.ok(end.y >= b.top && end.y <= b.bottom, `${line.from}>${line.to}: ends at the card's height`);
  if (a.left < b.left) {
    // Forward: out on the right, in on the left, travelling right.
    assert.equal(line.points[0].x, a.right, `${line.from}>${line.to} leaves on the right`);
    assert.equal(end.x, b.left - 1, `${line.from}>${line.to} enters on the left`);
    assert.ok(prev.x < end.x);
  } else {
    // Back edge: out on the left, in on the right, travelling left: the arrowhead still points at the callee.
    assert.equal(line.points[0].x, a.left, `${line.from}>${line.to} leaves on the left`);
    assert.equal(end.x, b.right + 1, `${line.from}>${line.to} enters on the right`);
    assert.ok(prev.x > end.x);
  }
}

test('cycles: the layout holds, arrowheads point the right way, back edges cross no card', async () => {
  const cases = [
    // A loop plus a mutual call, entered from the host.
    derived(4, [[0, 1], [1, 2], [2, 0], [1, 0], [2, 3]]),
    // A cycle nothing leads into: no exposed port, no entry but the cycle itself.
    derived(4, [[0, 1], [1, 2], [2, 0]], { expose: [] }),
    // Two cycles sharing a service.
    derived(6, [[0, 1], [1, 0], [1, 2], [2, 3], [3, 1], [3, 4], [4, 5], [5, 3]]),
  ];
  for (const s of cases) {
    const r = await render(s);
    try {
      const lines = linesOf(r).filter((l) => l.from !== 'host');
      assert.ok(lines.length >= 3);
      for (const l of lines) assertArrow(r, l);
      assert.ok(lines.some((l) => cardBox(proxy(r, l.from)).left > cardBox(proxy(r, l.to)).left), 'a back edge exists');
      for (const l of lines) {
        assert.ok(l.points.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)));
        assert.equal(l.el.getAttribute('data-routed'), 'false', 'declared: on the fixed layout');
      }
      assertBoxes(r);
      assertNoPillOverlap(r);
      assertLinesClearOfCards(r);
      assertNoErrors(r);
    } finally {
      await r.unmount();
    }
  }
});

// ---------------------------------------------------------------------------------------------------------
// Simplified cards: what left them stays in the dialogs

test('simplified cards: proxy with status dot, name and ports; Target with name, image, state, restarts', async () => {
  const s = recorded();
  const r = await render(s);
  try {
    const card = proxy(r, 'payment-rpc');
    assert.ok(card.querySelector('.ctopo-dot'));
    const doc = s.run.services.find((x) => x.serviceId === 'payment-rpc');
    const ins = doc.proxy.listeners.filter((l) => l.direction !== 'egress').map((l) => l.port);
    const outs = doc.proxy.listeners.filter((l) => l.direction === 'egress').map((l) => l.port).sort((a, b) => a - b);
    assert.ok(outs.length > 1, 'recorded: several egress ports');
    assert.equal(faceOf(r, card), `payment-rpc proxy in :${ins[0]} · out :${outs[0]} +${outs.length - 1}`);
    const target = r.query('.ctopo-target[data-service="payment-rpc"]');
    const lines = [...target.querySelectorAll('text')].map((t) => r.textOf(t));
    assert.equal(lines.length, 4, lines.join(' / '));
    assert.equal(lines[0], 'payment-rpc');
    assert.ok(lines[1].startsWith('demo/'), 'image');
    assert.equal(lines[2], doc.status);
    assert.equal(lines[3], `재시작 ${doc.restarts}`);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('IPs and subnets left the cards and are all still in the dialogs', async () => {
  const s = recorded();
  const nets = s.run.topology.networks;
  const r = await render(s);
  try {
    // Nothing the cards show is an IP or a subnet.
    const shown = ['.ctopo-proxy', '.ctopo-target', '.ctopo-svcnet', '.ctopo-driver'].flatMap((sel) => r.queryAll(sel)).map((el) => faceOf(r, el)).join(' ');
    assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(shown), shown);

    for (const t of s.run.topology.services) {
      await click(r, proxy(r, t.serviceId));
      const ips = tableText(r, 'ctopo-proxy-ips');
      for (const ip of [t.networks.ctl.ip, t.networks.sim.ip, t.networks.svc.proxyIp]) assert.ok(ips.includes(ip), `proxy dialog of ${t.serviceId}: ${ip}`);
      await closeDialog(r);

      await click(r, r.query(`.ctopo-target[data-service="${t.serviceId}"]`));
      assert.equal(field(r, 'ip'), t.networks.svc.targetIp);
      const net = nets.find((n) => n.kind === 'svc' && n.serviceId === t.serviceId);
      assert.equal(field(r, 'subnet'), net.subnet);
      await closeDialog(r);

      await click(r, r.query(`.ctopo-svcnet[data-service="${t.serviceId}"]`));
      assert.equal(field(r, 'subnet'), net.subnet);
      assert.equal(field(r, 'network'), net.name);
      const members = tableText(r, 'ctopo-net-members');
      assert.ok(members.includes(t.networks.svc.proxyIp) && members.includes(t.networks.svc.targetIp));
      await closeDialog(r);
    }
    await click(r, r.query('[data-testid="ctopo-driver"]'));
    const ips = tableText(r, 'ctopo-driver-ips');
    assert.ok(ips.includes(s.run.topology.driver.ctl.ip) && ips.includes(s.run.topology.driver.sim.ip));
    await closeDialog(r);
    await r.flush(5);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

// ---------------------------------------------------------------------------------------------------------
// Focus highlighting

const edgeOf = (r, from, to) => r.query(`.ctopo-edge[data-kind="sim"][data-from="${from}"][data-to="${to}"]`);
const has = (el, cls) => el.classList.contains(cls);
function assertOrderApiFocus(r) {
  for (const [from, to] of [['ops-console', 'order-api'], ['order-api', 'payment-rpc']]) {
    assert.ok(has(edgeOf(r, from, to), 'ctopo-focus-hl'), `${from}>${to} highlighted`);
    assert.ok(!has(edgeOf(r, from, to), 'ctopo-focus-dim'));
  }
  for (const [from, to] of [['ops-console', 'tracker-gw'], ['ops-console', 'payment-rpc']]) {
    assert.ok(has(edgeOf(r, from, to), 'ctopo-focus-dim'), `${from}>${to} dimmed`);
  }
  assert.ok(has(r.query('.ctopo-edge[data-kind="host"]'), 'ctopo-focus-dim'));
  // Its own chain is highlighted, a chain of another service is dimmed.
  assert.ok(has(r.query('.ctopo-edge[data-kind="egress"][data-service="order-api"]'), 'ctopo-focus-hl'));
  assert.ok(has(r.query('.ctopo-edge[data-kind="ingress"][data-service="tracker-gw"]'), 'ctopo-focus-dim'));
  // The connected boxes stay, the rest is dimmed.
  const pod = (id) => r.query(`[data-testid="ctopo-pod"][data-service="${id}"]`);
  for (const id of ['order-api', 'ops-console', 'payment-rpc']) {
    assert.ok(has(pod(id), 'ctopo-focus-on'), `box ${id}`);
    assert.ok(!has(proxy(r, id), 'ctopo-focus-dim'), `card ${id}`);
  }
  assert.ok(has(pod('tracker-gw'), 'ctopo-focus-dim'));
  assert.ok(has(proxy(r, 'tracker-gw'), 'ctopo-focus-dim'));
  assert.ok(has(r.query('.ctopo-target[data-service="tracker-gw"]'), 'ctopo-focus-dim'));
  assert.ok(has(r.query('.ctopo-svcnet[data-service="tracker-gw"]'), 'ctopo-focus-dim'));
  assert.ok(has(r.query('[data-testid="ctopo-host"]'), 'ctopo-focus-dim'));
  assert.ok(has(r.query('[data-testid="ctopo-ps"]'), 'ctopo-focus-dim'));
  // The pill layer follows its edges.
  const pills = r.queryAll('use.ctopo-pill-top');
  assert.ok(pills.some((u) => has(u, 'ctopo-focus-dim')) && pills.some((u) => !has(u, 'ctopo-focus-dim')));
  for (const u of pills) {
    const touches = u.getAttribute('data-from') === 'order-api' || u.getAttribute('data-to') === 'order-api';
    assert.equal(has(u, 'ctopo-focus-dim'), !touches, `${u.getAttribute('data-from')}>${u.getAttribute('data-to')}`);
  }
}
const noFocus = (r) => r.queryAll('.ctopo-focus-hl, .ctopo-focus-dim, .ctopo-focus-on').length === 0;

test('focus: hovering a card or the box of a service highlights its links and the connected boxes, dims the rest', async () => {
  const r = await render(recorded());
  try {
    assert.ok(noFocus(r), 'nothing highlighted at first');
    const pod = r.query('[data-testid="ctopo-pod"][data-service="order-api"]');
    for (const el of [proxy(r, 'order-api'), r.query('.ctopo-target[data-service="order-api"]'), r.query('.ctopo-svcnet[data-service="order-api"]'), pod.querySelector('rect')]) {
      await hover(r, el);
      assertOrderApiFocus(r);
    }
    // A line of the service keeps its highlight (no flicker when the pointer crosses it), another line ends it.
    await hover(r, edgeOf(r, 'order-api', 'payment-rpc').querySelector('path'));
    assertOrderApiFocus(r);
    await hover(r, edgeOf(r, 'ops-console', 'tracker-gw').querySelector('path'));
    assert.ok(noFocus(r));
    // A chain segment is part of the box.
    await hover(r, r.query('.ctopo-edge[data-kind="ingress"][data-service="order-api"] path'));
    assertOrderApiFocus(r);
    // Leaving the diagram ends it.
    await r.act(async () => {
      r.query('.ctopo-svg').dispatchEvent(new r.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: r.document.body }));
    });
    assert.ok(noFocus(r));
    // The host and the driver work the same way.
    await hover(r, r.query('[data-testid="ctopo-host"]'));
    assert.ok(has(r.query('.ctopo-edge[data-kind="host"]'), 'ctopo-focus-hl'));
    assert.ok(has(r.query('[data-testid="ctopo-pod"][data-service="ops-console"]'), 'ctopo-focus-on'));
    assert.ok(has(edgeOf(r, 'order-api', 'payment-rpc'), 'ctopo-focus-dim'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('focus: keyboard focus highlights like the hover; a mouse press or a dialog giving the focus back does not', async () => {
  const r = await render(recorded());
  try {
    const card = proxy(r, 'order-api');
    await r.act(async () => card.focus());
    assertOrderApiFocus(r);
    await r.act(async () => card.blur());
    assert.ok(noFocus(r));

    // Tabbing from a card onto a line of the service: the line is not a box, the highlight ends with no stale state.
    await r.act(async () => r.query('.ctopo-target[data-service="order-api"]').focus());
    assertOrderApiFocus(r);
    await r.act(async () => edgeOf(r, 'ops-console', 'tracker-gw').focus());
    assert.ok(noFocus(r));
    await r.act(async () => edgeOf(r, 'ops-console', 'tracker-gw').blur());

    // A mouse press moves the focus onto the card: no highlight from the focus (the hover state owns the mouse).
    await r.act(async () => {
      card.dispatchEvent(new r.window.MouseEvent('mousedown', { bubbles: true }));
      card.focus();
      card.dispatchEvent(new r.window.MouseEvent('mouseup', { bubbles: true }));
    });
    assert.ok(noFocus(r));
    await click(r, card);
    assert.ok(dialog(r));
    await closeDialog(r);
    assert.equal(r.document.activeElement, card, 'focus back on the card');
    assert.ok(noFocus(r), 'no highlight stuck after the dialog');
    await r.flush(5);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('focus: the legend highlight keeps working and wins; cards and lines stay clickable, empty box space does nothing', async () => {
  const r = await render(recorded());
  try {
    await hover(r, proxy(r, 'order-api'));
    const item = r.query('.proto-legend-item[data-proto="jsonrpc"]');
    await r.act(async () => item.focus());
    assert.equal(r.queryAll('.ctopo-focus-hl, .ctopo-focus-dim').length, 0, 'no focus classes while the legend highlights');
    for (const e of r.queryAll('.ctopo-edge')) assert.equal(has(e, 'proto-hl'), e.getAttribute('data-proto') === 'jsonrpc');
    await r.act(async () => item.blur());
    assertOrderApiFocus(r);

    // Empty space of a box: no dialog. A card and a line drawn over it open theirs.
    const pod = r.query('[data-testid="ctopo-pod"][data-service="order-api"]');
    assert.equal(pod.getAttribute('role'), null);
    await click(r, pod.querySelector('rect'));
    assert.equal(dialog(r), null);
    await click(r, proxy(r, 'order-api'));
    assert.equal(dialog(r).getAttribute('data-kind'), 'proxy');
    await closeDialog(r);
    await click(r, edgeOf(r, 'order-api', 'payment-rpc'));
    assert.equal(dialog(r).getAttribute('data-kind'), 'edge');
    await closeDialog(r);
    await r.flush(5);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  // CSS: the box takes the pointer for the hover and is painted before the cards and lines, which keep their clicks.
  const css = await readFile(new URL('../../client/src/components/container-topology.css', import.meta.url), 'utf8');
  assert.ok(!/\.ctopo-pod\s*\{[^}]*pointer-events:\s*none/.test(css), 'boxes are not pointer-events: none any more');
  assert.match(css, /\.ctopo-pod > rect \{ pointer-events: all; \}/);
  const r2 = await render(recorded());
  try {
    const all = r2.queryAll('.ctopo-svg *');
    const lastPod = Math.max(...r2.queryAll('[data-testid="ctopo-pod"]').map((p) => all.indexOf(p)));
    assert.ok([...r2.queryAll('.ctopo-card'), ...r2.queryAll('.ctopo-edge')].every((el) => all.indexOf(el) > lastPod));
  } finally {
    await r2.unmount();
  }
});

// ---------------------------------------------------------------------------------------------------------
// Network caption, legend

test('network caption: ctl / sim subnets and the svc list each open their dialog; the focus returns to the button', async () => {
  const s = recorded();
  const nets = s.run.topology.networks;
  const ctl = nets.find((n) => n.kind === 'ctl');
  const sim = nets.find((n) => n.kind === 'sim');
  const r = await render(s);
  try {
    const btn = (k) => r.query(`[data-testid="ctopo-net-${k}"]`);
    assert.ok(r.query('[data-testid="ctopo-net-caption"]'));
    assert.equal(r.textOf(btn('ctl')), `ctl ${ctl.subnet}`);
    assert.equal(r.textOf(btn('sim')), `sim ${sim.subnet}`);
    assert.equal(r.textOf(btn('svc')), 'svc 네트워크 4개');
    assert.equal(r.query('.ctopo-lane'), null, 'no lanes left');

    await r.click(btn('ctl'));
    assert.equal(dialog(r).getAttribute('data-kind'), 'network');
    assert.equal(field(r, 'kind'), 'ctl');
    assert.equal(field(r, 'network'), ctl.name);
    assert.equal(field(r, 'subnet'), ctl.subnet);
    await closeDialog(r);
    assert.equal(r.document.activeElement, btn('ctl'));

    await r.click(btn('sim'));
    assert.equal(field(r, 'kind'), 'sim');
    assert.equal(field(r, 'subnet'), sim.subnet);
    await closeDialog(r);

    await r.click(btn('svc'));
    const title = r.textOf(r.document.getElementById(dialog(r).getAttribute('aria-labelledby')));
    assert.equal(title, 'svc 네트워크 (서비스별 격리망)');
    for (const n of nets.filter((x) => x.kind === 'svc')) {
      const sec = dialog(r).querySelector(`[data-section="net-${n.serviceId}"]`);
      assert.ok(sec, n.serviceId);
      assert.ok(r.textOf(sec).includes(n.subnet));
    }
    await closeDialog(r);
    assert.equal(dialog(r), null);

    // The legend still explains the two networks in words.
    assert.ok(r.textOf(r.query('.ctopo-legend .lg-chip-sim')).includes('프록시 사이의 연결선'));
    assert.ok(r.textOf(r.query('.ctopo-legend .lg-chip-svc')).includes('Target을 격리'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  const en = await render(recorded(), {}, { lang: 'en' });
  try {
    assert.equal(en.textOf(en.query('[data-testid="ctopo-net-svc"]')), '4 svc networks');
    assert.ok(en.textOf(en.query('.ctopo-legend .lg-chip-sim')).includes('the lines between proxies'));
    assert.ok(en.text().includes('Each Target container is attached only to its own svc network'));
    assert.equal(en.textOf(en.query('[data-testid="ctopo-pod"][data-service="order-api"]')), 'order-api · proxy + Target');
    assertNoErrors(en);
  } finally {
    await en.unmount();
  }
  // A run without network documents has no caption entries for them, and still renders.
  const none = recorded();
  none.run.topology.networks = [];
  const r3 = await render(none);
  try {
    assert.equal(r3.query('[data-testid="ctopo-net-ctl"]'), null);
    assert.equal(r3.query('[data-testid="ctopo-net-sim"]'), null);
    assertNoErrors(r3);
  } finally {
    await r3.unmount();
  }
});

test('control connections: off by default, one dashed line per proxy and the driver to the Protocol Server', async () => {
  const s = derived(6, [[0, 1], [1, 2], [2, 3], [3, 4], [4, 5]]);
  const r = await render(s);
  try {
    assert.equal(r.queryAll('.ctopo-ctl').length, 0);
    await r.click(r.query('[data-testid="ctopo-ctl-toggle"]'));
    const lines = r.queryAll('.ctopo-ctl');
    assert.equal(lines.length, 7);
    const ps = cardBox(r.query('[data-testid="ctopo-ps"]'));
    for (const l of lines) {
      assert.ok(l.getAttribute('stroke-dasharray'));
      const nums = [...l.getAttribute('d').matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
      assert.equal(nums.at(-1), ps.bottom, 'ends on the Protocol Server');
    }
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

// ---------------------------------------------------------------------------------------------------------
// Fit

test('420 px with 12 services: the diagram scrolls inside its own box, the page does not', async () => {
  const s = derived(12, TWELVE);
  const BASE = `/api/sim/runs/${RUN_ID}`;
  const owner = loadFixture('me').body.user;
  const fetch = fixtureFetch({
    [`GET ${BASE}`]: () => ({ status: 200, body: clone(s.run) }),
    [`GET ${BASE}/layout`]: () => ({ status: 200, body: clone(s.layout) }),
    [`GET ${BASE}/metrics?*`]: (req) => ({ status: 200, body: req.query.get('groupBy') === 'serviceId,operationKey,decision,statusClass,direction' ? recOf(fx, 'statusClass') : { series: s.peers } }),
    [`GET ${BASE}/coverage`]: () => ({ status: 200, body: recOf(fx, '/coverage') }),
    [`GET ${BASE}/events?*`]: loadFixture('events-open'),
  });
  const r = await renderPage('pages/RunDashboardPage.jsx', { props: { runId: RUN_ID, me: owner }, fetch, width: 420, storage: { 'airsim.dashboard.topologyView': 'containers' } });
  try {
    await r.waitFor(() => r.query('[data-testid="container-topology"] .ctopo-proxy'));
    const fig = r.query('[data-testid="container-topology"]');
    assert.equal(fig.style.maxWidth, '100%');
    assert.ok(['0', '0px'].includes(fig.style.minWidth));
    const scroll = r.query('[data-testid="ctopo-scroll"]');
    assert.equal(scroll.style.overflowX, 'auto');
    assert.equal(scroll.style.maxWidth, '100%');
    const svg = scroll.querySelector('svg');
    assert.ok(parseFloat(svg.style.minWidth) > 420);
    const wide = r.queryAll('[data-testid="container-topology"] *').filter((el) => {
      if (el.closest('[data-testid="ctopo-scroll"]')) return false;
      return parseFloat(el.style?.width || el.getAttribute('width') || '0') > 420;
    });
    assert.deepEqual(wide, []);
    assert.ok(r.document.documentElement.scrollWidth <= 420);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  // CSS: the caption and the legend wrap instead of pushing the page wider.
  const css = await readFile(new URL('../../client/src/components/container-topology.css', import.meta.url), 'utf8');
  for (const sel of ['.ctopo-legend', '.ctopo-nets']) {
    const rule = new RegExp(`\\${sel} \\{[^}]*\\}`).exec(css)?.[0] || '';
    assert.match(rule, /flex-wrap: wrap/, sel);
    assert.match(rule, /min-width: 0/, sel);
  }
  assert.match(/\.ctopo-scroll \{[^}]*\}/.exec(css)[0], /overflow-x: auto/);
});

// Protocol names: the width of a label as the layout estimates it (the test DOM measures no text).
const nameLines = (el) => [...el.querySelectorAll('tspan')];
const nameBox = (el) => {
  const lines = nameLines(el);
  const w = Math.max(...lines.map((l) => [...l.textContent].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e7f || ch === '→' ? 11 : 5.6), 0)));
  const x = Number(lines[0].getAttribute('x'));
  const top = Number(lines[0].getAttribute('y')) - 10;
  return { left: x - w / 2, right: x + w / 2, top, bottom: top + lines.length * 13 };
};
const names = (r) => r.queryAll('[data-testid="ctopo-proto-name"]');
const nameText = (el) => nameLines(el).map((l) => l.textContent).join(' | ');
const nameOf = (r, from, to) => names(r).find((n) => n.getAttribute('data-from') === from && n.getAttribute('data-to') === to) || null;
const pillsSnap = (r) => r.queryAll('.ctopo-count').map((p) => p.getAttribute('transform'));
const boxesHit = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

test('protocol names: off by default; the checkbox under the control one shows name and version above each pill, nothing moves', async () => {
  const s = recorded();
  const r = await render(s);
  try {
    assert.equal(names(r).length, 0);
    const toggles = r.query('.ctopo-toggles');
    assert.deepEqual([...toggles.querySelectorAll('input')].map((i) => i.getAttribute('data-testid')), ['ctopo-ctl-toggle', 'ctopo-proto-toggle']);
    assert.ok(r.textOf(toggles).includes('프로토콜 표시'));
    const before = JSON.stringify(positions(r));
    const pills = pillsSnap(r);

    await r.click(r.query('[data-testid="ctopo-proto-toggle"]'));
    // The name of a link is what its callee serves, from the layout of the recorded run.
    const edges = r.queryAll('.ctopo-edge[data-kind="sim"]');
    assert.ok(edges.length >= 3);
    assert.equal(names(r).length, edges.length);
    assert.equal(nameText(nameOf(r, 'ops-console', 'order-api')), 'Order API | 1.0.0 → 1.1.0');
    assert.equal(nameText(nameOf(r, 'order-api', 'payment-rpc')), 'Payment RPC | 1.0.0 → 1.1.0');
    assert.equal(nameText(nameOf(r, 'ops-console', 'tracker-gw')), 'Delivery Tracker | 1.0.0 → 1.1.0');
    // Not for the host link, which carries no protocol of the run.
    assert.equal(nameOf(r, 'host', 'ops-console'), null);
    // Above its pill, in the colour of its link.
    for (const e of edges) {
      const name = nameOf(r, e.getAttribute('data-from'), e.getAttribute('data-to'));
      const pill = e.querySelector('.ctopo-count');
      const pillY = Number(/,\s*([-\d.]+)\)/.exec(pill.getAttribute('transform'))[1]);
      assert.ok(nameBox(name).bottom <= pillY - PILL_H / 2, `${nameText(name)} above its pill`);
      assert.ok(name.getAttribute('class').includes(`proto-${e.getAttribute('data-proto')}`));
    }
    assert.equal(JSON.stringify(positions(r)), before, 'cards do not move');
    assert.deepEqual(pillsSnap(r), pills, 'pills do not move');

    await r.click(r.query('[data-testid="ctopo-proto-toggle"]'));
    assert.equal(names(r).length, 0);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('protocol names: one version when server and target agree; the name alone without versions; an expected link has one too', async () => {
  const s = recorded();
  const cards = s.layout.groups.flatMap((g) => g.cards);
  cards.find((c) => c.serviceId === 'order-api').header.versions = [{ protocol: 'Order API', supported: '1.1.0', target: '1.1.0' }];
  cards.find((c) => c.serviceId === 'tracker-gw').header.versions = [];
  s.peers = s.peers.filter((row) => !(row.group.peer?.from === 'ops-console' && row.group.peer?.to === 'tracker-gw'));
  const r = await render(s);
  try {
    await r.click(r.query('[data-testid="ctopo-proto-toggle"]'));
    assert.equal(nameText(nameOf(r, 'ops-console', 'order-api')), 'Order API | 1.1.0');
    const expected = r.queryAll('.ctopo-edge[data-kind="sim"]').find((e) => e.getAttribute('data-to') === 'tracker-gw');
    assert.equal(expected.getAttribute('data-observed'), 'false');
    assert.equal(nameText(nameOf(r, 'ops-console', 'tracker-gw')), 'Delivery Tracker');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('protocol names: clicking one opens the dialog of its link; focusing a service dims the names of the other links', async () => {
  const r = await render(recorded());
  try {
    await r.click(r.query('[data-testid="ctopo-proto-toggle"]'));
    const from = 'order-api';
    await r.act(async () => r.query(`.ctopo-proxy[data-service="${from}"]`).dispatchEvent(new r.window.MouseEvent('mouseover', { bubbles: true })));
    assert.ok(nameOf(r, 'ops-console', 'tracker-gw').getAttribute('class').includes('ctopo-focus-dim'));
    assert.ok(!nameOf(r, 'order-api', 'payment-rpc').getAttribute('class').includes('ctopo-focus-dim'));
    await r.act(async () => nameOf(r, 'order-api', 'payment-rpc').dispatchEvent(new r.window.MouseEvent('click', { bubbles: true })));
    assert.ok(r.query('[data-testid="ctopo-dialog"]'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('protocol names: 12 services -> labels stay clear of each other, of the cards and of the pills', async () => {
  const s = derived(12, TWELVE);
  const r = await render(s);
  try {
    await r.click(r.query('[data-testid="ctopo-proto-toggle"]'));
    const boxes = names(r).map(nameBox);
    assert.equal(boxes.length, TWELVE.length);
    const width = Number(r.query('.ctopo-svg').getAttribute('data-width'));
    const cards = r.queryAll('.ctopo-proxy, .ctopo-target').map(cardBox);
    boxes.forEach((b, i) => {
      assert.ok(b.left >= 0 && b.right <= width, 'inside the diagram');
      for (let j = i + 1; j < boxes.length; j++) assert.ok(!boxesHit(b, boxes[j]), `labels ${i} and ${j} overlap`);
      for (const c of cards) assert.ok(!boxesHit(b, c), `label ${i} over a card`);
    });
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

/** The end of a line: its last piece is level, and longer than the arrowhead, so some of the line shows before it. */
function assertLevelArrival(r, what) {
  const lines = r.queryAll('.ctopo-edge').filter((e) => ['sim', 'driver', 'host', 'ingress'].includes(e.getAttribute('data-kind')));
  assert.ok(lines.length > 0);
  for (const e of lines) {
    const name = `${what}: ${e.getAttribute('data-kind')} ${e.getAttribute('data-from')}>${e.getAttribute('data-to')}`;
    const m = /([-\d.]+),([-\d.]+) L([-\d.]+),([-\d.]+)$/.exec(e.querySelector('path').getAttribute('d'));
    assert.ok(m, `${name}: ends with a straight piece`);
    const [x1, y1, x2, y2] = m.slice(1).map(Number);
    assert.equal(y1, y2, `${name}: level`);
    assert.ok(Math.abs(x2 - x1) >= 10 + 4, `${name}: ${Math.abs(x2 - x1)}px, arrowhead 10px`);
  }
}

test('arrows: every line arrives level with some of it showing before the arrowhead (recorded, 12 services, replicas, cycle)', async () => {
  const cases = [
    ['recorded', recorded()],
    ['12 services', derived(12, TWELVE)],
    ['replicas', m4()],
    ['undeclared back link', derived(4, [[0, 1], [1, 2], [2, 3]], { observed: [[0, 1, 5], [1, 2, 5], [2, 3, 5], [3, 0, 2], [0, 3, 2]] })],
  ];
  for (const [what, s] of cases) {
    const r = await render(s);
    try {
      assertLevelArrival(r, what);
      assertNoErrors(r);
    } finally {
      await r.unmount();
    }
  }
});


const zoomBtn = (r, which) => r.query(`[data-testid="topo-zoom-${which}"]`);
const zoomValue = (r) => r.textOf(r.query('[data-testid="topo-zoom-value"]'));

test('zoom: starts at 100%; in, out and 1:1 scale the diagram, its coordinates and clicks stay', async () => {
  const s = recorded();
  const r = await render(s);
  try {
    const svg = r.query('.ctopo-svg');
    const w = Number(svg.getAttribute('data-width'));
    const h = Number(svg.getAttribute('height'));
    assert.equal(zoomValue(r), '100%');
    assert.equal(zoomBtn(r, 'actual').getAttribute('aria-pressed'), 'true');
    assert.equal(svg.getAttribute('viewBox'), `0 0 ${w} ${h}`);
    const before = JSON.stringify(positions(r).constructor === Object ? Object.entries(positions(r)).filter(([k]) => k !== 'size') : []);

    await r.click(zoomBtn(r, 'in'));
    assert.equal(zoomValue(r), '110%');
    assert.equal(Number(svg.getAttribute('width')), w * 1.1);
    assert.equal(Number(svg.getAttribute('height')), h * 1.1);
    assert.equal(parseFloat(svg.style.minWidth), w * 1.1);
    assert.equal(svg.getAttribute('viewBox'), `0 0 ${w} ${h}`, 'the drawing is the same, only its scale changes');
    assert.equal(zoomBtn(r, 'actual').getAttribute('aria-pressed'), 'false');
    assert.equal(JSON.stringify(Object.entries(positions(r)).filter(([k]) => k !== 'size')), before, 'cards keep their coordinates');

    await r.click(zoomBtn(r, 'actual'));
    assert.equal(zoomValue(r), '100%');
    assert.equal(Number(svg.getAttribute('width')), w);

    await r.click(zoomBtn(r, 'out'));
    assert.equal(zoomValue(r), '90%');
    assert.equal(Number(svg.getAttribute('width')), w * 0.9);

    // Still works: an element opens its dialog, at any zoom.
    await r.act(async () => r.query('.ctopo-proxy').dispatchEvent(new r.window.MouseEvent('click', { bubbles: true })));
    assert.ok(r.query('[data-testid="ctopo-dialog"]'));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('zoom: the buttons stop at both ends and every step is on the way', async () => {
  const r = await render(recorded());
  try {
    const seen = [];
    while (!zoomBtn(r, 'in').disabled) {
      await r.click(zoomBtn(r, 'in'));
      seen.push(zoomValue(r));
    }
    assert.deepEqual(seen, ['110%', '125%', '150%', '175%', '200%', '250%', '300%']);
    assert.equal(zoomBtn(r, 'out').disabled, false);
    await r.click(zoomBtn(r, 'actual'));
    const down = [];
    while (!zoomBtn(r, 'out').disabled) {
      await r.click(zoomBtn(r, 'out'));
      down.push(zoomValue(r));
    }
    assert.deepEqual(down, ['90%', '75%', '67%', '50%', '33%', '25%']);
    assert.equal(zoomBtn(r, 'in').disabled, false);
  } finally {
    await r.unmount();
  }
});
