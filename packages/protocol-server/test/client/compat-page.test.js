// CompatPage render test against the real compat API responses recorded by record-compat.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage, UnmatchedRequestError } from './harness.js';

const rec = loadFixture('compat');
const me = loadFixture('me'); // member alice (the recorded creator of two rules)
const R = rec.responses;
const items = R['list-all'].body.items;
const ruleOf = (range, by) => items.find((x) => x.releaseRange === range && x.createdBy === by);
const ALICE_RULE = ruleOf('>=3.0.0 <3.6.0', 'alice@team.test');
const ADMIN_RULE = ruleOf('>=3.5.0', 'admin@team.test');
const BOB_RULE = items.find((x) => x.serverName === 'store-gw');
const asAdmin = () => { const m = clone(me); m.body.user.role = 'admin'; return m; };

/** Stateful fetch: GET /compat answers `list`, writes are answered by `writes` (METHOD -> recorded response) and logged. */
function makeFetch({ list = R['list-all'], user = me, writes: rawWrites = {}, log = [] } = {}) {
  const spec = (x) => (x && 'request' in x ? { status: x.status, body: x.body } : x);
  const writes = Object.fromEntries(Object.entries(rawWrites).map(([k, v]) => [k, spec(v)]));
  const known = fixtureFetch({
    'GET /api/sim/me': user,
    'GET /api/sim/compat': spec(list),
    'POST /api/sim/compat': (req) => { log.push({ method: 'POST', body: req.body }); return writes.POST; },
    ...Object.fromEntries(items.flatMap((it) => [
      [`PUT /api/sim/compat/${it._id}`, (req) => { log.push({ method: 'PUT', path: req.path, body: req.body }); return writes.PUT; }],
      [`DELETE /api/sim/compat/${it._id}`, (req) => { log.push({ method: 'DELETE', path: req.path }); return writes.DELETE; }],
    ])),
  });
  return async (url, init) => {
    try {
      return await known(url, init);
    } catch (err) {
      if (!(err instanceof UnmatchedRequestError)) throw err;
      return new Response(JSON.stringify({ error: 'not found', code: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
  };
}
const rowOf = (r, id) => r.query(`tr[data-rule="${id}"]`);
const btn = (row, label) => [...row.querySelectorAll('button')].find((b) => b.textContent.trim() === label);
const input = (r, label) => r.query(`input[aria-label="${label}"]`);
const submitForm = (r) => r.click(r.query('form button[type=submit]'));

test('CompatPage: rules grouped by serverName, member controls only on own rules', async () => {
  const r = await renderPage('pages/CompatPage.jsx', { hash: '#/compat', fetch: makeFetch() });
  try {
    await r.waitFor(() => r.queryAll('[data-testid=cp-group]').length === 2);
    const groups = r.queryAll('[data-testid=cp-group]').map((g) => g.dataset.server);
    assert.deepEqual(groups, ['store-api', 'store-gw']);
    for (const it of items) assert.ok(rowOf(r, it._id), it._id);
    const cells = r.textOf(rowOf(r, ALICE_RULE._id));
    for (const v of [ALICE_RULE.releaseRange, ALICE_RULE.protocol, ALICE_RULE.protocolVersion, ALICE_RULE.note, ALICE_RULE.createdBy]) assert.ok(cells.includes(v), cells);
    assert.ok(btn(rowOf(r, ALICE_RULE._id), '수정') && btn(rowOf(r, ALICE_RULE._id), '삭제'));
    assert.equal(rowOf(r, ADMIN_RULE._id).querySelectorAll('button').length, 0);
    assert.equal(rowOf(r, BOB_RULE._id).querySelectorAll('button').length, 0);
    // Filter by server name.
    await r.type(r.query('input[aria-label="서버 이름 필터"]'), 'gw');
    await r.waitFor(() => r.queryAll('[data-testid=cp-group]').length === 1);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('CompatPage: admins may modify every rule', async () => {
  const r = await renderPage('pages/CompatPage.jsx', { hash: '#/compat', fetch: makeFetch({ user: asAdmin() }) });
  try {
    await r.waitFor(() => rowOf(r, BOB_RULE._id));
    for (const it of items) assert.ok(btn(rowOf(r, it._id), '수정'), it._id);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('CompatPage: empty and 404 registry render the empty state', async () => {
  const r = await renderPage('pages/CompatPage.jsx', { hash: '#/compat', fetch: makeFetch({ list: R['list-empty'] }) });
  try {
    await r.waitFor(() => /등록된 호환성 규칙이 없습니다/.test(r.text()));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
  const r2 = await renderPage('pages/CompatPage.jsx', { hash: '#/compat', fetch: async () => new Response('{"error":"nf"}', { status: 404, headers: { 'content-type': 'application/json' } }) });
  try {
    await r2.waitFor(() => /등록된 호환성 규칙이 없습니다/.test(r2.text()));
    assert.ok(!r2.query('[role=alert]'));
  } finally {
    await r2.unmount();
  }
  assertNoErrors(r2);
});

test('CompatPage: client-side range validation blocks the request', async () => {
  const log = [];
  const r = await renderPage('pages/CompatPage.jsx', { hash: '#/compat', fetch: makeFetch({ log, writes: { POST: R['create-store-1'] } }) });
  try {
    await r.waitFor(() => rowOf(r, ALICE_RULE._id));
    const bad = R['create-invalid'].request.body;
    await r.type(input(r, '서버 이름'), bad.serverName);
    await r.type(input(r, '릴리스 범위'), bad.releaseRange);
    await r.type(input(r, '프로토콜'), bad.protocol);
    await r.type(input(r, '프로토콜 버전'), bad.protocolVersion);
    await submitForm(r);
    await r.waitFor(() => /유효한 semver 범위가 아닙니다/.test(r.text()) && /semver 버전/.test(r.text()));
    assert.equal(log.length, 0);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('CompatPage: server validation errors are shown next to the fields', async () => {
  const log = [];
  const r = await renderPage('pages/CompatPage.jsx', { hash: '#/compat', fetch: makeFetch({ log, writes: { POST: R['create-invalid'] } }) });
  try {
    await r.waitFor(() => rowOf(r, ALICE_RULE._id));
    // Passes the client check, the (recorded) server rejects it.
    await r.type(input(r, '서버 이름'), 'store-api');
    await r.type(input(r, '릴리스 범위'), 'abc');
    await r.type(input(r, '프로토콜'), 'store-api');
    await r.type(input(r, '프로토콜 버전'), '1.0.0');
    await submitForm(r);
    const e = R['create-invalid'].body.errors;
    await r.waitFor(() => e.every((x) => r.text().includes(x.message)));
    assert.equal(log.length, 1);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('CompatPage: create shows overlap warnings from the write response and reloads', async () => {
  const log = [];
  const r = await renderPage('pages/CompatPage.jsx', { hash: '#/compat', fetch: makeFetch({ log, writes: { POST: R['create-overlap'] } }) });
  try {
    await r.waitFor(() => rowOf(r, ALICE_RULE._id));
    const body = R['create-overlap'].request.body;
    await r.type(input(r, '서버 이름'), body.serverName);
    await r.type(input(r, '릴리스 범위'), body.releaseRange);
    await r.type(input(r, '프로토콜'), body.protocol);
    await r.type(input(r, '프로토콜 버전'), body.protocolVersion);
    await r.type(input(r, '메모'), body.note);
    await submitForm(r);
    const warn = await r.waitFor(() => r.query('[data-testid=cp-warning]'));
    assert.ok(r.textOf(warn).includes('겹치는'), r.textOf(warn));
    assert.deepEqual(log[0].body, body);
    const w = R['create-overlap'].body.warnings[0];
    for (const id of w.ruleIds) assert.ok(rowOf(r, id)?.className.includes('cp-overlap') || id === R['create-overlap'].body.rule._id, id);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('CompatPage: edit sends a PUT, delete asks for confirmation first', async () => {
  const log = [];
  const r = await renderPage('pages/CompatPage.jsx', { hash: '#/compat', fetch: makeFetch({ log, writes: { PUT: R['update-ok'], DELETE: R['delete-ok'] } }) });
  try {
    await r.waitFor(() => rowOf(r, ALICE_RULE._id));
    await r.click(btn(rowOf(r, ALICE_RULE._id), '수정'));
    await r.waitFor(() => input(r, '릴리스 범위').value === ALICE_RULE.releaseRange);
    await r.type(input(r, '메모'), 'edited note');
    await submitForm(r);
    await r.waitFor(() => log.length === 1);
    assert.equal(log[0].method, 'PUT');
    assert.ok(log[0].path.endsWith(`/compat/${ALICE_RULE._id}`));
    assert.equal(log[0].body.note, 'edited note');
    await r.waitFor(() => /저장되었습니다/.test(r.text()));

    await r.click(btn(rowOf(r, ALICE_RULE._id), '삭제'));
    assert.equal(log.length, 1);
    await r.click(btn(rowOf(r, ALICE_RULE._id), '삭제 확인'));
    await r.waitFor(() => log.length === 2 && /삭제되었습니다/.test(r.text()));
    assert.equal(log[1].method, 'DELETE');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('CompatPage: a 403 from the server is shown as an error banner', async () => {
  const r = await renderPage('pages/CompatPage.jsx', { hash: '#/compat', fetch: makeFetch({ user: asAdmin(), writes: { PUT: R['update-forbidden'] } }) });
  try {
    await r.waitFor(() => rowOf(r, BOB_RULE._id));
    await r.click(btn(rowOf(r, BOB_RULE._id), '수정'));
    await r.waitFor(() => input(r, '메모'));
    await submitForm(r);
    await r.waitFor(() => r.query('[role=alert]') && r.text().includes(R['update-forbidden'].body.error));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
