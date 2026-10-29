// ConformancePage render tests: previous-report comparison and scenario reports, against the real responses
// recorded by record-conformance-m3.mjs (FR-8.22 P1, §S16).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, fixtureFetch, loadFixture, renderPage } from './harness.js';

const rec = loadFixture('conformance-m3');
const R = rec.responses;
const RUN = rec._recorded.runId;
const NEW = rec._recorded.newReport;
const OLD = rec._recorded.oldReport;
const OK = rec._recorded.scenarioOk;
const FAIL = rec._recorded.scenarioFail;
const P = `/api/sim/runs/${RUN}`;
const body = (key) => R[`GET ${P}/${key}`].body;
const fetchAll = () => fixtureFetch({ ...R });
const COMPARE = '이전 보고서와 비교';

test('conformance report: compare with the previous report of the same service', async () => {
  const r = await renderPage('pages/ConformancePage.jsx', {
    props: { runId: RUN, reportId: NEW }, hash: `#/runs/${RUN}/conformance/${NEW}`, fetch: fetchAll(),
  });
  try {
    await r.waitFor(() => r.query('.conf-row'));
    assert.ok(!r.query('[data-testid=conf-compare]'));
    await r.click(r.queryAll('button').find((b) => b.textContent.includes(COMPARE)));
    const cmp = await r.waitFor(() => r.query('[data-testid=conf-compare]'));
    assert.ok(r.textOf(cmp).includes(OLD), r.textOf(cmp));
    const prev = body(`conformance/${OLD}`);
    const cur = body(`conformance/${NEW}`);
    for (const s of ['passed', 'failed', 'inconclusive', 'skipped']) {
      const row = r.textOf(r.query(`[data-testid=conf-delta] [data-status=${s}]`));
      const diff = cur.summary[s] - prev.summary[s];
      assert.ok(row.includes(`${prev.summary[s]} → ${cur.summary[s]}`), row);
      assert.ok(row.includes(diff > 0 ? `+${diff}` : String(diff)), row);
    }
    const items = r.queryAll('[data-testid=conf-changes] li');
    const find = (op) => items.find((li) => li.querySelector('.op').textContent === op);
    const cat = r.textOf(find('GET /categories'));
    assert.ok(cat.includes('통과') && cat.includes('실패'), cat);
    assert.equal(find('GET /categories').dataset.kind, 'changed');
    assert.equal(find('POST /orders').dataset.kind, 'changed');
    assert.equal(find('GET /orders/{orderId}').dataset.kind, 'changed');
    assert.equal(find('GET /products').dataset.kind, 'added');
    assert.equal(find('POST /orders/{orderId}/payments'), undefined);
    assert.equal(items.length, 4);
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('conformance report without a previous report says so (oldest report)', async () => {
  const r = await renderPage('pages/ConformancePage.jsx', {
    props: { runId: RUN, reportId: OLD }, hash: `#/runs/${RUN}/conformance/${OLD}`, fetch: fetchAll(),
  });
  try {
    await r.waitFor(() => r.query('.conf-row'));
    await r.click(r.queryAll('button').find((b) => b.textContent.includes(COMPARE)));
    await r.waitFor(() => r.query('[data-testid=conf-compare-none]'));
    assert.ok(r.text().includes('이전 보고서가 없습니다'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('scenario report (passed): steps, captured values and expectations', async () => {
  const rep = body(`scenarios/${OK}`);
  const r = await renderPage('pages/ConformancePage.jsx', {
    props: { runId: RUN, reportId: OK }, hash: `#/runs/${RUN}/conformance/${OK}`, fetch: fetchAll(),
  });
  try {
    await r.waitFor(() => r.query('[data-testid=sc-step]'));
    const steps = r.queryAll('[data-testid=sc-step]');
    assert.equal(steps.length, rep.results.length);
    const t0 = r.textOf(steps[0]);
    assert.ok(t0.includes('POST /orders') && t0.includes('201'), t0);
    assert.ok(t0.includes(rep.results[0].captured.orderId), t0);
    assert.ok(t0.includes('캡처한 값') && t0.includes('기대값'), t0);
    assert.ok(steps[0].querySelector(`a[href="#/runs/${RUN}/traces/${rep.results[0].traceId}"]`));
    assert.ok(r.text().includes('시나리오 보고서') && r.text().includes(rep.scenario));
    assert.ok(!r.query('[data-testid=conf-compare]'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('scenario report (failed): violations and skipped step are shown', async () => {
  const rep = body(`scenarios/${FAIL}`);
  const r = await renderPage('pages/ConformancePage.jsx', {
    props: { runId: RUN, reportId: FAIL }, hash: `#/runs/${RUN}/conformance/${FAIL}`, fetch: fetchAll(),
  });
  try {
    await r.waitFor(() => r.query('[data-testid=sc-step]'));
    const steps = r.queryAll('[data-testid=sc-step]');
    assert.equal(steps.length, 3);
    const t1 = r.textOf(steps[1]);
    assert.ok(t1.includes('기대값 불일치'), t1);
    assert.ok(t1.includes(rep.results[1].violations[0].path) && t1.includes('awaiting_payment'), t1);
    assert.ok(t1.includes('shipped'), t1);
    assert.ok(r.textOf(steps[2]).includes('이전 단계 실패로 건너뜀'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('narrow viewport renders the scenario report', async () => {
  const r = await renderPage('pages/ConformancePage.jsx', {
    props: { runId: RUN, reportId: OK }, hash: `#/runs/${RUN}/conformance/${OK}`, fetch: fetchAll(), width: 400, height: 800,
  });
  try {
    await r.waitFor(() => r.query('[data-testid=sc-step]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
