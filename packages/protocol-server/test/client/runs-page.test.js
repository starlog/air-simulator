// Runs list: rows are absolutely positioned by the virtualizer, so a run with several target protocols must get a
// taller row instead of overlapping the next one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import YAML from 'yaml';
import { parseConfig } from '@airsim/shared/config-schema';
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

const tabOf = (r, label) => r.queryAll('[role="tab"]').find((b) => b.textContent === label) || null;
const panelOf = (r, id) => r.query(`[role="tabpanel"][data-tab="${id}"]`);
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
    await r.click(await r.waitFor(() => tabOf(r, '새 실행')));
    const editor = r.query('.new-run textarea');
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

// ---- Help of the New Run editor ----

const DOC = readFileSync(new URL('../../server/docs/run-config.md', import.meta.url), 'utf8');

async function renderHelp(extra = {}) {
  const r = await renderPage('pages/RunsPage.jsx', {
    fetch: fixtureFetch({
      'GET /api/sim/me': me,
      'GET /api/sim/runs?*': listOf([]),
      'GET /api/sim/runs': listOf([]),
      'GET /api/sim/docs/run-config.md': () => new Response(DOC, { status: 200, headers: { 'content-type': 'text/markdown' } }),
      ...extra,
    }),
  });
  await r.click(await r.waitFor(() => tabOf(r, '새 실행')));
  await r.waitFor(() => r.query('[data-testid="run-config-help-open"]'));
  return r;
}
const help = (r) => r.document.querySelector('[data-testid="run-config-help"]');
const openHelp = async (r) => {
  await r.click(r.query('[data-testid="run-config-help-open"]'));
  await r.waitFor(() => help(r));
};
const inHelp = (r, label) => [...help(r).querySelectorAll('button')].find((b) => b.textContent === label) || null;

test('help: the button opens a dialog that says it is not a Dockerfile, with the steps; ✕, Escape, the backdrop and 닫기 close it', async () => {
  const r = await renderHelp();
  try {
    assert.equal(help(r), null);
    await openHelp(r);
    assert.equal(help(r).getAttribute('role'), 'dialog');
    assert.equal(help(r).getAttribute('aria-modal'), 'true');
    const text = help(r).textContent;
    assert.ok(text.includes('Dockerfile이 아니라'));
    for (const step of ['이미지 빌드', '프로토콜 릴리스', '설정 작성', '확인 후 시작']) assert.ok(text.includes(step), step);
    for (const field of ['services[].image', 'services[].serves', 'services[].consumes']) assert.ok(text.includes(field), field);

    await r.click(help(r).querySelector('.rch-x'));
    assert.equal(help(r), null);
    await openHelp(r);
    await r.act(async () => r.document.dispatchEvent(new r.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    assert.equal(help(r), null);
    await openHelp(r);
    await r.click(r.document.querySelector('.rch-backdrop'));
    assert.equal(help(r), null);
    await openHelp(r);
    await r.click(inHelp(r, '닫기'));
    assert.equal(help(r), null);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('help: the example is a valid config, the same as the first one of the document; it can replace the editor text', async () => {
  const r = await renderHelp();
  try {
    await openHelp(r);
    const example = help(r).querySelector('[data-testid="rch-example"]').textContent;
    const parsed = YAML.parse(example);
    assert.deepEqual(parseConfig(parsed).errors, []);
    const first = /```yaml\n([\s\S]*?)```/.exec(DOC)[1];
    assert.deepEqual(parsed, YAML.parse(first));

    const editor = r.query('.new-run textarea');
    assert.notEqual(editor.value, example);
    await r.click(inHelp(r, '편집기에 넣기'));
    assert.equal(help(r), null);
    assert.equal(editor.value, example);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('help: the URLs for an AI are on this server and open in a new tab; URL, whole document and prompt can be copied', async () => {
  const r = await renderHelp();
  const copied = [];
  Object.defineProperty(r.window.navigator, 'clipboard', { configurable: true, value: { writeText: async (t) => { copied.push(t); } } });
  try {
    await openHelp(r);
    const origin = r.window.location.origin;
    const urls = [...help(r).querySelectorAll('[data-testid="rch-url"]')];
    assert.deepEqual(urls.map((a) => a.getAttribute('href')), [`${origin}/api/sim/docs/run-config.md`, `${origin}/api/sim/docs/run-config.schema.json`]);
    for (const a of urls) {
      assert.equal(a.getAttribute('target'), '_blank');
      assert.ok(a.getAttribute('rel').includes('noopener'));
    }
    await r.click(inHelp(r, 'URL 복사'));
    await r.waitFor(() => (copied.length === 1 ? true : null));
    assert.equal(copied[0], `${origin}/api/sim/docs/run-config.md`);
    await r.click(inHelp(r, '요청문 복사'));
    await r.waitFor(() => (copied.length === 2 ? true : null));
    assert.ok(copied[1].includes(`${origin}/api/sim/docs/run-config.md`));
    const whole = await r.waitFor(() => inHelp(r, '문서 전체 복사'));
    await r.click(whole);
    await r.waitFor(() => (copied.length === 3 ? true : null));
    assert.equal(copied[2], DOC);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('help: without the document text the URLs stay, only the whole-document button is left out', async () => {
  const r = await renderHelp({ 'GET /api/sim/docs/run-config.md': () => ({ status: 500, body: { error: 'x' } }) });
  try {
    await openHelp(r);
    await r.flush(30);
    assert.equal(inHelp(r, '문서 전체 복사'), null);
    assert.equal(help(r).querySelectorAll('[data-testid="rch-url"]').length, 2);
  } finally {
    await r.unmount();
  }
});

test('tabs: the run list is the default, 새 실행 is the other tab, the editor text survives switching, the list loads again', async () => {
  const r = await renderRuns(listOf([['Order API@1.1.0']]));
  try {
    await r.waitFor(() => r.query('.runs-row'));
    assert.deepEqual(r.queryAll('[role="tab"]').map((b) => b.textContent), ['실행 목록', '새 실행']);
    assert.equal(tabOf(r, '실행 목록').getAttribute('aria-selected'), 'true');
    assert.equal(tabOf(r, '새 실행').getAttribute('aria-selected'), 'false');
    assert.ok(panelOf(r, 'list'));
    assert.equal(panelOf(r, 'new').hidden, true, 'the editor is not shown first');
    const loads = () => r.requests.filter((q) => q.url.startsWith('/api/sim/runs')).length;

    await r.click(tabOf(r, '새 실행'));
    assert.equal(tabOf(r, '새 실행').getAttribute('aria-selected'), 'true');
    assert.equal(panelOf(r, 'list'), null);
    assert.equal(panelOf(r, 'new').hidden, false);
    assert.equal(r.query('.runs-row'), null);
    await r.type(r.query('.new-run textarea'), 'name: my-draft');

    const before = loads();
    await r.click(tabOf(r, '실행 목록'));
    await r.waitFor(() => r.query('.runs-row'));
    assert.ok(loads() > before, 'fresh rows');
    assert.equal(panelOf(r, 'new').hidden, true);

    await r.click(tabOf(r, '새 실행'));
    assert.equal(r.query('.new-run textarea').value, 'name: my-draft');
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('new run: the editor scrolls inside its box and the line numbers follow; the box has a fixed height', async () => {
  const css = readFileSync(new URL('../../client/src/pages/runs.css', import.meta.url), 'utf8');
  assert.match(css, /\.runs-page \.editor \{[^}]*height: 690px/);
  const r = await renderRuns(listOf([]));
  try {
    await r.click(await r.waitFor(() => tabOf(r, '새 실행')));
    const editor = r.query('.new-run textarea');
    const gutter = r.query('.new-run .gutter');
    assert.equal(gutter.textContent.split('\n').length, editor.value.split('\n').length);
    await r.act(async () => {
      editor.scrollTop = 120;
      editor.dispatchEvent(new r.window.Event('scroll', { bubbles: true }));
    });
    assert.equal(gutter.scrollTop, 120);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

// ---- Load the config of a run ----

const LOADED_YAML = 'apiVersion: airsim/v1\nname: loaded-run\n';

function renderLoad(answer, extra = {}) {
  return renderPage('pages/RunsPage.jsx', {
    hash: '#/runs?from=r-0',
    strict: false,
    fetch: fixtureFetch({
      'GET /api/sim/me': me,
      'GET /api/sim/runs?*': listOf([['Order API@1.1.0']]),
      'GET /api/sim/runs': listOf([['Order API@1.1.0']]),
      'GET /api/sim/runs/r-0/config-yaml': answer,
      ...extra,
    }),
  });
}

test('load config: every row links to it; the address opens 새 실행 with the YAML, leaves the address, and the old text can come back', async () => {
  const list = await renderRuns(listOf([['Order API@1.1.0'], ['Order API@1.1.0']]));
  try {
    const rows = await list.waitFor(() => { const x = list.queryAll('.runs-row'); return x.length === 2 ? x : null; });
    const links = rows.map((row) => [...row.querySelectorAll('a')].find((a) => a.textContent === '설정 불러오기'));
    assert.deepEqual(links.map((a) => a.getAttribute('href')), ['#/runs?from=r-0', '#/runs?from=r-1']);
  } finally {
    await list.unmount();
  }

  const r = await renderLoad({ yaml: LOADED_YAML, compact: true, masked: false });
  try {
    await r.waitFor(() => r.query('[data-testid="load-note"]'));
    assert.equal(tabOf(r, '새 실행').getAttribute('aria-selected'), 'true');
    assert.equal(panelOf(r, 'new').hidden, false);
    const editor = r.query('.new-run textarea');
    assert.equal(editor.value, LOADED_YAML);
    assert.equal(r.query('.new-run .gutter').textContent, '1\n2\n3');
    assert.ok(r.textOf(r.query('[data-testid="load-note"]')).includes('r-0'));
    assert.equal(r.query('[data-testid="load-masked"]'), null);
    assert.equal(r.window.location.hash, '#/runs', 'a reload does not load it again');

    // The text before it is one click away, and it can be edited like any text.
    await r.type(editor, 'name: edited');
    assert.equal(editor.value, 'name: edited');
    assert.ok(r.query('[data-testid="load-note"]'));
    await r.click(r.byText('이전 내용으로 되돌리기', 'button'));
    assert.match(editor.value, /Golden example/);
    assert.equal(r.query('[data-testid="load-note"]'), null);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});

test('load config: from the list without a reload; hidden values get a warning; a failure shows in the tab and keeps the text', async () => {
  const r = await renderPage('pages/RunsPage.jsx', {
    fetch: fixtureFetch({
      'GET /api/sim/me': me,
      'GET /api/sim/runs?*': listOf([['Order API@1.1.0']]),
      'GET /api/sim/runs': listOf([['Order API@1.1.0']]),
      'GET /api/sim/runs/r-0/config-yaml': { yaml: LOADED_YAML, compact: true, masked: true },
    }),
  });
  try {
    await r.waitFor(() => r.query('.runs-row'));
    await r.act(async () => {
      r.window.location.hash = '#/runs?from=r-0';
      r.window.dispatchEvent(new r.window.Event('hashchange'));
    });
    await r.waitFor(() => r.query('[data-testid="load-masked"]'));
    assert.equal(tabOf(r, '새 실행').getAttribute('aria-selected'), 'true');
    assert.ok(r.textOf(r.query('[data-testid="load-masked"]')).includes('****'));
    assert.equal(r.query('.new-run textarea').value, LOADED_YAML);
    await r.click(r.byText('지우기', 'button'));
    assert.equal(r.query('[data-testid="load-note"]'), null);
  } finally {
    await r.unmount();
  }

  const failed = await renderLoad({ status: 404, body: { error: 'Run r-0 has no stored config', code: 'run-config-missing' } });
  try {
    await failed.waitFor(() => failed.query('.new-run [role="alert"]'));
    assert.ok(failed.text().includes('has no stored config'));
    assert.match(failed.query('.new-run textarea').value, /Golden example/);
    assert.equal(failed.query('[data-testid="load-note"]'), null);
  } finally {
    await failed.unmount();
  }
});
