// Links by protocol in both topology views (components/Topology.jsx, ContainerTopology.jsx, protocolStyle.js).
// Responses are the real ones of the 4-platform delivery demo, recorded by
//   record-container-topology.mjs r-20261030-739a --out fixtures/topology-delivery.json
// (ops-console -> order-api (REST) -> payment-rpc (JSON-RPC), ops-console -> payment-rpc, ops-console <-> tracker-gw
// (WebSocket), host -> ops-console (HTTP)). Variants are derived from the recorded rows and documents.
//
// Chain counts: the Target -> proxy lines count the calls as the callee proxy saw them (ingress rows), like the merged
// line they replace. The recorded `egress` rows are not the same total: WebSocket traffic has none, and a JSON-RPC
// call of ops-console counts 2 at the callee and 1 at the caller.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderComponent, renderPage } from './harness.js';
import {
  KIND_IDS,
  PROTOCOL_KINDS,
  errorRateText,
  kindLabel,
  kindOfService,
  kindOfType,
  pillText,
  protocolLegend,
  protocolText,
  protocolsOfService,
} from '../../client/src/components/protocolStyle.js';

const fx = loadFixture('topology-delivery');
const RUN_ID = fx._recorded.runId;
const CONTAINER = 'components/ContainerTopology.jsx';
const SERVICE = 'components/Topology.jsx';
const PILL_H = 17;
const CARD_W = 184;
const CALLEE_KIND = { 'order-api': 'rest', 'payment-rpc': 'jsonrpc', 'tracker-gw': 'websocket', 'ops-console': 'http' };
const TAG = { rest: 'REST', jsonrpc: 'RPC', websocket: 'WS', http: 'HTTP' };

const rec = (suffix) => {
  const key = Object.keys(fx.responses).find((k) => k.endsWith(suffix));
  assert.ok(key, `recorded response *${suffix}`);
  return clone(fx.responses[key].body);
};
const recorded = () => ({ run: rec(RUN_ID), layout: rec('/layout'), peers: rec('direction').series });

const ingress = (series) => series.filter((row) => row.group.direction === 'ingress');
const sumCalls = (series, from, to) => ingress(series).filter((row) => row.group.peer.from === from && row.group.peer.to === to).reduce((a, row) => a + row.count, 0);
/** The recorded links as { from, to, count }. */
function links(series) {
  const map = new Map();
  for (const { group } of ingress(series)) map.set(`${group.peer.from}>${group.peer.to}`, { from: group.peer.from, to: group.peer.to });
  return [...map.values()].map((l) => ({ ...l, count: sumCalls(series, l.from, l.to) }));
}

const containerView = (s, extra = {}, opts = {}) =>
  renderComponent(CONTAINER, 'ContainerTopology', { runId: RUN_ID, run: s.run, layout: s.layout, peers: s.peers, ...extra }, { fetch: fixtureFetch({}), ...opts });
const serviceView = (s, extra = {}, opts = {}) => renderComponent(SERVICE, 'Topology', { runId: RUN_ID, run: s.run, layout: s.layout, peers: s.peers, ...extra }, opts);

const edges = (r, kind) => r.queryAll(`.ctopo-edge[data-kind="${kind}"]`);
const find = (list, attrs) => list.find((e) => Object.entries(attrs).every(([k, v]) => e.getAttribute(`data-${k}`) === v)) || null;
const click = (r, el) => r.act(async () => {
  el.dispatchEvent(new r.window.MouseEvent('click', { bubbles: true }));
});
const dialog = (r) => r.query('[data-testid="ctopo-dialog"]');
const field = (r, name) => r.textOf(dialog(r).querySelector(`[data-field="${name}"] dd`));
const press = (r, el, key) => r.act(async () => {
  el.dispatchEvent(new r.window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
});

/** Box of a rendered pill, from its transform and width attributes. */
function pillBox(pill) {
  const [, x, y] = /translate\(([-\d.]+),([-\d.]+)\)/.exec(pill.getAttribute('transform'));
  const w = Number(pill.getAttribute('data-pill-w'));
  return { left: Number(x) - w / 2, right: Number(x) + w / 2, top: Number(y) - PILL_H / 2, bottom: Number(y) + PILL_H / 2, x: Number(x), y: Number(y), w };
}
const overlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
function assertNoPillOverlap(boxes, what) {
  boxes.forEach((a, i) => boxes.slice(i + 1).forEach((b) => assert.ok(!overlap(a, b), `${what}: pills overlap ${JSON.stringify([a, b])}`)));
}
/** The polyline through the points of an M / L / Q path (a rounded corner stays within CORNER px of its vertex). */
function pointsOf(d) {
  const points = [];
  for (const m of d.matchAll(/[MLQ]\s*([-\d.]+),([-\d.]+)(?:\s+([-\d.]+),([-\d.]+))?/g)) {
    points.push({ x: Number(m[1]), y: Number(m[2]) });
    if (m[3] !== undefined) points.push({ x: Number(m[3]), y: Number(m[4]) });
  }
  return points;
}
const linePath = (edge) => edge.querySelector('path').getAttribute('d');

/** Box of a rendered card (translate + rect size). */
function cardBox(el) {
  const [, x, y] = /translate\(([-\d.]+),([-\d.]+)\)/.exec(el.getAttribute('transform'));
  const rect = el.querySelector('rect');
  return { left: Number(x), top: Number(y), right: Number(x) + Number(rect.getAttribute('width')), bottom: Number(y) + Number(rect.getAttribute('height')) };
}
/** True when segment a-b passes through the inside of the box (sampled every 2 px; its border does not count). */
function segmentInBox(box, a, b) {
  const n = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 2));
  for (let i = 0; i <= n; i++) {
    const x = a.x + ((b.x - a.x) * i) / n;
    const y = a.y + ((b.y - a.y) * i) / n;
    if (x > box.left && x < box.right && y > box.top && y < box.bottom) return true;
  }
  return false;
}

/**
 * Asserts the rules of the links between the boxes on a rendered container view: every line runs between the sides of
 * its two cards with its own anchors and crosses no card; each pill sits on its own line, overlaps no pill and no card
 * and is painted above every line.
 */
function assertLinksReadable(r, { pillsClearOfLines = false } = {}) {
  const parts = [...edges(r, 'sim'), ...edges(r, 'driver'), ...edges(r, 'host')].map((e) => ({
    edge: e,
    name: `${e.getAttribute('data-from')}>${e.getAttribute('data-to')}`,
    points: pointsOf(linePath(e)),
    pill: e.querySelector('.ctopo-count'),
  }));
  const cardOf = (id) => cardBox(id === 'host' ? r.query('[data-testid="ctopo-host"]') : id === 'driver' ? r.query('[data-testid="ctopo-driver"]') : r.query(`.ctopo-proxy[data-service="${id}"]`));
  const cards = [...r.queryAll('.ctopo-proxy'), ...r.queryAll('.ctopo-target'), ...r.queryAll('.ctopo-driver'), r.query('[data-testid="ctopo-host"]'), r.query('[data-testid="ctopo-ps"]')].map((el) => ({ el, box: cardBox(el) }));
  const ends = [];
  for (const p of parts) {
    const from = p.edge.getAttribute('data-from');
    const to = p.edge.getAttribute('data-to');
    const a = p.points[0];
    const z = p.points.at(-1);
    const boxA = cardOf(from);
    const boxB = cardOf(to);
    // Both ends on a side of their card; the arrowhead (the marker at the end of the path) points at the callee's card.
    assert.ok(a.x === boxA.left || a.x === boxA.right, `${p.name}: start ${a.x} on a side of [${boxA.left}, ${boxA.right}]`);
    assert.ok(a.y >= boxA.top && a.y <= boxA.bottom, `${p.name}: start within the card height`);
    assert.ok(Math.abs(z.x - boxB.left) <= 1 || Math.abs(z.x - boxB.right) <= 1, `${p.name}: end ${z.x} on a side of [${boxB.left}, ${boxB.right}]`);
    assert.ok(z.y >= boxB.top && z.y <= boxB.bottom, `${p.name}: end within the card height`);
    const prev = p.points.at(-2);
    assert.equal(prev.x < z.x, Math.abs(z.x - boxB.left) <= 1, `${p.name}: arrives from outside the card`);
    assert.ok(p.edge.querySelector('path').getAttribute('marker-end').startsWith('url(#'));
    assert.ok(p.edge.querySelector('.ctopo-edge-hit'), `${p.name}: wide hit area`);
    ends.push({ name: p.name, id: from, x: a.x, y: a.y }, { name: p.name, id: to, x: z.x, y: z.y });
    // No line through a card (the ends of the line touch their own cards only).
    for (const c of cards) {
      for (let i = 1; i < p.points.length; i++) {
        assert.ok(!segmentInBox(c.box, p.points[i - 1], p.points[i]), `${p.name} through ${c.el.getAttribute('class')} ${c.el.getAttribute('data-service')}`);
      }
    }
  }
  // Every line end has its own anchor on its card side (arrowheads do not stack).
  ends.forEach((a, i) => ends.slice(i + 1).forEach((b) => {
    if (a.id === b.id && Math.abs(a.x - b.x) <= 1) assert.ok(Math.abs(a.y - b.y) >= 5, `anchors of ${a.name} and ${b.name} on ${a.id}: ${a.y} / ${b.y}`);
  }));

  // Each pill: on its own line, over no other pill and no card.
  const pills = parts.filter((p) => p.pill).map((p) => ({ ...p, box: pillBox(p.pill) }));
  for (const p of pills) {
    let on = false;
    for (let i = 1; i < p.points.length; i++) on = on || segmentInBox(p.box, p.points[i - 1], p.points[i]);
    assert.ok(on, `${p.name}: pill on its line ${JSON.stringify(p.box)}`);
    for (const c of cards) assert.ok(!overlap(p.box, c.box), `${p.name}: pill on ${c.el.getAttribute('class')} ${c.el.getAttribute('data-service')}`);
    if (!pillsClearOfLines) continue;
    for (const line of parts) {
      if (line === p || line.name === p.name) continue;
      for (let i = 1; i < line.points.length; i++) assert.ok(!segmentInBox(p.box, line.points[i - 1], line.points[i]), `line ${line.name} crosses the pill of ${p.name}`);
    }
  }
  assertNoPillOverlap(r.queryAll('.ctopo-count').map(pillBox), 'all');
  // Pills are painted above every line: the pill layer comes after the last edge and draws each pill again.
  const all = r.queryAll('.ctopo-svg *');
  const lastEdge = Math.max(...r.queryAll('.ctopo-edge').map((e) => all.indexOf(e)));
  const top = r.queryAll('use.ctopo-pill-top');
  assert.equal(top.length, r.queryAll('.ctopo-count').length);
  for (const u of top) {
    assert.ok(all.indexOf(u) > lastEdge, 'pill layer after the lines');
    assert.ok(r.query(u.getAttribute('href')).classList.contains('ctopo-count'), 'draws a pill');
  }
}

/**
 * The recorded run grown to `n` services: copies of the recorded ops-console / payment-rpc documents with their own ids,
 * peers rows copied from recorded ones, so 4-8 services with cross links, a back link and fan-out can be checked.
 */
function grownRun(n, pairs) {
  const s = recorded();
  const tpl = s.run.topology.services.find((x) => x.serviceId === 'payment-rpc');
  const doc = s.run.services.find((x) => x.serviceId === 'payment-rpc');
  const cfg = s.run.config.services.find((x) => x.id === 'payment-rpc');
  const row = ingress(s.peers).find((x) => x.group.peer.to === 'payment-rpc');
  for (let i = s.run.topology.services.length; i < n; i++) {
    const id = `svc-${i}`;
    s.run.topology.services.push({ ...clone(tpl), serviceId: id });
    s.run.services.push({ ...clone(doc), serviceId: id });
    s.run.config.services.push({ ...clone(cfg), id, consumes: [] });
  }
  const ids = s.run.topology.services.map((x) => x.serviceId);
  for (const [a, b, count] of pairs) {
    s.peers.push({ ...clone(row), count, group: { serviceId: ids[b], peer: { from: ids[a], to: ids[b] }, direction: 'ingress' } });
  }
  return s;
}

// ---------------------------------------------------------------------------------------------------------
// protocolStyle.js

test('fixture: the recorded delivery demo has the four protocol types and its links', () => {
  const s = recorded();
  assert.equal(fx._recorded.runName, 'delivery-demo');
  assert.deepEqual(Object.fromEntries(s.run.services.filter((d) => d.role !== 'driver').map((d) => [d.serviceId, d.serves.map((x) => x.type)])), {
    'order-api': ['rest'],
    'payment-rpc': ['jsonrpc'],
    'tracker-gw': ['websocket'],
    'ops-console': ['http'],
  });
  assert.deepEqual(links(s.peers).map((l) => `${l.from}>${l.to}`).sort(), ['host>ops-console', 'ops-console>order-api', 'ops-console>payment-rpc', 'ops-console>tracker-gw', 'order-api>payment-rpc']);
  assert.ok(links(s.peers).every((l) => l.count > 0));
});

test('kindOfService: the type of the serves of the callee', () => {
  const { run, layout } = recorded();
  for (const [id, kind] of Object.entries(CALLEE_KIND)) assert.equal(kindOfService(run, id, layout), kind, id);
  // Recorded plain serves ('tcp', fixtures/run.json store-db).
  const shop = loadFixture('run').body;
  assert.equal(kindOfService(shop, 'store-db'), 'tcp');
  assert.equal(kindOfService(shop, 'store-web'), 'http');
  // The driver and an id the run does not know have no data.
  assert.equal(kindOfService(run, 'driver', layout), 'unknown');
  assert.equal(kindOfService(run, 'nobody', layout), 'unknown');
});

test('kindOfService: several different types are mixed, the same type twice is not', () => {
  const { run, layout } = recorded();
  const doc = run.services.find((x) => x.serviceId === 'order-api');
  const rest = doc.serves[0];
  doc.serves = [rest, { ...clone(rest), name: 'Admin API', protocol: 'Admin API', port: 8081 }];
  assert.equal(kindOfService(run, 'order-api', layout), 'rest');
  doc.serves = [rest, run.services.find((x) => x.serviceId === 'payment-rpc').serves[0]];
  assert.equal(kindOfService(run, 'order-api', layout), 'mixed');
  doc.serves = [rest, { protocol: 'Unlisted', port: 1 }];
  assert.equal(kindOfService(run, 'order-api', layout), 'mixed', 'a known type next to an unknown protocol');
  doc.serves = [{ ...clone(rest), type: 'grpc' }, { ...clone(rest), type: 'soap' }];
  assert.equal(kindOfService(run, 'order-api', layout), 'mixed', 'two different types without a kind of their own');
  doc.serves = [{ ...clone(rest), type: 'grpc' }];
  assert.equal(kindOfService(run, 'order-api', layout), 'unknown');
});

test('kindOfService: falls back to the run config and the layout, and works without a run', () => {
  const { run, layout } = recorded();
  // Service documents without serves: the config's protocol names resolve through run.protocols.
  const noServes = clone(run);
  for (const d of noServes.services) delete d.serves;
  for (const [id, kind] of Object.entries(CALLEE_KIND)) assert.equal(kindOfService(noServes, id), kind, `config ${id}`);
  // No run at all: only the plain layout protocols are known (recorded nodes: ['http'], ['Order API'], ...).
  assert.equal(kindOfService(undefined, 'ops-console', layout), 'http');
  assert.equal(kindOfService(undefined, 'order-api', layout), 'unknown');
  const tcp = clone(layout);
  tcp.topology.nodes.find((n) => n.serviceId === 'order-api').protocols = ['tcp'];
  assert.equal(kindOfService(undefined, 'order-api', tcp), 'tcp');
  const both = clone(layout);
  both.topology.nodes.find((n) => n.serviceId === 'order-api').protocols = ['http', 'Order API'];
  assert.equal(kindOfService(undefined, 'order-api', both), 'mixed');
  assert.equal(kindOfService(undefined, 'order-api'), 'unknown');
  assert.equal(kindOfService(null, 'x', null), 'unknown');
});

test('protocolStyle: kinds, labels, tags and texts', () => {
  assert.deepEqual(KIND_IDS, ['rest', 'jsonrpc', 'websocket', 'http', 'tcp', 'mixed', 'unknown']);
  for (const k of KIND_IDS) assert.equal(PROTOCOL_KINDS[k].cssVar, `--proto-${k}`);
  const labels = (lang) => KIND_IDS.map((k) => kindLabel(k, lang));
  assert.deepEqual(labels('ko'), ['REST', 'JSON-RPC', 'WebSocket', 'HTTP', 'TCP', '복합', '기타']);
  assert.deepEqual(labels('en'), ['REST', 'JSON-RPC', 'WebSocket', 'HTTP', 'TCP', 'Mixed', 'Other']);
  assert.equal(pillText('rest', 59), 'REST 59');
  assert.equal(pillText('jsonrpc', 26), 'RPC 26');
  assert.equal(pillText('websocket', 90), 'WS 90');
  assert.equal(pillText('tcp', 3), 'TCP 3');
  assert.equal(pillText('rest', 100, 0.051), 'REST 100 · 5.1%');
  assert.equal(errorRateText(0.0004), '<0.1%');
  assert.equal(kindOfType('JSON-RPC'), 'jsonrpc');
  assert.equal(kindOfType('asyncapi'), 'websocket');
  assert.equal(kindOfType('openapi'), 'rest');
  assert.equal(kindOfType('grpc'), 'unknown');
  const { run, layout } = recorded();
  assert.equal(protocolText(protocolsOfService(run, 'order-api', layout), 'rest', 'ko'), 'Order API (REST)');
  assert.equal(protocolText(protocolsOfService(run, 'ops-console', layout), 'http', 'ko'), 'HTTP');
  assert.equal(protocolText([], 'unknown', 'en'), 'Other');
  // Legend of a mixed service: its protocol names under the kind its links have.
  const mixed = clone(run);
  mixed.services.find((x) => x.serviceId === 'order-api').serves.push(run.services.find((x) => x.serviceId === 'payment-rpc').serves[0]);
  const rows = protocolLegend(mixed, layout, 'en');
  assert.equal(rows.find((x) => x.kind === 'mixed').text, 'Mixed · Order API, Payment RPC');
  assert.ok(!rows.some((x) => x.kind === 'rest'));
  assert.equal(protocolLegend(undefined, undefined, 'ko').length, 0);
});

test('CSS: every kind has a colour variable in the light and in both dark blocks, and no status colour', async () => {
  const { readFile } = await import('node:fs/promises');
  const css = await readFile(new URL('../../client/src/components/topology.css', import.meta.url), 'utf8');
  for (const k of KIND_IDS) {
    const defs = [...css.matchAll(new RegExp(`--proto-${k}: (#[0-9a-f]{6});`, 'g'))].map((m) => m[1]);
    assert.equal(defs.length, 3, `${k}: :root, dark media query, [data-theme=dark]`);
    assert.notEqual(defs[0], defs[1], `${k}: dark differs from light`);
    assert.equal(defs[1], defs[2], `${k}: both dark blocks agree`);
    assert.match(css, new RegExp(`\\.proto-${k} \\{ --proto-c: var\\(--proto-${k}\\); \\}`));
  }
  const light = KIND_IDS.map((k) => new RegExp(`--proto-${k}: (#[0-9a-f]{6});`).exec(css)[1]);
  assert.equal(new Set(light).size, KIND_IDS.length, 'distinct colours');
  for (const status of ['#1f883d', '#cf222e', '#b7791f']) assert.ok(!light.includes(status));
});

// ---------------------------------------------------------------------------------------------------------
// Link colours

test('container view: every link has the kind of its callee, line and arrowhead in that colour', async () => {
  const s = recorded();
  const r = await containerView(s);
  try {
    for (const l of links(s.peers)) {
      const kind = l.from === 'host' ? 'host' : 'sim';
      const e = find(edges(r, kind), { from: l.from, to: l.to });
      assert.ok(e, `${l.from} -> ${l.to}`);
      const proto = CALLEE_KIND[l.to];
      assert.equal(e.getAttribute('data-proto'), proto);
      assert.ok(e.classList.contains(`proto-${proto}`), e.getAttribute('class'));
      assert.equal(e.getAttribute('data-observed'), 'true');
      const path = e.querySelector('path');
      assert.ok(!path.getAttribute('stroke-dasharray'), 'observed = solid');
      const marker = /url\(#(.+)\)/.exec(path.getAttribute('marker-end'))[1];
      assert.ok(marker.endsWith(`-${proto}`), marker);
      assert.ok(r.query(`[id="${marker}"] path`).classList.contains(`proto-${proto}`), 'arrowhead in the same colour');
      for (const old of ['ctopo-edge-ok', 'ctopo-edge-warn', 'ctopo-edge-bad']) assert.ok(!e.classList.contains(old));
      // Tooltip: protocol name, type, count, errors.
      const tip = e.querySelector('title').textContent;
      if (l.to === 'order-api') assert.ok(tip.includes('Order API (REST)'), tip);
      assert.ok(tip.includes(`호출 ${l.count}`) && tip.includes('오류 0'), tip);
    }
    // proxy -> Target: the kind of that service's serves.
    for (const [id, proto] of Object.entries(CALLEE_KIND)) {
      assert.equal(find(edges(r, 'ingress'), { service: id }).getAttribute('data-proto'), proto, id);
    }
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('service view: every link has the kind of its callee, line and arrowhead in that colour', async () => {
  const s = recorded();
  const r = await serviceView(s);
  try {
    const shown = r.queryAll('.topo-edge');
    const expected = links(s.peers).filter((l) => l.from !== 'host');
    assert.equal(shown.length, expected.length);
    for (const l of expected) {
      const e = shown.find((x) => x.getAttribute('data-from') === l.from && x.getAttribute('data-to') === l.to);
      const proto = CALLEE_KIND[l.to];
      assert.equal(e.getAttribute('data-proto'), proto);
      assert.ok(e.classList.contains(`proto-${proto}`));
      assert.equal(e.getAttribute('marker-end'), `url(#topo-arrow-${proto})`);
      assert.ok(r.query(`[id="topo-arrow-${proto}"] path`).classList.contains(`proto-${proto}`));
      assert.ok(!e.getAttribute('stroke-dasharray'));
      for (const old of ['topo-edge-ok', 'topo-edge-warn', 'topo-edge-bad']) assert.ok(!e.classList.contains(old));
      const tip = e.querySelector('title').textContent;
      assert.ok(tip.includes(`호출 ${l.count}`) && tip.includes('오류 0'), tip);
      if (l.to === 'tracker-gw') assert.ok(tip.includes('Delivery Tracker (WebSocket)'), tip);
    }
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('pills show the tag and the count in both views', async () => {
  const s = recorded();
  const c = await containerView(s);
  try {
    for (const l of links(s.peers)) {
      const e = find(edges(c, l.from === 'host' ? 'host' : 'sim'), { from: l.from, to: l.to });
      assert.equal(c.textOf(e.querySelector('.ctopo-count text')), `${TAG[CALLEE_KIND[l.to]]} ${l.count}`);
      assert.equal(e.querySelector('.ctopo-count').getAttribute('data-proto'), CALLEE_KIND[l.to]);
    }
    assertNoErrors(c);
  } finally {
    await c.unmount();
  }
  const v = await serviceView(s);
  try {
    const pills = v.queryAll('.topo-count');
    const expected = links(s.peers).filter((l) => l.from !== 'host');
    assert.equal(pills.length, expected.length);
    for (const l of expected) {
      const pill = pills.find((x) => x.getAttribute('data-from') === l.from && x.getAttribute('data-to') === l.to);
      assert.equal(v.textOf(pill.querySelector('text')), `${TAG[CALLEE_KIND[l.to]]} ${l.count}`);
    }
    assertNoPillOverlap(pills.map(pillBox), 'service view');
    // Dagre reserves room for the pills: no pill on a node.
    for (const n of v.queryAll('.topo-node')) {
      const [, x, y] = /translate\(([-\d.]+),([-\d.]+)\)/.exec(n.getAttribute('transform'));
      const rect = n.querySelector('rect');
      const box = { left: Number(x), top: Number(y), right: Number(x) + Number(rect.getAttribute('width')), bottom: Number(y) + Number(rect.getAttribute('height')) };
      for (const p of pills) assert.ok(!overlap(pillBox(p), box), `pill on ${n.getAttribute('data-service')}`);
    }
    assertNoErrors(v);
  } finally {
    await v.unmount();
  }
});

test('legend lists the kinds drawn in the view with their protocol names (the service view has no host edge)', async () => {
  const s = recorded();
  const three = ['REST · Order API', 'JSON-RPC · Payment RPC', 'WebSocket · Delivery Tracker'];
  for (const [open, want, kinds] of [
    [containerView, [...three, 'HTTP'], ['rest', 'jsonrpc', 'websocket', 'http']],
    [serviceView, three, ['rest', 'jsonrpc', 'websocket']],
  ]) {
    const r = await open(s);
    try {
      const items = r.queryAll('[data-testid="proto-legend"] .proto-legend-item');
      assert.deepEqual(items.map((x) => r.textOf(x)), want);
      assert.deepEqual(items.map((x) => x.getAttribute('data-proto')), kinds);
      items.forEach((x) => {
        assert.ok(x.classList.contains(`proto-${x.getAttribute('data-proto')}`), 'in the colour of the kind');
        assert.ok(x.querySelector('.proto-legend-line'), 'line sample');
        assert.equal(x.tagName, 'BUTTON', 'keyboard focusable');
      });
      assertNoErrors(r);
    } finally {
      await r.unmount();
    }
  }
  // The existing entries stay.
  const c = await containerView(s);
  try {
    for (const sel of ['.lg-observed', '.lg-expected', '.lg-ctl', '.lg-chip-sim', '.lg-chip-svc']) assert.ok(c.query(`.ctopo-legend ${sel}`), sel);
  } finally {
    await c.unmount();
  }
  const v = await serviceView(s);
  try {
    for (const sel of ['.lg-observed', '.lg-expected']) assert.ok(v.query(`.topology-legend ${sel}`), sel);
  } finally {
    await v.unmount();
  }
  // English labels and a run without the WebSocket service.
  const en = await serviceView(s, {}, { lang: 'en' });
  try {
    assert.equal(en.textOf(en.query('.proto-legend-item')), 'REST · Order API');
    assert.equal(en.query('[data-testid="proto-legend"]').getAttribute('aria-label'), 'Protocol legend');
    assertNoErrors(en);
  } finally {
    await en.unmount();
  }
});

test('legend: hover or focus highlights the links of a kind and dims the others', async () => {
  const s = recorded();
  const c = await containerView(s);
  try {
    const item = c.query('.proto-legend-item[data-proto="jsonrpc"]');
    await c.act(async () => {
      item.dispatchEvent(new c.window.MouseEvent('mouseover', { bubbles: true, relatedTarget: c.document.body }));
    });
    const all = c.queryAll('.ctopo-edge');
    assert.ok(all.some((e) => e.getAttribute('data-proto') === 'jsonrpc'));
    for (const e of all) {
      const on = e.getAttribute('data-proto') === 'jsonrpc';
      assert.equal(e.classList.contains('proto-hl'), on);
      assert.equal(e.classList.contains('proto-dim'), !on);
    }
    assert.ok(c.queryAll('use.ctopo-pill-top.proto-dim').length > 0, 'the pill layer dims too');
    await c.act(async () => {
      item.dispatchEvent(new c.window.MouseEvent('mouseout', { bubbles: true, relatedTarget: c.document.body }));
    });
    assert.equal(c.queryAll('.ctopo-edge.proto-dim, .ctopo-edge.proto-hl').length, 0);
    await c.act(async () => {
      item.focus();
    });
    assert.ok(c.query('.ctopo-edge[data-proto="rest"]').classList.contains('proto-dim'), 'keyboard focus');
    assertNoErrors(c);
  } finally {
    await c.unmount();
  }
  const v = await serviceView(s);
  try {
    const item = v.query('.proto-legend-item[data-proto="websocket"]');
    await v.act(async () => {
      item.focus();
    });
    for (const e of v.queryAll('.topo-edge')) assert.equal(e.classList.contains('proto-hl'), e.getAttribute('data-proto') === 'websocket');
    assert.ok(v.query('.topo-count[data-proto="rest"]').classList.contains('proto-dim'));
    assertNoErrors(v);
  } finally {
    await v.unmount();
  }
});

test('expected but unobserved links are dashed in their protocol colour, without a pill', async () => {
  const s = recorded();
  const c = await containerView(s, { peers: [] });
  try {
    for (const e of s.layout.topology.expectedEdges) {
      const el = find(edges(c, 'sim'), { from: e.from, to: e.to });
      const proto = CALLEE_KIND[e.to];
      assert.equal(el.getAttribute('data-observed'), 'false');
      assert.equal(el.getAttribute('data-proto'), proto);
      assert.ok(el.classList.contains(`proto-${proto}`));
      assert.ok(el.classList.contains('ctopo-edge-expected'));
      assert.ok(el.querySelector('path').getAttribute('stroke-dasharray'));
      assert.ok(el.querySelector('path').getAttribute('marker-end').endsWith(`-${proto})`));
      assert.equal(el.querySelector('.ctopo-count'), null);
      assert.ok(el.querySelector('title').textContent.includes('예상(미관측)'));
    }
    assert.equal(find(edges(c, 'host'), { to: 'ops-console' }).getAttribute('data-proto'), 'http');
    assertLinksReadable(c, { pillsClearOfLines: true });
    assertNoErrors(c);
  } finally {
    await c.unmount();
  }
  // A link observed in this window next to one that is not.
  const partial = s.peers.filter((row) => row.group.peer.to !== 'payment-rpc');
  const c2 = await containerView(s, { peers: partial });
  try {
    const dashed = find(edges(c2, 'sim'), { from: 'order-api', to: 'payment-rpc' });
    assert.equal(dashed.getAttribute('data-observed'), 'false');
    assert.ok(dashed.classList.contains('proto-jsonrpc'));
    assert.equal(find(edges(c2, 'sim'), { from: 'ops-console', to: 'order-api' }).getAttribute('data-observed'), 'true');
    assertLinksReadable(c2, { pillsClearOfLines: true });
  } finally {
    await c2.unmount();
  }
  const v = await serviceView(s, { peers: partial });
  try {
    const dashed = v.queryAll('.topo-edge').find((e) => e.getAttribute('data-from') === 'order-api' && e.getAttribute('data-to') === 'payment-rpc');
    assert.equal(dashed.getAttribute('data-observed'), 'false');
    assert.ok(dashed.classList.contains('proto-jsonrpc') && dashed.classList.contains('dashed'));
    assert.ok(dashed.getAttribute('stroke-dasharray'));
    assert.equal(dashed.getAttribute('marker-end'), 'url(#topo-arrow-jsonrpc)');
    assert.ok(!v.queryAll('.topo-count').some((p) => p.getAttribute('data-to') === 'payment-rpc'));
    assertNoErrors(v);
  } finally {
    await v.unmount();
  }
});

test('errors show on the pill, the line keeps its protocol colour', async () => {
  const s = recorded();
  // Errors copied into the recorded rows of order-api -> payment-rpc.
  let errors = 0;
  let calls = 0;
  for (const row of ingress(s.peers)) {
    if (row.group.peer.from !== 'order-api') continue;
    calls += row.count;
    row.errors = errors < 3 ? 1 : 0;
    errors += row.errors;
    row.errorRate = row.count ? row.errors / row.count : 0;
  }
  assert.equal(errors, 3);
  const rate = `${Math.round((errors / calls) * 1000) / 10}%`;
  const c = await containerView(s);
  try {
    const e = find(edges(c, 'sim'), { from: 'order-api', to: 'payment-rpc' });
    const pill = e.querySelector('.ctopo-count');
    assert.ok(pill.classList.contains('proto-pill-err'));
    assert.equal(c.textOf(pill.querySelector('text')), `RPC ${calls} · ${rate}`);
    assert.ok(e.classList.contains('proto-jsonrpc'), 'line colour = protocol');
    assert.ok(e.querySelector('path').getAttribute('marker-end').endsWith('-jsonrpc)'));
    assert.ok(e.querySelector('title').textContent.includes(`오류 ${errors}`));
    // The chain shows the errors too, without touching the other links.
    const egress = find(edges(c, 'egress'), { service: 'order-api', proto: 'jsonrpc' });
    assert.ok(egress.querySelector('.ctopo-count').classList.contains('proto-pill-err'));
    assert.ok(!find(edges(c, 'sim'), { from: 'ops-console', to: 'order-api' }).querySelector('.ctopo-count').classList.contains('proto-pill-err'));
    assertLinksReadable(c, { pillsClearOfLines: true });
    assertNoErrors(c);
  } finally {
    await c.unmount();
  }
  const v = await serviceView(s);
  try {
    const pill = v.queryAll('.topo-count').find((p) => p.getAttribute('data-from') === 'order-api');
    assert.ok(pill.classList.contains('proto-pill-err'));
    assert.equal(v.textOf(pill.querySelector('text')), `RPC ${calls} · ${rate}`);
    assert.ok(pill.querySelector('title').textContent.includes(`오류 ${errors}`));
    const line = v.queryAll('.topo-edge').find((x) => x.getAttribute('data-from') === 'order-api');
    assert.ok(line.classList.contains('proto-jsonrpc'));
    assert.equal(line.getAttribute('marker-end'), 'url(#topo-arrow-jsonrpc)');
    assert.ok(!v.queryAll('.topo-count').find((p) => p.getAttribute('data-to') === 'order-api').classList.contains('proto-pill-err'));
    assertNoErrors(v);
  } finally {
    await v.unmount();
  }
});

// ---------------------------------------------------------------------------------------------------------
// Container view: chain segments per protocol

test('Target -> proxy is split per callee kind, the counts add up to the merged total', async () => {
  const s = recorded();
  const r = await containerView(s);
  try {
    const out = edges(r, 'egress').filter((e) => e.getAttribute('data-service') === 'ops-console');
    assert.deepEqual(out.map((e) => e.getAttribute('data-proto')), ['rest', 'jsonrpc', 'websocket']);
    const want = { rest: 'order-api', jsonrpc: 'payment-rpc', websocket: 'tracker-gw' };
    let total = 0;
    for (const e of out) {
      const proto = e.getAttribute('data-proto');
      const count = sumCalls(s.peers, 'ops-console', want[proto]);
      assert.ok(count > 0);
      assert.equal(e.getAttribute('data-count'), String(count));
      assert.equal(r.textOf(e.querySelector('.ctopo-count text')), `${TAG[proto]} ${count}`);
      assert.ok(e.classList.contains(`proto-${proto}`));
      assert.ok(e.querySelector('path').getAttribute('marker-end').endsWith(`-${proto})`));
      total += count;
    }
    assert.equal(total, ingress(s.peers).filter((row) => row.group.peer.from === 'ops-console').reduce((a, row) => a + row.count, 0));

    // A caller with one callee kind has one line; a service calling nobody has none.
    const one = edges(r, 'egress').filter((e) => e.getAttribute('data-service') === 'order-api');
    assert.deepEqual(one.map((e) => e.getAttribute('data-proto')), ['jsonrpc']);
    assert.equal(one[0].getAttribute('data-count'), String(sumCalls(s.peers, 'order-api', 'payment-rpc')));
    assert.equal(edges(r, 'egress').filter((e) => ['payment-rpc', 'tracker-gw'].includes(e.getAttribute('data-service'))).length, 0);

    // Parallel: distinct x where they reach the proxy and where they leave the Target, in the same order (no crossing),
    // inside the card width, the Target end right of the svc network's text.
    const card = r.query('.ctopo-proxy[data-service="ops-console"]');
    const cardX = Number(/translate\(([-\d.]+)/.exec(card.getAttribute('transform'))[1]);
    const ends = out.map((e) => {
      const nums = [...linePath(e).matchAll(/-?\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
      return { bottom: nums[0], top: nums.at(-2) };
    });
    ends.forEach((x, i) => {
      assert.ok(x.bottom >= cardX + 136 && x.bottom <= cardX + CARD_W, `Target end ${x.bottom}`);
      assert.ok(x.top >= cardX && x.top <= cardX + CARD_W, `proxy end ${x.top}`);
      if (i) {
        assert.ok(x.bottom > ends[i - 1].bottom && x.top > ends[i - 1].top, 'parallel, in order');
        assert.ok(x.top - ends[i - 1].top >= 30, 'side by side');
      }
    });
    // The pills of a column stay inside the card, on their own line, and never overlap (with the ingress pill too).
    const col = [...out, find(edges(r, 'ingress'), { service: 'ops-console' })].map((e) => pillBox(e.querySelector('.ctopo-count')));
    for (const b of col) assert.ok(b.left >= cardX && b.right <= cardX + CARD_W, JSON.stringify(b));
    assertNoPillOverlap(col, 'ops-console chain');
    ends.forEach((x, i) => assert.ok(col[i].left < x.top && col[i].right > x.top, 'pill on its line'));
    // The arrowheads on the card stay visible above the first row of pills (arrowhead: 14px at stroke width 2).
    const cardBottom = Number(/translate\([-\d.]+,([-\d.]+)/.exec(card.getAttribute('transform'))[1]) + Number(card.querySelector('rect').getAttribute('height'));
    for (const b of col) assert.ok(b.top >= cardBottom + 15, `pill top ${b.top}, card bottom ${cardBottom}`);
    // Every other line of the column stays clear of each pill.
    col.slice(0, 3).forEach((b, i) => ends.forEach((x, j) => {
      if (i !== j) assert.ok(x.top < b.left || x.top > b.right, 'no other line under a pill');
    }));
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('edge dialog: the protocol row, one dialog per split line with its own numbers', async () => {
  const s = recorded();
  const r = await containerView(s);
  const opened = async (el) => {
    await click(r, el);
    assert.equal(dialog(r).getAttribute('data-kind'), 'edge');
  };
  const closeIt = () => press(r, dialog(r), 'Escape');
  try {
    await opened(find(edges(r, 'sim'), { from: 'ops-console', to: 'order-api' }));
    assert.equal(field(r, 'protocol'), 'Order API (REST) 1.0.0 → 1.1.0');
    assert.equal(r.textOf(dialog(r).querySelector('[data-field="protocol"] dt')), '프로토콜');
    await closeIt();
    await opened(find(edges(r, 'host'), { to: 'ops-console' }));
    assert.equal(field(r, 'protocol'), 'HTTP');
    await closeIt();
    await opened(find(edges(r, 'ingress'), { service: 'tracker-gw' }));
    assert.equal(field(r, 'protocol'), 'Delivery Tracker (WebSocket) 1.0.0 → 1.1.0');
    await closeIt();

    // Each split line opens its own numbers. The latency comes from the recorded egress rows of that callee kind.
    const rows = rec('direction').series.filter((row) => row.group.direction === 'egress' && row.group.serviceId === 'ops-console');
    const cases = [
      { proto: 'rest', callee: 'order-api', text: 'Order API (REST) 1.0.0 → 1.1.0' },
      { proto: 'jsonrpc', callee: 'payment-rpc', text: 'Payment RPC (JSON-RPC) 1.0.0 → 1.1.0' },
      { proto: 'websocket', callee: 'tracker-gw', text: 'Delivery Tracker (WebSocket) 1.0.0 → 1.1.0' },
    ];
    for (const c of cases) {
      await opened(find(edges(r, 'egress'), { service: 'ops-console', proto: c.proto }));
      assert.equal(field(r, 'protocol'), c.text);
      assert.equal(field(r, 'calls'), String(sumCalls(s.peers, 'ops-console', c.callee)));
      const mine = rows.filter((row) => row.group.peer.to === c.callee);
      if (mine.length) {
        const p95 = Math.max(...mine.filter((row) => Number.isFinite(row.p95)).map((row) => row.p95));
        assert.equal(field(r, 'p95'), `${Math.round(p95 * 10) / 10} ms`);
      } else {
        assert.equal(dialog(r).querySelector('[data-field="p95"]'), null, 'no egress rows recorded for this kind');
      }
      await closeIt();
      assert.equal(dialog(r), null);
    }
    // The pill layer opens the same dialog as its edge.
    const top = r.queryAll('use.ctopo-pill-top').find((u) => r.query(u.getAttribute('href')).getAttribute('data-proto') === 'websocket' && r.query(u.getAttribute('href')).closest('.ctopo-edge').getAttribute('data-kind') === 'sim');
    await opened(top);
    assert.equal(field(r, 'protocol'), 'Delivery Tracker (WebSocket) 1.0.0 → 1.1.0');
    await closeIt();
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  // In English.
  const en = await containerView(s, {}, { lang: 'en' });
  try {
    await click(en, find(edges(en, 'sim'), { from: 'order-api', to: 'payment-rpc' }));
    assert.equal(en.textOf(dialog(en).querySelector('[data-field="protocol"] dt')), 'Protocol');
    assert.equal(en.textOf(dialog(en).querySelector('[data-field="protocol"] dd')), 'Payment RPC (JSON-RPC) 1.0.0 → 1.1.0');
    assertNoErrors(en);
  } finally {
    await en.unmount();
  }
});

// ---------------------------------------------------------------------------------------------------------
// Container view: the links between the boxes

test('links: the recorded run runs right side -> left side with fanned-out anchors, its pills clear of lines and each other', async () => {
  const s = recorded();
  const r = await containerView(s);
  try {
    assertLinksReadable(r, { pillsClearOfLines: true });
    // The lines of ops-console fan out: three lines, three anchors on the right side of its card.
    const card = cardBox(r.query('.ctopo-proxy[data-service="ops-console"]'));
    const out = edges(r, 'sim').filter((e) => e.getAttribute('data-from') === 'ops-console');
    assert.equal(out.length, 3);
    const starts = out.map((e) => pointsOf(linePath(e))[0]);
    for (const p of starts) assert.equal(p.x, card.right);
    assert.equal(new Set(starts.map((p) => p.y)).size, 3);
    // The topmost callee gets the topmost anchor: the fan does not cross itself.
    const byY = [...out].sort((a, b) => pointsOf(linePath(a))[0].y - pointsOf(linePath(b))[0].y);
    const calleeY = byY.map((e) => cardBox(r.query(`.ctopo-proxy[data-service="${e.getAttribute('data-to')}"]`)).top);
    assert.deepEqual(calleeY, [...calleeY].sort((a, b) => a - b));
    // Every callee is entered on its left side.
    for (const e of out) {
      const callee = cardBox(r.query(`.ctopo-proxy[data-service="${e.getAttribute('data-to')}"]`));
      assert.ok(Math.abs(pointsOf(linePath(e)).at(-1).x - callee.left) <= 1);
    }
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('links: stay readable with 4 to 8 services, cross links and a back link, all observed but not declared', async () => {
  const star = [[0, 1, 11], [0, 2, 22], [0, 3, 33], [1, 2, 44], [1, 3, 55], [2, 3, 66]];
  const cases = [
    { n: 4, pairs: star },
    { n: 5, pairs: [...star, [3, 4, 7], [0, 4, 1234], [1, 4, 8]] },
    { n: 6, pairs: [[0, 1, 5], [1, 2, 5], [2, 3, 5], [3, 4, 5], [4, 5, 5], [0, 5, 100000], [0, 2, 9], [2, 4, 9], [1, 5, 3]] },
    { n: 8, pairs: [[0, 1, 1], [1, 2, 2], [2, 3, 3], [3, 4, 4], [4, 5, 5], [5, 6, 6], [6, 7, 7], [0, 7, 8], [0, 3, 9], [3, 7, 10], [1, 6, 11], [2, 5, 12]] },
    // A back link (a cycle): both directions, each with its own height and anchors.
    { n: 4, pairs: [[0, 1, 5], [1, 0, 6], [1, 2, 7], [2, 1, 8], [3, 0, 9]] },
    // Every service is called by the same two callers: anchors fan out on one card.
    { n: 8, pairs: [1, 2, 3, 4, 5, 6, 7].flatMap((i) => [[0, i, 10 * i], ...(i > 1 ? [[1, i, i]] : [])]) },
  ];
  for (const [i, c] of cases.entries()) {
    const s = grownRun(c.n, c.pairs);
    const r = await containerView(s);
    try {
      assert.equal(r.queryAll('.ctopo-proxy').length, c.n, `case ${i}`);
      assertLinksReadable(r);
      assertNoErrors(r);
    } finally {
      await r.unmount();
    }
  }
});

test('links: several exposed services each get their own line from the host', async () => {
  const s = recorded();
  const tpl = s.run.expose[0];
  s.run.expose = ['ops-console', 'order-api', 'payment-rpc', 'tracker-gw'].map((serviceId, i) => ({ ...tpl, serviceId, hostPort: tpl.hostPort + i, url: `http://127.0.0.1:${tpl.hostPort + i}` }));
  const hostRow = ingress(s.peers).find((row) => row.group.peer.from === 'host');
  for (const serviceId of ['order-api', 'tracker-gw']) {
    s.peers.push({ ...clone(hostRow), count: 41, group: { serviceId, peer: { from: 'host', to: serviceId }, direction: 'ingress' } });
  }
  const r = await containerView(s);
  try {
    assert.equal(edges(r, 'host').length, 4);
    assert.deepEqual(edges(r, 'host').map((e) => e.getAttribute('data-proto')).sort(), ['http', 'jsonrpc', 'rest', 'websocket']);
    assertLinksReadable(r);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
  // English too.
  const en = await containerView(s, {}, { lang: 'en' });
  try {
    assertLinksReadable(en);
    assertNoErrors(en);
  } finally {
    await en.unmount();
  }
});

// ---------------------------------------------------------------------------------------------------------
// Fallbacks and the dashboard

test('without a run the service view still draws: unknown kinds in the layout, plain ones known', async () => {
  const s = recorded();
  const r = await serviceView({ ...s, run: undefined });
  try {
    const line = (to) => r.queryAll('.topo-edge').find((e) => e.getAttribute('data-to') === to);
    assert.equal(line('order-api').getAttribute('data-proto'), 'unknown');
    assert.ok(line('order-api').classList.contains('proto-unknown'));
    assert.equal(r.textOf(r.queryAll('.topo-count').find((p) => p.getAttribute('data-to') === 'order-api').querySelector('text')), `ETC ${sumCalls(s.peers, 'ops-console', 'order-api')}`);
    // ops-console (http) has no line into it in this view, so only the unknown kind is listed.
    assert.deepEqual(r.queryAll('.proto-legend-item').map((x) => x.getAttribute('data-proto')), ['unknown']);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('dashboard: the service view gets the run, the container view its legend', async () => {
  const s = recorded();
  const BASE = `/api/sim/runs/${RUN_ID}`;
  const owner = loadFixture('me').body.user;
  const fetch = fixtureFetch({
    [`GET ${BASE}`]: () => ({ status: 200, body: clone(s.run) }),
    [`GET ${BASE}/layout`]: () => ({ status: 200, body: clone(s.layout) }),
    [`GET ${BASE}/metrics?*`]: (req) => ({ status: 200, body: req.query.get('groupBy') === 'serviceId,operationKey,decision,statusClass,direction' ? rec('statusClass') : rec('direction') }),
    [`GET ${BASE}/coverage`]: () => ({ status: 200, body: rec('/coverage') }),
    [`GET ${BASE}/events?*`]: loadFixture('events-open'),
  });
  const r = await renderPage('pages/RunDashboardPage.jsx', { props: { runId: RUN_ID, me: owner }, fetch });
  try {
    await r.waitFor(() => r.query('[data-testid="topology"] .topo-edge[data-to="payment-rpc"]'));
    assert.equal(r.query('[data-testid="topology"] .topo-edge[data-to="payment-rpc"]').getAttribute('data-proto'), 'jsonrpc');
    await r.waitFor(() => r.queryAll('[data-testid="topology"] .topo-count').length > 0);
    // No host edge in the service view, so no HTTP entry; the container view has one.
    assert.equal(r.queryAll('[data-testid="topology"] .proto-legend-item').length, 3);
    await r.click(r.query('[data-testid="topo-view-switch"] button[data-view="containers"]'));
    await r.waitFor(() => r.query('[data-testid="container-topology"] .proto-legend-item'));
    assert.equal(r.queryAll('[data-testid="container-topology"] .proto-legend-item').length, 4);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});


test('service view zoom: fits its box first, 1:1 is one user unit per pixel, in and out go on from there', async () => {
  const s = recorded();
  const r = await serviceView(s);
  try {
    const value = () => r.textOf(r.query('[data-testid="topo-zoom-value"]'));
    const svg = r.query('.topology-svg');
    assert.equal(value(), '맞춤');
    assert.ok(svg.style.aspectRatio, 'fits');
    assert.equal(svg.style.width, '');
    const [, , w, h] = svg.getAttribute('viewBox').split(' ').map(Number);

    await r.click(r.query('[data-testid="topo-zoom-actual"]'));
    assert.equal(value(), '100%');
    assert.ok(Math.abs(parseFloat(svg.style.width) - w) < 0.01);
    assert.equal(parseFloat(svg.style.height), h);
    assert.equal(r.query('[data-testid="topo-zoom-actual"]').getAttribute('aria-pressed'), 'true');

    await r.click(r.query('[data-testid="topo-zoom-in"]'));
    assert.equal(value(), '110%');
    assert.ok(Math.abs(parseFloat(svg.style.width) - w * 1.1) < 0.01);
    await r.click(r.query('[data-testid="topo-zoom-out"]'));
    await r.click(r.query('[data-testid="topo-zoom-out"]'));
    assert.equal(value(), '90%');
    assert.ok(Math.abs(parseFloat(svg.style.width) - w * 0.9) < 0.01);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});
