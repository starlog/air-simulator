// ServicePage render test against recorded server responses: metadata sources, runtime metadata check
// (mismatch box), coverage table (sort/filter, REST / JSON-RPC / WebSocket keys) and open connections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';
// The real verifier diff and the real proxy capture (events as the proxy emits them).
import { metadataDiff } from '../../server/runs/meta-verify.js';
import { createCapture } from '../../../proxy/src/capture.js';

const run = loadFixture('run');
const coverage = loadFixture('run-coverage');
const planFx = loadFixture('service-plan');
const eventsOpenFx = loadFixture('events-open');
const RUN_ID = run.body.runId;
const SID = 'store-api';
const base = `/api/sim/runs/${RUN_ID}`;
assert.deepEqual(eventsOpenFx.body.items, [], 'recorded open-events fixture is empty (no live connections)');

const recordedSvc = run.body.services.find((s) => s.serviceId === SID);

/** Service document as the verifier leaves it after a mismatch (fields computed by the real metadataDiff). */
const runtimeDoc = {
  schema: 'air-meta/v1',
  serverName: 'store-api',
  releaseVersion: '3.5.0',
  protocols: [{ name: 'Online Store API', version: '1.1.0', port: 8080 }],
};
const fields = metadataDiff(recordedSvc.metadata, runtimeDoc);
assert.ok(fields.length >= 2, JSON.stringify(fields));
function mismatchRun() {
  const r = clone(run);
  const svc = r.body.services.find((s) => s.serviceId === SID);
  svc.planRevision = 2;
  svc.runtimeMetadata = runtimeDoc;
  svc.runtimeMetadataAt = '2026-10-29T11:30:00.000Z';
  svc.runtimeMetadataSources = { serverName: 'endpoint', releaseVersion: 'endpoint', protocols: 'endpoint' };
  svc.metadata.sources.serverName = 'label-oci';
  svc.metadata.unverified = true;
  svc.metadataMismatch = { fields, action: 'recompiled', planRevision: 2 };
  return r;
}

// Extra coverage rows copied from a recorded row (shape kept): JSON-RPC method and WS message keys.
const WS_PROTO = 'ws-protocol-id';
const RPC_PROTO = 'rpc-protocol-id';
const baseRow = coverage.body.items.find((i) => i.calls > 0);
const wsRow = { ...clone(baseRow), protocolId: WS_PROTO, operationKey: '/trips/{tripId} › etaUpdated', classification: 'added', decision: 'simulate', calls: 7, errorRate: 0.25 };
const rpcRow = { ...clone(baseRow), protocolId: RPC_PROTO, operationKey: 'account.get', classification: 'unchanged', decision: 'bypass', calls: 3 };
const cov = { ...coverage.body, items: [...clone(coverage.body.items), wsRow, rpcRow] };
const plan = clone(planFx.body);
const proto = plan.protocols[0];
plan.protocols.push({ ...clone(proto), protocolId: WS_PROTO, name: 'Trip Feed', type: 'websocket', operations: [{ ...clone(proto.operations[0]), key: wsRow.operationKey, kind: 'message', direction: 'server' }] });
plan.protocols.push({ ...clone(proto), protocolId: RPC_PROTO, name: 'Wallet Ledger RPC', type: 'jsonrpc', operations: [{ ...clone(proto.operations[0]), key: 'account.get', kind: 'method' }] });

// Open connection events produced by the real proxy capture, serialized like the API returns them.
function openEvents() {
  const cap = createCapture(clone(planFx.body));
  const ws = cap.openConnection({ direction: 'ingress', peer: { from: 'store-web', to: SID }, request: { path: '/trips/t-1', headers: {} } });
  const wsEvent = ws.openEvent();
  wsEvent.ws.messagesIn = 4;
  wsEvent.ws.messagesOut = 9;
  const tcp = cap.tcpOpen({ direction: 'egress', peer: { from: SID, to: 'store-db' }, operationKey: ':27017' });
  tcp.addBytes(120, 3400);
  return clone({ items: [wsEvent, tcp.opened()], nextCursor: null });
}

function fixtures({ svcRun = run, events = eventsOpenFx.body, record } = {}) {
  return fixtureFetch({
    [`GET ${base}`]: () => svcRun,
    [`GET ${base}/coverage`]: { body: cov },
    [`GET ${base}/services/${SID}/plan`]: { body: plan },
    [`GET ${base}/events?*`]: (req) => {
      record?.push(req.query.toString());
      return { body: events };
    },
  });
}

const open = (r) => r.sse(RUN_ID);
const rowsOf = (r) => r.queryAll('.cov-row').map((el) => r.textOf(el.querySelector('span')));
const tabBtn = (r, label) => r.byText(label, '[role=tab], button');

test('ServicePage: overview shows metadata sources, resolution basis and plan revision (recorded run)', async () => {
  const r = await renderPage('pages/ServicePage.jsx', { hash: `#/runs/${RUN_ID}/services/${SID}`, props: { runId: RUN_ID, serviceId: SID }, fetch: fixtures() });
  try {
    await r.waitFor(() => r.text().includes('S / T 결정'));
    assert.ok(r.queryAll('.badge-src').some((b) => r.textOf(b) === 'label'), 'label source badge');
    assert.ok(r.text().includes('compat:0'), 'S resolution basis');
    assert.ok(r.text().includes('1.1.0') && r.text().includes('2.0.0'));
    assert.ok(r.text().includes(recordedSvc.image.ref));
    assert.equal(r.query('.mismatch-box'), null);
    await r.waitFor(() => r.text().includes('열린 연결이 없습니다'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ServicePage: metadata mismatch warning box with prepared vs runtime values, unverified and source badges', async () => {
  const r = await renderPage('pages/ServicePage.jsx', { props: { runId: RUN_ID, serviceId: SID }, fetch: fixtures({ svcRun: mismatchRun() }) });
  try {
    const box = await r.waitFor(() => r.query('.mismatch-box'));
    const text = r.textOf(box);
    for (const f of fields) {
      assert.ok(text.includes(f.field), f.field);
      assert.ok(text.includes(String(f.runtime)), `runtime ${f.runtime}`);
    }
    assert.ok(text.includes('3.5.0') && text.includes('(리비전 2)'));
    assert.ok(r.queryAll('.badge-warn').some((b) => r.textOf(b) === '미검증'));
    assert.ok(r.queryAll('.badge-src').some((b) => r.textOf(b) === 'label-oci'));
    assert.ok(r.text().includes('Plan 리비전'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ServicePage: runtimeMetadataError is shown', async () => {
  const withErr = clone(run);
  withErr.body.services.find((s) => s.serviceId === SID).runtimeMetadataError = 'metadata-invalid: bad';
  const r = await renderPage('pages/ServicePage.jsx', { props: { runId: RUN_ID, serviceId: SID }, fetch: fixtures({ svcRun: withErr }) });
  try {
    await r.waitFor(() => r.text().includes('metadata-invalid: bad'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ServicePage: coverage table sorts and filters REST, JSON-RPC and WebSocket keys', async () => {
  const r = await renderPage('pages/ServicePage.jsx', { props: { runId: RUN_ID, serviceId: SID }, fetch: fixtures() });
  try {
    await r.waitFor(() => r.text().includes('S / T 결정'));
    await r.click(tabBtn(r, '커버리지'));
    await r.waitFor(() => rowsOf(r).length >= 10 && r.text().includes('Trip Feed'));
    const keys = rowsOf(r).join('|');
    assert.ok(keys.includes('GET /products/{productId}'));
    assert.ok(keys.includes('account.get'));
    const wsEl = r.queryAll('.cov-row').find((el) => r.textOf(el).includes('etaUpdated'));
    assert.ok(r.textOf(wsEl).includes('server'), 'direction shown for WS');
    assert.ok(r.textOf(wsEl).includes('/trips/{tripId} › etaUpdated'));
    assert.ok(r.text().includes('Wallet Ledger RPC'));

    // Sort by calls: header toggles asc, then desc.
    const th = (label) => r.queryAll('.gh button').find((b) => r.textOf(b).startsWith(label));
    await r.click(th('호출'));
    const callsOf = () => r.queryAll('.cov-row').map((el) => Number(r.textOf(el.querySelectorAll(':scope > span')[6])));
    await r.waitFor(() => r.text().includes('호출 ▲'));
    let c = callsOf();
    assert.deepEqual(c, [...c].sort((a, b) => a - b));
    await r.click(th('호출'));
    await r.waitFor(() => r.text().includes('호출 ▼'));
    c = callsOf();
    assert.deepEqual(c, [...c].sort((a, b) => b - a));

    // Filters: decision select, classification select, text.
    const [decSel, clsSel] = r.queryAll('select');
    await r.type(decSel, 'bypass');
    await r.waitFor(() => r.queryAll('.cov-row').length > 0 && r.queryAll('.cov-row').every((el) => r.textOf(el).includes('bypass')));
    await r.type(decSel, '');
    await r.type(clsSel, 'added');
    await r.waitFor(() => rowsOf(r).join('|').includes('etaUpdated'));
    assert.ok(r.queryAll('.cov-row').every((el) => r.textOf(el.querySelectorAll(':scope > span')[2]) === 'added'));
    await r.type(clsSel, '');
    await r.type(r.query('input.dash-input'), 'account.');
    await r.waitFor(() => rowsOf(r).length === 1 && rowsOf(r)[0].includes('account.get'));
    await r.type(r.query('input.dash-input'), 'etaUpdated');
    await r.waitFor(() => rowsOf(r).length === 1 && rowsOf(r)[0].includes('etaUpdated'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ServicePage: open connections listed and refreshed on SSE event.sample (narrow width)', async () => {
  let events = eventsOpenFx.body;
  const queries = [];
  const f = fixtureFetch({
    [`GET ${base}`]: run,
    [`GET ${base}/coverage`]: { body: cov },
    [`GET ${base}/events?*`]: (req) => {
      queries.push(req.query.toString());
      return { body: events };
    },
  });
  const r = await renderPage('pages/ServicePage.jsx', { width: 420, props: { runId: RUN_ID, serviceId: SID }, fetch: f });
  try {
    await r.waitFor(() => r.text().includes('열린 연결이 없습니다'));
    assert.ok(queries.every((q) => q.includes(`serviceId=${SID}`) && q.includes('phase=open')), queries.join());
    events = openEvents();
    await open(r).emit('event.sample', { serviceId: 'other', kind: 'ws-connection' });
    await r.flush(700);
    assert.ok(r.text().includes('열린 연결이 없습니다'), 'other service ignored');
    await open(r).emit('event.sample', { serviceId: SID, kind: 'ws-connection' });
    const table = await r.waitFor(() => r.query('table.open-connections'));
    const text = r.textOf(table);
    assert.ok(text.includes('store-web') && text.includes('/trips/t-1'), text);
    assert.ok(text.includes('4 ↓ / 9 ↑'), text);
    assert.ok(text.includes('120 B') && text.includes('3400 B'), text);
    assert.equal(r.queryAll('table.open-connections tbody tr').length, 2);
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
