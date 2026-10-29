// BaselinesPage revision diff render tests against the real responses recorded by record-baseline-diff.mjs (FR-8.25, §S15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, fixtureFetch, loadFixture, renderPage } from './harness.js';

const R = loadFixture('baseline-diff').responses;
const NAME = R['detail-r3'].body.name;
const P = `/api/sim/baselines/${NAME}`;

const spec = (x) => ({ status: x.status, body: x.body });
const fixtures = () => fixtureFetch({
  'GET /api/sim/me': spec(R.me),
  'GET /api/sim/baselines': { items: [] },
  [`GET ${P}`]: spec(R['detail-r3']),
  [`GET ${P}@1`]: spec(R['detail-r1']),
  [`GET ${P}@2`]: spec(R['detail-r2']),
  [`GET ${P}/revisions`]: spec(R.revisions),
  [`GET ${P}/diff?from=1&to=2`]: spec(R['diff-masked']),
  [`GET ${P}/diff?from=2&to=3`]: spec(R['diff-2-3']),
  [`GET ${P}/diff?from=3&to=3`]: spec(R['diff-same']),
  [`GET ${P}/diff?from=1&to=3`]: spec(R['diff-missing-revision']),
});
const open = async () => {
  const r = await renderPage('pages/BaselinesPage.jsx', { hash: `#/baselines/${NAME}`, props: { name: NAME }, fetch: fixtures() });
  await r.waitFor(() => r.query('h2')?.textContent === NAME);
  await r.click(r.byText('리비전 비교', 'button'));
  await r.waitFor(() => r.query('select[aria-label="기준 리비전"]'));
  return r;
};
const select = (r, label, value) => r.type(r.query(`select[aria-label="${label}"]`), value);

test('revision list shows recorded notes and defaults to the last two revisions', async () => {
  const r = await open();
  try {
    const items = R.revisions.body.items;
    const from = r.query('select[aria-label="기준 리비전"]');
    assert.equal(from.options.length, items.length);
    assert.ok(r.textOf(from.options[1]).includes(items[1].note));
    assert.equal(from.value, '2');
    assert.equal(r.query('select[aria-label="대상 리비전"]').value, '3');
    await r.waitFor(() => r.query('[data-testid=bl-diff]'));
    assert.ok(r.requests.some((q) => q.url === `${P}/diff?from=2&to=3`));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('unified diff renders recorded +/- lines and masked secrets', async () => {
  const r = await open();
  try {
    await select(r, '기준 리비전', '1');
    await select(r, '대상 리비전', '2');
    await r.waitFor(() => r.query('[data-testid=bl-diff-stats]')?.textContent.includes('r1 → r2'));
    await r.waitFor(() => r.queryAll('.bl-diff-row').length > 0);
    const lines = R['diff-masked'].body.lines;
    const rows = r.queryAll('.bl-diff-row');
    const op = (o) => rows.filter((x) => x.dataset.op === o).map((x) => x.lastElementChild.textContent);
    assert.deepEqual(op('-'), lines.filter((x) => x.op === '-').map((x) => x.text));
    assert.deepEqual(op('+'), lines.filter((x) => x.op === '+').map((x) => x.text));
    assert.ok(r.query('.bl-diff-cell.add') && r.query('.bl-diff-cell.del'));
    const all = r.textOf(r.query('[data-testid=bl-compare]'));
    assert.ok(!all.includes('pw-one') && !all.includes('pw-two'));
    assert.ok(all.includes('"****"'));
    assert.ok(!all.includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('side-by-side pairs removed and added lines', async () => {
  const r = await open();
  try {
    await select(r, '기준 리비전', '1');
    await select(r, '대상 리비전', '2');
    await r.waitFor(() => r.queryAll('.bl-diff-row').length > 0);
    await r.click(r.byText('나란히', 'button'));
    await r.waitFor(() => r.query('[data-testid=bl-diff]')?.dataset.mode === 'side');
    const pair = r.queryAll('.bl-diff-row.side').find((x) => x.querySelector('.bl-diff-cell.del'));
    assert.ok(pair, 'a changed row');
    assert.ok(pair.children[0].textContent.includes('aircode/api:1.0.0'));
    assert.ok(pair.children[1].textContent.includes('aircode/api:1.1.0'));
    assert.ok(pair.children[1].classList.contains('add'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('identical revisions show the empty state; unknown revision shows the API error', async () => {
  const r = await open();
  try {
    await select(r, '기준 리비전', '3');
    await r.waitFor(() => r.text().includes('두 리비전이 동일합니다.'));
    assert.ok(!r.query('[data-testid=bl-diff]'));
    await select(r, '기준 리비전', '1');
    await r.waitFor(() => r.text().includes(R['diff-missing-revision'].body.error));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
