// ConformancePage render tests for load reports (docs/m4-contracts.md §G): iterations, rps, error rate, decisions,
// per-step p50/p95/p99, live load.progress frames from the run stream and the stop button. The responses and frames
// are the real ones recorded by record-load-m4.mjs (real scenarios service + router, real driver runLoad).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const rec = loadFixture('load-m4');
const R = rec.responses;
const RUN = rec._recorded.runId;
const OK = rec._recorded.passed;
const STOPPED = rec._recorded.stopped;
const FAILED = rec._recorded.failed;
const P = `/api/sim/runs/${RUN}/scenarios`;
const get = (id, suffix = '') => R[`GET ${P}/${id}${suffix}`];
const page = (id, opts = {}) => renderPage('pages/ConformancePage.jsx', {
  props: { runId: RUN, reportId: id }, hash: `#/runs/${RUN}/conformance/${id}`, ...opts,
});
const fmt = (n, d = 0) => n.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
const cardText = (r, testid) => r.textOf(r.query(`[data-testid=${testid}]`));

test('finished load report: iterations, rps, error rate, decisions and per-step percentiles', async () => {
  const rep = get(OK).body;
  const r = await page(OK, { fetch: fixtureFetch({ [`GET ${P}/${OK}`]: get(OK) }) });
  try {
    await r.waitFor(() => r.query('[data-testid=load-report]'));
    assert.ok(r.text().includes('부하 테스트'));
    assert.ok(cardText(r, 'load-iterations').includes(fmt(rep.load.iterations)));
    assert.ok(cardText(r, 'load-requests').includes(fmt(rep.load.requests)));
    assert.ok(cardText(r, 'load-rps').includes(fmt(rep.load.requests / (rep.load.durationMs / 1000), 1)));
    assert.ok(cardText(r, 'load-errors').includes('0'));
    assert.ok(cardText(r, 'load-error-rate').includes('0.0%'), cardText(r, 'load-error-rate'));
    for (const [name, count] of Object.entries(rep.load.decisions)) {
      const el = r.query(`[data-decision=${name}]`);
      assert.ok(el && r.textOf(el).includes(fmt(count)), name);
    }
    const rows = r.queryAll('[data-testid=load-step]');
    assert.equal(rows.length, rep.load.steps.length);
    rep.load.steps.forEach((s, i) => {
      const t = r.textOf(rows[i]);
      assert.ok(t.includes(s.operation), t);
      for (const col of ['p50', 'p95', 'p99']) assert.equal(r.textOf(rows[i].querySelector(`[data-col=${col}]`)), fmt(s[col], 2));
    });
    // finished: no live panel, no stop button, no progress stream
    assert.ok(!r.query('[data-testid=load-live]') && !r.query('[data-testid=load-stop]'));
    assert.equal(r.sse(RUN).sources.length, 0);
    assert.ok(!r.text().includes('중지됨'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('failed load report shows errors and the error rate', async () => {
  const rep = get(FAILED).body;
  const r = await page(FAILED, { fetch: fixtureFetch({ [`GET ${P}/${FAILED}`]: get(FAILED) }) });
  try {
    await r.waitFor(() => r.query('[data-testid=load-report]'));
    assert.ok(cardText(r, 'load-errors').includes(fmt(rep.load.errors)));
    const executions = rep.load.steps.reduce((n, s) => n + s.count, 0);
    assert.ok(cardText(r, 'load-error-rate').includes(`${fmt((rep.load.errors / executions) * 100, 1)}%`), cardText(r, 'load-error-rate'));
    assert.ok(r.text().includes('실패'));
    const bad = r.queryAll('[data-testid=load-step]').filter((row) => row.querySelector('td.ld-neg'));
    assert.ok(bad.length >= 1);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('stopped load report is marked as stopped', async () => {
  const r = await page(STOPPED, { fetch: fixtureFetch({ [`GET ${P}/${STOPPED}`]: get(STOPPED) }) });
  try {
    await r.waitFor(() => r.query('[data-testid=load-report]'));
    assert.ok(r.text().includes('중지됨'));
    assert.ok(!r.query('[data-testid=load-stop]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('running load report: live load.progress frames and the stop button', async () => {
  const running = get(STOPPED, '#running');
  const frames = rec.progress[STOPPED];
  const posts = [];
  let stopped = false;
  const fetch = fixtureFetch({
    [`GET ${P}/${STOPPED}`]: () => (stopped ? get(STOPPED) : running),
    [`POST ${P}/${STOPPED}/stop`]: (req) => {
      posts.push(req.path);
      stopped = true;
      return R[`POST ${P}/${STOPPED}/stop`];
    },
  });
  const r = await page(STOPPED, { fetch });
  try {
    await r.waitFor(() => r.query('[data-testid=load-live]'));
    // progress carried by the GET response
    assert.ok(cardText(r, 'load-iterations').includes(fmt(running.body.progress.iterations)));
    assert.ok(cardText(r, 'load-rps').includes(fmt(running.body.progress.rps, 1)));
    assert.ok(r.text().includes('실행 중'));
    // a newer frame from the run stream updates the numbers
    const frame = frames[frames.length - 1];
    assert.ok(frame.elapsedMs > running.body.progress.elapsedMs);
    await r.sse(RUN).emit('load.progress', frame);
    await r.waitFor(() => cardText(r, 'load-iterations').includes(fmt(frame.iterations)));
    assert.ok(cardText(r, 'load-requests').includes(fmt(frame.requests)));
    assert.ok(cardText(r, 'load-rps').includes(fmt(frame.rps, 1)));
    assert.ok(r.query('[role=progressbar]'));
    // frames of another report are ignored
    await r.sse(RUN).emit('load.progress', { ...clone(frame), reportId: 'sc-other', iterations: 99999 });
    assert.ok(!cardText(r, 'load-iterations').includes('99,999') && !cardText(r, 'load-iterations').includes('99999'));
    // stop
    const stop = r.query('[data-testid=load-stop]');
    assert.equal(r.textOf(stop), '중지');
    await r.click(stop);
    await r.waitFor(() => r.query('[data-testid=load-stop-requested]'));
    assert.deepEqual(posts, [`/api/sim/runs/${RUN}/scenarios/${STOPPED}/stop`]);
    assert.ok(r.query('[data-testid=load-stop]').disabled);
    // scenario.finished frame (recorded) makes the page load the final report
    await r.sse(RUN).emit('scenario.finished', rec.finished[STOPPED]);
    await r.waitFor(() => !r.query('[data-testid=load-live]') && r.query('[data-testid=load-steps]'));
    assert.ok(r.text().includes('중지됨'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('stop failure is shown and the button is usable again', async () => {
  const running = get(STOPPED, '#running');
  const fetch = fixtureFetch({
    [`GET ${P}/${STOPPED}`]: running,
    [`POST ${P}/${STOPPED}/stop`]: { status: 409, body: { error: `load test ${STOPPED} is not running`, code: 'scenario-not-running' } },
  });
  const r = await page(STOPPED, { fetch });
  try {
    await r.waitFor(() => r.query('[data-testid=load-stop]'));
    await r.click(r.query('[data-testid=load-stop]'));
    await r.waitFor(() => r.query('[role=alert]'));
    assert.ok(r.textOf(r.query('[role=alert]')).includes('scenario-not-running'));
    assert.ok(!r.query('[data-testid=load-stop]').disabled);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('load report in English and on a narrow viewport', async () => {
  const r = await page(OK, { fetch: fixtureFetch({ [`GET ${P}/${OK}`]: get(OK) }), width: 400, height: 800, lang: 'en' });
  try {
    await r.waitFor(() => r.query('[data-testid=load-report]'));
    assert.ok(r.query('[data-testid=load-steps]'));
    assert.ok(r.text().includes('Load test') && r.text().includes('Latency per step'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
