// TracePage render test against the real trace responses recorded by record-trace.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, fixtureFetch, loadFixture, renderPage, UnmatchedRequestError } from './harness.js';

const rec = loadFixture('trace');
const R = rec.responses;
const RUN = rec._recorded.runId;
const FULL = rec._recorded.full;
const MISSING = rec._recorded.missing;
const full = R[`GET /api/sim/runs/${RUN}/traces/${FULL}`].body;
const missing = R[`GET /api/sim/runs/${RUN}/traces/${MISSING}`].body;

const fetchAll = () => fixtureFetch(Object.fromEntries(Object.entries(R)));
const rowOf = (r, id) => r.queryAll('.tr-row').find((x) => x.dataset.eventId === id);

test('TracePage: waterfall rows with depth, service, operation, decision, status, duration and event links', async () => {
  const r = await renderPage('pages/TracePage.jsx', { hash: `#/runs/${RUN}/traces/${FULL}`, props: { runId: RUN, traceId: FULL }, fetch: fetchAll() });
  try {
    await r.waitFor(() => r.queryAll('.tr-row').length === full.spans.length);
    assert.ok(r.text().includes('x-air-trace-id'));
    const sum = r.textOf(r.query('[data-testid=trace-summary]'));
    assert.ok(sum.includes(String(full.spans.length)), sum);
    for (const s of full.spans) {
      const row = rowOf(r, s.eventId);
      assert.ok(row, s.eventId);
      assert.equal(row.dataset.depth, String(s.depth));
      const txt = r.textOf(row);
      assert.ok(txt.includes(s.serviceId) && txt.includes(s.operationKey) && txt.includes(String(s.status)), txt);
      assert.ok(txt.includes(s.decision), txt);
      const href = row.querySelector('a').getAttribute('href');
      assert.equal(href, `#/runs/${RUN}/logs?event=${encodeURIComponent(s.eventId)}`);
    }
    const bar = rowOf(r, full.spans[0].eventId).querySelector('.tr-bar');
    assert.ok(bar.style.width.endsWith('%'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('TracePage: a trace with an error status marks the bar', async () => {
  const r = await renderPage('pages/TracePage.jsx', { hash: `#/runs/${RUN}/traces/${MISSING}`, props: { runId: RUN, traceId: MISSING }, fetch: fetchAll() });
  try {
    await r.waitFor(() => r.queryAll('.tr-row').length === missing.spans.length);
    const bad = missing.spans.find((s) => s.status >= 400);
    assert.equal(rowOf(r, bad.eventId).querySelector('.tr-bar').dataset.bad, 'true');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('TracePage: unknown trace (404) shows the empty state without errors', async () => {
  const f = fixtureFetch({});
  const fetch404 = async (url, init) => {
    try {
      return await f(url, init);
    } catch (err) {
      if (!(err instanceof UnmatchedRequestError)) throw err;
      return new Response(JSON.stringify({ error: 'not found', code: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
  };
  const r = await renderPage('pages/TracePage.jsx', { hash: `#/runs/${RUN}/traces/nope`, props: { runId: RUN, traceId: 'nope' }, fetch: fetch404 });
  try {
    await r.waitFor(() => r.text().includes('이벤트가 이 Run에 없습니다'));
    assert.equal(r.queryAll('.tr-row').length, 0);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
