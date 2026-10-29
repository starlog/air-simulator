// ReadinessPage render test against the real readiness/catalog responses recorded by record-readiness.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const rec = loadFixture('readiness');
const baselines = loadFixture('baselines');
const R = rec.responses;
const BASELINE = rec._recorded.baseline;
const MULTI = rec._recorded.multiBaseline;
const STORE_ID = rec._recorded.storeProtocolId;
const main = R[`GET /api/sim/readiness?baseline=${BASELINE}`].body;

/** Fixture map: every recorded response, plus the recorded baselines list (with the multi-protocol baseline added). */
function fixtures() {
  const list = clone(baselines.body);
  list.items.push({ ...clone(list.items[0]), name: MULTI });
  const map = { 'GET /api/sim/baselines': list };
  for (const [key, v] of Object.entries(R)) map[key] = v;
  // The wallet protocol's versions are requested once the multi baseline lists it as a candidate only; harmless otherwise.
  return fixtureFetch(map);
}

const select = (r, label) => r.query(`select[aria-label="${label}"]`);
const cellBtn = (r, op, svc) => r.queryAll('button.rd-cell').find((b) => b.title.startsWith(`${op} / ${svc}:`));

test('ReadinessPage: no data for the default baseline, then the matrix of a picked baseline', async () => {
  const r = await renderPage('pages/ReadinessPage.jsx', { hash: '#/readiness', fetch: fixtures() });
  try {
    await r.waitFor(() => /데이터가 없습니다/.test(r.text()));
    const bsel = select(r, 'Baseline');
    await r.waitFor(() => [...bsel.options].some((o) => o.value === BASELINE));
    await r.type(bsel, BASELINE);
    await r.waitFor(() => r.query('[role=table]'));

    // Pickers are filled from the catalog API and reflect the response.
    await r.waitFor(() => [...select(r, '버전').options].some((o) => o.value === '1.1.0'));
    assert.equal(select(r, '프로토콜').value, STORE_ID);
    assert.equal(select(r, '버전').value, main.protocol.version);
    assert.ok([...select(r, '프로토콜').options].some((o) => o.textContent === main.protocol.name));

    // Progress bar and legend.
    const prog = r.textOf(r.query('[data-testid=rd-progress]'));
    assert.ok(prog.includes(`${main.progress.verified} / ${main.progress.total}`), prog);
    assert.equal(r.query('[role=progressbar]').getAttribute('aria-valuenow'), String(main.progress.verified));
    const legend = r.textOf(r.query('.rd-legend'));
    for (const s of ['검증됨', '미검증', '재정의됨', '선언 대기', '시뮬레이션', '실패']) assert.ok(legend.includes(s), legend);

    // Matrix: header lists the modules, rows are operations; cell states carry the state classes.
    const head = r.textOf(r.query('.rd-head'));
    for (const m of main.modules) assert.ok(head.includes(m), head);
    const first = main.cells[0];
    const firstBtn = await r.waitFor(() => cellBtn(r, first.operation, first.serviceId));
    assert.equal(firstBtn.dataset.state, first.state);
    const verifiedCell = main.cells.find((c) => c.state === 'verified');
    const failedCell = main.cells.find((c) => c.state === 'failed');
    assert.ok(verifiedCell && failedCell, 'recording has a verified and a failed cell');
    assert.equal(cellBtn(r, verifiedCell.operation, verifiedCell.serviceId).dataset.state, 'verified');
    assert.equal(cellBtn(r, failedCell.operation, failedCell.serviceId).dataset.state, 'failed');

    // Cell details: release version, image id, evidence links to the run and the conformance report.
    await r.click(cellBtn(r, verifiedCell.operation, verifiedCell.serviceId));
    const det = r.textOf(await r.waitFor(() => r.query('[data-testid=rd-details]')));
    assert.ok(det.includes(verifiedCell.releaseVersion) && det.includes(verifiedCell.imageId), det);
    const runLink = r.query(`[data-testid=rd-details] a[href="#/runs/${verifiedCell.evidence.runId}"]`);
    assert.ok(runLink, 'run evidence link');
    assert.ok(r.query(`[data-testid=rd-details] a[href="#/runs/${verifiedCell.evidence.runId}/conformance/${verifiedCell.evidence.reportId}"]`), 'report link');
    assert.ok(r.query('[data-testid=rd-details] a[href="#/images"]'), 'image link');

    // Remaining list shows the open (operation, module) pairs and selecting one shows its details.
    const rem = main.remaining.find((x) => x.serviceId);
    const remBtn = await r.waitFor(() => r.queryAll('.rd-rem').find((b) => r.textOf(b).includes(rem.operation)));
    assert.ok(r.textOf(remBtn).includes(rem.serviceId));
    assert.ok(r.text().includes(`(${main.remaining.length})`));

    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ReadinessPage: protocol-required response offers the candidates; picking one loads the matrix; version switch', async () => {
  const r = await renderPage('pages/ReadinessPage.jsx', { hash: '#/readiness', fetch: fixtures() });
  try {
    const bsel = select(r, 'Baseline');
    await r.waitFor(() => [...bsel.options].some((o) => o.value === MULTI));
    await r.type(bsel, MULTI);
    const alert = await r.waitFor(() => r.query('[role=alert]'));
    const cands = R[`GET /api/sim/readiness?baseline=${MULTI}`].body.candidates;
    for (const c of cands) assert.ok(r.textOf(alert).includes(c.name), r.textOf(alert));
    const storeName = cands.find((c) => c.id === STORE_ID).name;
    await r.click(r.byText(storeName, 'button'));
    await r.waitFor(() => r.query('[role=table]'));
    assert.equal(select(r, '프로토콜').value, STORE_ID);

    // Switching to a version that has recordings only in another baseline is a 404 for this one; use the main baseline.
    await r.type(bsel, BASELINE);
    await r.waitFor(() => r.query('[role=table]') && r.textOf(r.query('[data-testid=rd-progress]')));
    await r.waitFor(() => [...select(r, '버전').options].some((o) => o.value === '1.1.0'));
    await r.type(select(r, '버전'), '1.1.0');
    const v11 = R[`GET /api/sim/readiness?baseline=${BASELINE}&protocol=${STORE_ID}&version=1.1.0`].body;
    await r.waitFor(() => r.textOf(r.query('[data-testid=rd-progress]')).includes(`/ ${v11.progress.total}`));
    assert.ok(r.queryAll('.rd-op').some((e) => r.textOf(e) === 'DELETE /products/{productId}'), 'operation of version 1.1.0');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ReadinessPage: English strings and narrow layout renders without errors', async () => {
  const r = await renderPage('pages/ReadinessPage.jsx', { hash: '#/readiness', lang: 'en', fetch: fixtures() });
  try {
    await r.waitFor(() => /No readiness data/.test(r.text()));
    await r.type(select(r, 'Baseline'), BASELINE);
    await r.waitFor(() => r.query('[role=table]'));
    assert.ok(r.text().includes('Operation x module matrix') && r.text().includes('Verified'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
