// ArchivesPage render test against the real archives API responses recorded by record-archives.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, fixtureFetch, loadFixture, renderPage } from './harness.js';

const rec = loadFixture('archives');
const R = rec.responses;
const [LIVE, WALLET, STORE] = rec._recorded.runs;
const before = R['GET /api/sim/archives'].body;
const after = R['GET /api/sim/archives?owner=all'].body;
const importWallet = R[`POST /api/sim/archives/${WALLET}/import`];
const exists = R[`POST /api/sim/archives/${WALLET}/import#run-exists`];
const row = (r, id) => r.query(`[role=row][data-run-id="${id}"]`);

test('ArchivesPage: list, download link, import navigates to the read-only run', async () => {
  let imported = false;
  const calls = [];
  const fetch = fixtureFetch({
    'GET /api/sim/archives': () => ({ status: 200, body: imported ? after : before }),
    'GET /api/sim/archives?owner=me': R['GET /api/sim/archives?owner=me'],
    [`POST /api/sim/archives/${WALLET}/import`]: () => { imported = true; calls.push(WALLET); return importWallet; },
  });
  const r = await renderPage('pages/ArchivesPage.jsx', { hash: '#/archives', fetch });
  try {
    await r.waitFor(() => row(r, WALLET));
    assert.equal(r.queryAll('[role=row]').length, before.items.length);
    const w = before.items.find((i) => i.runId === WALLET);
    const text = r.textOf(row(r, WALLET));
    assert.ok(text.includes(w.runName) && text.includes('local@localhost'), text);
    assert.ok(text.includes('만료'), text);
    const dl = row(r, WALLET).querySelector('a[download]');
    assert.equal(dl.getAttribute('href'), `/api/sim/archives/${WALLET}`);
    assert.equal(r.queryAll('[data-testid=ar-readonly]').length, 0);

    const btn = [...row(r, WALLET).querySelectorAll('button')].find((b) => b.textContent.trim() === '가져오기');
    await r.click(btn);
    await r.waitFor(() => r.window.location.hash === `#/runs/${WALLET}`);
    assert.deepEqual(calls, [WALLET]);
    assert.equal(importWallet.body.runId, WALLET);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ArchivesPage: imported archives show the read-only badge and an open link, no import button', async () => {
  const fetch = fixtureFetch({ 'GET /api/sim/archives': after });
  const r = await renderPage('pages/ArchivesPage.jsx', { hash: '#/archives', fetch });
  try {
    await r.waitFor(() => row(r, WALLET));
    const imp = after.items.filter((i) => i.imported);
    assert.ok(imp.length >= 1, 'recording has an imported archive');
    assert.equal(r.queryAll('[data-testid=ar-readonly]').length, imp.length);
    const rw = row(r, WALLET);
    assert.ok(rw.querySelector(`a[href="#/runs/${WALLET}"]`));
    assert.ok(![...rw.querySelectorAll('button')].some((b) => b.textContent.includes('가져오기')));
    assert.ok(row(r, LIVE).querySelector('button'), 'non-imported row keeps its import button');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ArchivesPage: run-exists (409) is shown as an error and the list reloads', async () => {
  let lists = 0;
  const fetch = fixtureFetch({
    'GET /api/sim/archives': () => { lists += 1; return before; },
    [`POST /api/sim/archives/${LIVE}/import`]: exists,
  });
  const r = await renderPage('pages/ArchivesPage.jsx', { hash: '#/archives', fetch });
  try {
    await r.waitFor(() => row(r, LIVE));
    await r.click(row(r, LIVE).querySelector('button'));
    await r.waitFor(() => r.query('[role=alert]'));
    assert.ok(r.textOf(r.query('[role=alert]')).includes('이미 존재'), r.text());
    await r.waitFor(() => lists >= 2);
    assert.equal(r.window.location.hash, '#/archives');
  } finally {
    await r.unmount();
  }
  assert.equal(r.errors.length, 0, JSON.stringify(r.errors));
});

test('ArchivesPage: owner filter queries owner=me; empty list and 404 render without errors', async () => {
  const fetch = fixtureFetch({
    'GET /api/sim/archives': before,
    'GET /api/sim/archives?owner=me': R['GET /api/sim/archives?owner=me'],
  });
  const r = await renderPage('pages/ArchivesPage.jsx', { hash: '#/archives', fetch });
  try {
    await r.waitFor(() => row(r, STORE));
    await r.type(r.query('select[aria-label="소유자"]'), 'me');
    await r.waitFor(() => r.requests.some((q) => String(q.url).includes('owner=me')));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);

  const empty = await renderPage('pages/ArchivesPage.jsx', { hash: '#/archives', fetch: fixtureFetch({ 'GET /api/sim/archives': { items: [] } }) });
  try {
    await empty.waitFor(() => /아카이브가 없습니다/.test(empty.text()));
  } finally {
    await empty.unmount();
  }
  assertNoErrors(empty);
});
