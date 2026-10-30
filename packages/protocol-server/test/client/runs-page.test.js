// Runs list: rows are absolutely positioned by the virtualizer, so a run with several target protocols must get a
// taller row instead of overlapping the next one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const me = loadFixture('me');
const recorded = loadFixture('runs').body;

function listOf(targetVersions) {
  const body = clone(recorded);
  const first = body.items[0];
  body.items = targetVersions.map((tv, i) => ({ ...clone(first), runId: `r-${i}`, _id: `r-${i}`, name: `run-${i}`, targetVersions: tv }));
  return body;
}

async function renderRuns(body) {
  return renderPage('pages/RunsPage.jsx', {
    fetch: fixtureFetch({
      'GET /api/sim/me': me,
      'GET /api/sim/runs?*': body,
      'GET /api/sim/runs': body,
    }),
  });
}

const topOf = (el) => Number(/translateY\((\d+(?:\.\d+)?)px\)/.exec(el.getAttribute('style'))?.[1]);
const heightOf = (el) => Number(/(?:^|[;\s])height:\s*(\d+(?:\.\d+)?)px/.exec(el.getAttribute('style'))?.[1]);

test('a run with three target protocols gets a taller row and the next row starts below it', async () => {
  const three = ['Order API@1.1.0', 'Payment RPC@1.1.0', 'Delivery Tracker@1.1.0'];
  const r = await renderRuns(listOf([three, ['Online Store API@2.0.0'], ['Inventory API@1.1.0']]));
  try {
    const rows = await r.waitFor(() => { const x = r.queryAll('.runs-row'); return x.length === 3 ? x : null; });
    assert.deepEqual([...rows[0].querySelectorAll('.cell-targets > div')].map((d) => d.textContent), three);
    assert.equal(rows[1].querySelectorAll('.cell-targets > div').length, 1);
    assert.ok(heightOf(rows[0]) >= 3 * 19, `three lines fit: ${heightOf(rows[0])}`);
    assert.equal(heightOf(rows[1]), 44);
    assert.equal(topOf(rows[0]), 0);
    assert.equal(topOf(rows[1]), heightOf(rows[0]));
    assert.equal(topOf(rows[2]), heightOf(rows[0]) + heightOf(rows[1]));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('single-protocol runs keep the 44px row', async () => {
  const r = await renderRuns(listOf([['Online Store API@2.0.0'], ['Online Store API@2.0.0']]));
  try {
    const rows = await r.waitFor(() => { const x = r.queryAll('.runs-row'); return x.length === 2 ? x : null; });
    assert.deepEqual(rows.map(heightOf), [44, 44]);
    assert.deepEqual(rows.map(topOf), [0, 44]);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
