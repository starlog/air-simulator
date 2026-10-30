// Render tests for the dashboard card widgets against recorded metrics rows (run-metrics-ops / run-metrics-peers).
// JSON-RPC and WebSocket rows are derived by copying a recorded row and changing operationKey / statusClass.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, loadFixture, renderComponent } from './harness.js';
import { statusClass } from '../../../shared/src/events.js';

const ops = loadFixture('run-metrics-ops').body.series;
const peers = loadFixture('run-metrics-peers').body.series;
const SERVICE = 'store-api';
const apiOps = ops.filter((r) => r.group.serviceId === SERVICE);
const apiPeers = peers.filter((r) => r.group.serviceId === SERVICE);
const webPeers = peers.filter((r) => r.group.serviceId === 'store-web');

/** Copy of a recorded row with another operationKey / statusClass / counts. */
function derive(row, { operationKey, statusClass, count, errors, p95 } = {}) {
  const r = clone(row);
  if (operationKey !== undefined) r.group.operationKey = operationKey;
  if (statusClass !== undefined) r.group.statusClass = statusClass;
  if (count !== undefined) r.count = count;
  if (errors !== undefined) r.errors = errors;
  if (p95 !== undefined) r.p95 = p95;
  return r;
}
const base = apiOps[0];
const rpcRows = [
  derive(base, { operationKey: 'account.get', statusClass: 'ok', count: 40, p95: 12 }),
  derive(base, { operationKey: 'account.get', statusClass: 'rpc-error', count: 10, errors: 10, p95: 30 }),
  derive(base, { operationKey: 'ledger.transfer', statusClass: 'ok', count: 1500, p95: 80 }),
];
const wsRows = [
  derive(base, { operationKey: '/trips/{tripId} › etaUpdated', statusClass: 'ok', count: 50 }),
  derive(base, { operationKey: '/trips/{tripId} › subscribe', statusClass: 'ok', count: 5, errors: 1 }),
  // Closed ws-connection rows carry the statusClass the proxy metrics compute (shared statusClass).
  derive(base, { operationKey: '/trips/{tripId}', statusClass: statusClass({ kind: 'ws-connection', ws: { closeCode: 1000 } }), count: 2, errors: 0 }),
  derive(base, { operationKey: '/trips/{tripId}', statusClass: statusClass({ kind: 'ws-connection', ws: { closeCode: 1006 } }), count: 1, errors: 1 }),
  // Message rows of other kinds must not be counted as connections.
  derive(base, { operationKey: '/trips/{tripId}', statusClass: '2xx', count: 9 }),
];

async function show(props) {
  const r = await renderComponent('components/widgets.jsx', 'Widget', { serviceId: SERVICE, ...props });
  return r;
}
async function check(props, fn) {
  const r = await show(props);
  try {
    await r.waitFor(() => r.query('.wg'));
    await fn(r, r.text());
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
}

test('statusCodes: status class bars with counts', async () => {
  await check({ type: 'statusCodes', data: { ops: apiOps, peers: apiPeers } }, (r, text) => {
    assert.equal(r.queryAll('.wg-bar-row').length, 2);
    assert.match(text, /2xx/);
    assert.match(text, /4xx/);
    assert.match(text, /합계 4/);
  });
});

test('topOperations: calls, p95 and error rate per operation', async () => {
  await check({ type: 'topOperations', data: { ops: apiOps } }, (r, text) => {
    assert.match(text, /GET \/categories/);
    assert.match(text, /DELETE \/products\/\{productId\}/);
    assert.match(text, /48\.5 ms/);
    assert.match(text, /0%/);
  });
});

test('topPaths: passthrough paths from operationKey rows', async () => {
  const rows = [derive(base, { operationKey: 'GET /static/app.js', count: 7 }), ...apiOps];
  await check({ type: 'topPaths', data: { ops: rows } }, (r, text) => {
    assert.ok(r.queryAll('tbody tr').length >= 5);
    assert.match(text, /GET \/static\/app\.js/);
    assert.equal(r.queryAll('tbody tr')[0].querySelector('td').textContent, 'GET /static/app.js');
  });
});

test('decisionDonut: SVG donut and legend of decisions', async () => {
  await check({ type: 'decisionDonut', data: { ops: apiOps } }, (r, text) => {
    assert.ok(r.query('svg.wg-donut'));
    assert.equal(r.queryAll('svg path').length, 3);
    assert.match(text, /시뮬레이트/);
    assert.match(text, /바이패스/);
    assert.match(text, /거부/);
    assert.match(r.query('svg text').textContent, /^4$/);
  });
});

test('rpcMethods: calls, rpc-error rate and p95 per method', async () => {
  await check({ type: 'rpcMethods', data: { ops: [...apiOps, ...rpcRows] } }, (r, text) => {
    const rows = r.queryAll('tbody tr').map((tr) => tr.textContent);
    assert.equal(rows.length, 2, 'REST keys are not RPC methods');
    assert.match(rows[0], /ledger\.transfer1\.5k0%80 ms/);
    assert.match(rows[1], /account\.get5020%30 ms/);
    assert.doesNotMatch(text, /GET \/categories/);
  });
});

test('rpcErrors: ok vs rpc-error distribution', async () => {
  await check({ type: 'rpcErrors', data: { ops: rpcRows } }, (r, text) => {
    assert.ok(r.query('svg.wg-donut'));
    assert.match(r.query('svg text').textContent, /^0\.6%$/);
    assert.match(text, /RPC 오류/);
    assert.match(text, /정상/);
  });
});

test('wsConnections: live gauge and closed counts', async () => {
  const data = { ops: [...apiOps, ...wsRows], live: { serviceId: SERVICE, gauges: { wsConnections: 7 } } };
  await check({ type: 'wsConnections', data }, (r) => {
    assert.equal(r.query('.wg-gauge').textContent, '7');
    const vals = r.queryAll('.wg-stat-value').map((e) => e.textContent);
    assert.deepEqual(vals, ['7', '3', '1']);
    assert.match(r.text(), /\/trips\/\{tripId\}/);
  });
});

test('wsRates: messages per second and per peer/direction', async () => {
  const data = { ops: wsRows, peers: [...apiPeers, ...webPeers.filter((p) => p.group.direction === 'egress')], stepSeconds: 5 };
  await check({ type: 'wsRates', data }, (r, text) => {
    assert.match(text, /11\/초/); // 55 message rows in one 5 s bucket
  });
});

test('wsMessages: message type table', async () => {
  await check({ type: 'wsMessages', data: { ops: [...apiOps, ...wsRows] } }, (r, text) => {
    const rows = r.queryAll('tbody tr').map((tr) => tr.textContent);
    assert.equal(rows.length, 2);
    assert.match(rows[0], /^etaUpdated · \/trips\/\{tripId\}500%$/);
    assert.match(rows[1], /^subscribe · \/trips\/\{tripId\}520%$/);
    assert.doesNotMatch(text, /GET /);
  });
});

test('tcpConnections: connections and bytes per peer', async () => {
  await check({ type: 'tcpConnections', data: { peers: apiPeers } }, (r, text) => {
    assert.match(text, /store-web → store-api/);
    assert.match(text, /865 B/);
    assert.match(text, /13 B/);
  });
});

test('egressTargets: RPS and errors per egress peer', async () => {
  await check({ type: 'egressTargets', serviceId: 'store-web', data: { peers: webPeers, stepSeconds: 5 } }, (r, text) => {
    assert.equal(r.queryAll('tbody tr').length, 1);
    assert.match(text, /store-web → store-api/);
    assert.doesNotMatch(text, /host/);
  });
});

test('pinnedOperations: rows of params.operations (zero row for operations without traffic)', async () => {
  const params = { operations: ['GET /categories', 'account.get'] };
  await check({ type: 'pinnedOperations', params, data: { ops: apiOps } }, (r) => {
    const rows = r.queryAll('tbody tr').map((tr) => tr.textContent);
    assert.equal(rows.length, 2);
    assert.match(rows[0], /GET \/categories148\.5 ms0%/);
    assert.match(rows[1], /account\.get0–0%/);
  });
});

test('empty states and unknown widget placeholder', async () => {
  for (const type of ['statusCodes', 'topOperations', 'topPaths', 'decisionDonut', 'rpcMethods', 'rpcErrors', 'wsConnections', 'wsRates', 'wsMessages', 'tcpConnections', 'egressTargets', 'pinnedOperations']) {
    await check({ type, data: { ops: [], peers: [], live: null, stepSeconds: 5 } }, (r) => {
      assert.ok(r.query('.wg-empty'), `${type} shows an empty state`);
    });
  }
  const r = await renderComponent('components/widgets.jsx', 'Widget', { type: 'nope', data: {} });
  try {
    await r.waitFor(() => r.query('.wg-unknown'));
    assert.match(r.text(), /알 수 없는 위젯: nope/);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
