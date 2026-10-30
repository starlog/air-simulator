// LogsPage render test for JSON-RPC and WebSocket events (FR-8.4/8.5): table rows of every protocol,
// kind filter, JSON-RPC batch element tree with links both ways, WebSocket message timeline and the
// transform list of the decision tab. Every server response comes from
// fixtures/events-rpc-ws.json (recorded by record-rpc-ws-events.mjs from the real proxy and server).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, assertNoErrors, clone, fixtureFetch, renderPage } from './harness.js';

const FIXTURE = JSON.parse(readFileSync(join(FIXTURES_DIR, 'events-rpc-ws.json'), 'utf8'));
const RUN = FIXTURE._recorded.runId;
const BATCH = FIXTURE._recorded.batchId;
const CONNS = FIXTURE._recorded.connections;
const R = FIXTURE.responses;
const ev = (suffix) => `/api/sim/runs/${encodeURIComponent(RUN)}/events${suffix}`;
const LIST = R[ev('?limit=100')];
const one = (id) => R[ev(`/${encodeURIComponent(id)}`)];
// /me and the run document are recorded shapes (fixtures/me.json, fixtures/run.json: alice owns the run); only the runId is re-targeted.
const ME = JSON.parse(readFileSync(join(FIXTURES_DIR, 'me.json'), 'utf8')).body;
const RUN_DOC = { ...JSON.parse(readFileSync(join(FIXTURES_DIR, 'run.json'), 'utf8')).body, runId: RUN };
const accessRoutes = () => ({ 'GET /api/sim/me': clone(ME), [`GET /api/sim/runs/${encodeURIComponent(RUN)}`]: clone(RUN_DOC) });

const byTsId = (a, b) => (Date.parse(a.ts) - Date.parse(b.ts)) || String(a._id).localeCompare(String(b._id));

/** fixtureFetch map of every recorded response (plus optional overrides). */
function fixtures(extra = {}) {
  const map = {};
  for (const [path, body] of Object.entries(R)) map[`GET ${path}`] = clone(body);
  return fixtureFetch({ ...accessRoutes(), ...map, ...extra });
}

function render(opts = {}) {
  return renderPage('pages/LogsPage.jsx', {
    hash: `#/runs/${encodeURIComponent(RUN)}/logs`,
    props: { runId: RUN },
    fetch: fixtures(opts.extra),
    ...opts,
  });
}

const rowOf = (r, id) => r.query(`.logs-row[data-event-id="${id}"]`);
const drawer = (r) => r.query('.logs-drawer');
const tabButton = (r, label) => r.queryAll('.logs-drawer [role=tab]').find((b) => r.textOf(b).startsWith(label));
const activeTab = (r) => r.textOf(r.query('.logs-drawer [role=tab][aria-selected=true]'));

/** Opens the drawer for an event id by clicking its table row and waits until it is loaded. */
async function openRow(r, id) {
  const row = await r.waitFor(() => rowOf(r, id));
  await r.click(row);
  await waitDrawerFor(r, id);
}
async function waitDrawerFor(r, id) {
  // The drawer clears the previous event when the id changes, so the action bar belongs to `id`.
  await r.waitFor(() => r.requests.some((q) => q.url.endsWith(`/events/${encodeURIComponent(id)}`)) && r.query('.logs-drawer .actions'));
}

test('fixture: recorded batch, elements and connections are present', () => {
  assert.ok(LIST && LIST.items.length >= 20);
  assert.equal(one(BATCH).kind, 'jsonrpc-batch');
  assert.equal(R[ev(`?batchId=${encodeURIComponent(BATCH)}&limit=500`)].items.length, 5);
  for (const id of Object.values(CONNS)) assert.equal(one(id).kind, 'ws-connection');
});

test('table: operation keys of every protocol, protocol tags, no [object Object]', async () => {
  const r = await render();
  try {
    await r.waitFor(() => r.queryAll('.logs-row').length === LIST.items.length);
    const text = (id) => r.textOf(rowOf(r, id));
    for (const e of LIST.items) {
      const t = text(e._id);
      if (e.operationKey) assert.ok(t.includes(e.operationKey), `${e.kind}: ${t}`);
    }
    // The batch container has no operationKey: its request line is shown.
    assert.ok(text(BATCH).includes('batch /v2/rpc'), text(BATCH));
    assert.ok(text(BATCH).includes('RPC[]'));
    const wsMsg = LIST.items.find((e) => e.operationKey === '/driver › locationUpdate');
    assert.ok(text(wsMsg._id).includes('WS ↑'), text(wsMsg._id));
    const push = LIST.items.find((e) => e.kind === 'ws-message' && e.request.wsDirection === 'server');
    assert.ok(text(push._id).includes('WS ↓'));
    const rpcErr = LIST.items.find((e) => e.kind === 'jsonrpc' && !e.batchId && e.decision === 'reject');
    assert.ok(text(rpcErr._id).includes('account.freeze'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('kind filter: protocol kinds and grouped options; the comma list goes to the server', async () => {
  const r = await render();
  try {
    await r.waitFor(() => r.queryAll('.logs-row').length === LIST.items.length);
    const select = r.queryAll('.logs-filters select').find((s) => [...s.options].some((o) => o.value === 'jsonrpc-batch'));
    assert.ok(select, 'kind select');
    const values = [...select.options].map((o) => o.value);
    for (const k of ['jsonrpc', 'jsonrpc-batch', 'ws-connection', 'ws-message', 'http', 'tcp', 'dns', 'jsonrpc,jsonrpc-batch', 'ws-connection,ws-message']) {
      assert.ok(values.includes(k), `option ${k}`);
    }
    await r.type(select, 'jsonrpc,jsonrpc-batch');
    const expected = R[ev(`?kind=${encodeURIComponent('jsonrpc,jsonrpc-batch')}&limit=100`)].items;
    await r.waitFor(() => r.queryAll('.logs-row').length === expected.length);
    assert.ok(r.queryAll('.logs-row').every((row) => ['jsonrpc', 'jsonrpc-batch'].includes(row.getAttribute('data-kind'))));
    const req = r.requests.at(-1);
    assert.equal(new URL(req.url, 'http://x').searchParams.get('kind'), 'jsonrpc,jsonrpc-batch');
    assert.ok(r.window.location.hash.includes('kind=jsonrpc%2Cjsonrpc-batch'), r.window.location.hash);

    await r.type(select, 'ws-connection,ws-message');
    const ws = R[ev(`?kind=${encodeURIComponent('ws-connection,ws-message')}&limit=100`)].items;
    await r.waitFor(() => r.queryAll('.logs-row').length === ws.length && r.queryAll('.logs-row').every((row) => row.getAttribute('data-kind').startsWith('ws-')));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('JSON-RPC batch: element tree in request order with method, rpc id, decision, rpcError; links both ways', async () => {
  const r = await render();
  try {
    await openRow(r, BATCH);
    await r.waitFor(() => r.queryAll('.rpc-node').length === 5);
    assert.equal(activeTab(r), '배치 요소');
    const nodes = r.queryAll('.rpc-node').map((li) => r.textOf(li));
    // Request order of the recorded batch array.
    const calls = JSON.parse(one(BATCH).request.body);
    assert.deepEqual(r.queryAll('.rpc-node .rpc-method').map((el) => r.textOf(el)), calls.map((c) => c.method));
    assert.ok(nodes[0].startsWith('#1') && nodes[0].includes('id 1') && nodes[0].includes('bypass'), nodes[0]);
    assert.ok(nodes[1].includes('hold.create') && nodes[1].includes('simulate'), nodes[1]);
    assert.ok(nodes[2].includes('4001: hold expired'), nodes[2]);
    assert.ok(nodes[3].includes('account.freeze') && nodes[3].includes('reject') && nodes[3].includes('-32601: Method not found'), nodes[3]);
    assert.ok(nodes[4].includes('hold.release') && nodes[4].includes('알림'), nodes[4]);
    assert.ok(r.textOf(r.query('.rpc-root')).includes('배치 요소 5개'));
    const elements = R[ev(`?batchId=${encodeURIComponent(BATCH)}&limit=500`)].items;
    assert.ok(r.requests.some((q) => q.url.includes(`batchId=${encodeURIComponent(BATCH)}`)));

    // Element link -> the element event; its "open the batch" link -> back to the batch tree.
    const capture = elements.find((e) => e.operationKey === 'hold.capture');
    const node = r.queryAll('.rpc-node').find((li) => li.getAttribute('data-event-id') === capture._id);
    await r.click(node.querySelector('.rpc-open'));
    await r.waitFor(() => r.queryAll('.logs-drawer dd').some((dd) => r.textOf(dd) === capture._id));
    assert.equal(activeTab(r), '개요');
    const ov = r.textOf(drawer(r));
    assert.ok(ov.includes('4001: hold expired'), ov);
    const back = r.queryAll('.logs-drawer .logs-rel').find((b) => r.textOf(b).includes('소속 배치 보기'));
    assert.ok(back, 'link back to the batch');
    await r.click(back);
    await r.waitFor(() => r.queryAll('.rpc-node').length === 5 && activeTab(r) === '배치 요소');

    // "Show in the table" filters the list by batchId.
    const inTable = r.byText('요소를 표에서 보기', 'button');
    await r.click(inTable);
    await r.waitFor(() => r.queryAll('.logs-row').length === 5 && !drawer(r));
    assert.ok(r.textOf(r.query('.logs-chips')).includes(BATCH));
    assert.ok(r.window.location.hash.includes(`batchId=${BATCH}`));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('WebSocket connection: ordered message timeline, direction colours, decision and transform badges, closed state', async () => {
  const driver = CONNS['/v1/driver'];
  const msgs = R[ev(`?connectionId=${encodeURIComponent(driver)}&limit=500`)].items.filter((e) => e.kind === 'ws-message').sort(byTsId);
  const r = await render();
  try {
    await openRow(r, driver);
    await r.waitFor(() => r.queryAll('.tl-row').length === msgs.length);
    assert.equal(activeTab(r), '메시지 타임라인');
    const rows = r.queryAll('.tl-row');
    assert.deepEqual(rows.map((el) => el.getAttribute('data-event-id')), msgs.map((m) => m._id), 'oldest first');
    rows.forEach((el, i) => {
      const dir = msgs[i].request.wsDirection;
      assert.ok(el.classList.contains(`tl-row-${dir}`), `row ${i} direction class`);
      assert.ok(el.querySelector(`.tl-dir-${dir}`), `row ${i} direction badge`);
      assert.ok(r.textOf(el).includes(msgs[i].request.wsMessage));
      assert.ok(r.textOf(el).includes(msgs[i].decision));
    });
    const loc = msgs.find((m) => m.request.wsMessage === 'locationUpdate');
    const locRow = rows.find((el) => el.getAttribute('data-event-id') === loc._id);
    assert.equal(r.textOf(locRow.querySelector('.tl-badge-tf')), `변환 ${loc.transform.length}`);
    assert.ok(r.textOf(locRow).includes('C → S'));
    assert.ok(rows.some((el) => r.textOf(el).includes('S → C')));
    const head = r.textOf(r.query('.tl-head'));
    assert.ok(head.includes('닫힘') && head.includes('4001 client bye'), head);
    assert.ok(r.query('.tl-state-closed'));

    // Message -> its event (link back to the connection) -> decision tab with the transform list.
    await r.click(locRow);
    await r.waitFor(() => r.queryAll('.logs-drawer dd').some((dd) => r.textOf(dd) === loc._id));
    assert.ok(r.queryAll('.logs-drawer .logs-rel').some((b) => r.textOf(b).includes('소속 연결 보기')));
    await r.click(tabButton(r, '판정'));
    await r.waitFor(() => r.queryAll('.tf-row').length === loc.transform.length);
    const tf = r.queryAll('.tf-row').map((tr) => [...tr.querySelectorAll('td')].map((td) => r.textOf(td)));
    assert.ok(tf.some(([p, a, from]) => p === 'headingDeg' && a === 'removed' && from === '92.5'), JSON.stringify(tf));
    assert.ok(tf.some(([p, a, from, to]) => p === 'position.accuracyM' && a === 'coerced' && from === '12.7' && to === '13'), JSON.stringify(tf));
    assert.ok(tf.some(([p, a, from, to]) => p === 'speedKmh' && a === 'copied' && from === '' && to === ''));
    const plans = r.requests.filter((q) => q.url.includes('/services/fleet-gw/plan'));
    assert.ok(plans.length >= 1, 'plan operation lookup');

    const toConn = r.queryAll('.logs-drawer .logs-rel').find((b) => r.textOf(b).includes('소속 연결 보기'));
    await r.click(toConn);
    await r.waitFor(() => r.queryAll('.tl-row').length === msgs.length && activeTab(r) === '메시지 타임라인');
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('WebSocket: open connection state, synthesized channel, transforms of Target pushes', async () => {
  const r = await render();
  try {
    const open = CONNS['/v1/connection'];
    await openRow(r, open);
    await r.waitFor(() => r.query('.tl-state-open') && r.queryAll('.tl-row').length > 0);
    const head = r.textOf(r.query('.tl-head'));
    assert.ok(head.includes('열림') && !head.includes('닫힘'), head);
    assert.equal(r.query('.tl-end'), null, 'no close line while open');

    // Synthesized channel: every message 'simulate'.
    const notes = CONNS['/v1/notifications'];
    const msgs = R[ev(`?connectionId=${encodeURIComponent(notes)}&limit=500`)].items.filter((e) => e.kind === 'ws-message');
    await r.click(r.query('.drawer-head button'));
    await openRow(r, notes);
    await r.waitFor(() => r.queryAll('.tl-row').length === msgs.length);
    assert.ok(r.queryAll('.tl-row').every((el) => el.querySelector('.pill-simulate')));
    assert.ok(r.textOf(r.query('.tl-head')).includes('1000 done'));

    // Trips: the coerced Target push (enumMap) shows its transform list in the decision tab.
    await r.click(r.query('.drawer-head button'));
    const pushEv = LIST.items.find((e) => e.operationKey === '/trips/{tripId} › tripStatusChanged');
    await openRow(r, pushEv._id);
    await r.click(tabButton(r, '판정'));
    await r.waitFor(() => r.queryAll('.tf-row').length === pushEv.transform.length);
    const rows = r.queryAll('.tf-row').map((tr) => r.textOf(tr));
    assert.ok(rows.some((s) => s.includes('status') && s.includes('coerced') && s.includes('"waiting"') && s.includes('"driver_arrived"')), JSON.stringify(rows));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('connection messages in the table (connectionId filter) and English at a narrow width', async () => {
  const driver = CONNS['/v1/driver'];
  const filtered = R[ev(`?connectionId=${encodeURIComponent(driver)}&limit=100`)].items;
  const r = await render({ lang: 'en', width: 390, height: 844 });
  try {
    await openRow(r, driver);
    await r.waitFor(() => r.queryAll('.tl-row').length > 0);
    assert.equal(activeTab(r), 'Message timeline');
    assert.ok(r.textOf(r.query('.tl-legend')).includes('client → server'));
    assert.ok(r.textOf(r.query('.tl-head')).includes('closed'));
    await r.click(r.byText('Show messages in the table', 'button'));
    await r.waitFor(() => r.queryAll('.logs-row').length === filtered.length && !drawer(r));
    assert.ok(r.queryAll('.logs-row').every((row) => filtered.some((e) => e._id === row.getAttribute('data-event-id'))));
    assert.ok(r.textOf(r.query('.logs-chips')).includes('WS connection'));
    // Clearing the chip goes back to the full list.
    await r.click(r.query('.logs-chip-x'));
    await r.waitFor(() => r.queryAll('.logs-row').length === LIST.items.length && !r.query('.logs-chips'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
