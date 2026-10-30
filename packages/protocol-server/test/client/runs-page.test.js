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

test('new run: "지우기" empties the editor, the result of the last check and the line numbers; the editor keeps the focus', async () => {
  const r = await renderPage('pages/RunsPage.jsx', {
    fetch: fixtureFetch({
      'GET /api/sim/me': me,
      'GET /api/sim/runs?*': listOf([]),
      'GET /api/sim/runs': listOf([]),
      'POST /api/sim/configs/validate': { ok: false, errors: [{ path: 'services', message: 'required' }] },
    }),
  });
  try {
    const editor = await r.waitFor(() => r.query('.new-run textarea'));
    const clear = r.byText('지우기', 'button');
    assert.ok(editor.value.length > 0, 'starts with the example');
    assert.equal(clear.disabled, false);

    await r.click(r.byText('검증', 'button'));
    await r.waitFor(() => r.query('.new-run [role="alert"]'));

    await r.click(clear);
    assert.equal(editor.value, '');
    assert.equal(r.query('.new-run .gutter').textContent, '1');
    assert.equal(r.query('.new-run [role="alert"]'), null, 'the old errors are gone');
    assert.equal(r.document.activeElement, editor);
    assert.equal(clear.disabled, true, 'nothing left to clear');

    await r.type(editor, 'name: x');
    assert.equal(editor.value, 'name: x');
    assert.equal(clear.disabled, false);
    await r.click(clear);
    assert.equal(editor.value, '');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('run list: a finished run can run again and the new run opens; an active one, an archive and someone else\'s cannot', async () => {
  const body = listOf([['Order API@1.1.0'], ['Order API@1.1.0'], ['Order API@1.1.0'], ['Order API@1.1.0'], ['Order API@1.1.0']]);
  const user = me.body.user;
  assert.equal(user.role, 'member', 'the recorded user is a member');
  const mine = { id: user.id, email: user.email };
  const status = ['stopped', 'failed', 'running', 'stopped', 'stopped'];
  body.items.forEach((run, i) => Object.assign(run, { status: status[i], owner: mine }));
  body.items[3].archived = true;
  body.items[4].owner = { id: 'u-other', email: 'other@example.com' };
  const posts = [];
  const r = await renderPage('pages/RunsPage.jsx', {
    hash: '#/runs',
    fetch: fixtureFetch({
      'GET /api/sim/me': me,
      'GET /api/sim/runs?*': body,
      'GET /api/sim/runs': body,
      'POST /api/sim/runs/r-0/rerun': (req) => {
        posts.push(req.url);
        return { status: 202, body: { runId: 'r-new', warnings: [] } };
      },
    }),
  });
  try {
    const rows = await r.waitFor(() => { const x = r.queryAll('.runs-row'); return x.length === 5 ? x : null; });
    const rerun = (row) => [...row.querySelectorAll('button')].find((b) => b.textContent === '다시 실행') || null;
    assert.ok(rerun(rows[0]), 'stopped');
    assert.ok(rerun(rows[1]), 'failed');
    assert.equal(rerun(rows[2]), null, 'running');
    assert.equal(rerun(rows[3]), null, 'archive');
    assert.equal(rerun(rows[4]), null, 'someone else');
    await r.click(rerun(rows[0]));
    await r.waitFor(() => (r.window.location.hash === '#/runs/r-new' ? true : null));
    assert.deepEqual(posts, ['/api/sim/runs/r-0/rerun']);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});
