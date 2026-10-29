// AdminPage (M3): capacity panel, audit filters, service tokens; rendered from responses recorded by record-admin-m3.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const rec = loadFixture('admin-m3');
const R = rec.responses;
const cap = R['GET /api/sim/admin/capacity'].body;
const tokens = R['GET /api/sim/admin/service-tokens'].body;
const created = R['POST /api/sim/admin/service-tokens#ci-bot'].body;
const auditAll = R['GET /api/sim/admin/audit?limit=50'].body;
const auditRevoke = R['GET /api/sim/admin/audit?limit=50&action=service-token.revoke'].body;

function fixtures(extra = {}) {
  return fixtureFetch({
    'GET /api/sim/me': R['GET /api/sim/me'],
    'GET /api/sim/admin/users': R['GET /api/sim/admin/users'],
    'GET /api/sim/orphans': R['GET /api/sim/orphans'],
    'GET /api/sim/admin/capacity': R['GET /api/sim/admin/capacity'],
    'GET /api/sim/admin/service-tokens': R['GET /api/sim/admin/service-tokens'],
    'GET /api/sim/admin/audit?*': (req) => {
      if (req.query.get('from')) return { status: 200, body: { items: [] } };
      return req.query.get('action') ? auditRevoke && R['GET /api/sim/admin/audit?limit=50&action=service-token.revoke'] : R['GET /api/sim/admin/audit?limit=50'];
    },
    ...extra,
  });
}

test('capacity panel shows reserved vs limit, per-run reservations and usage', async () => {
  const r = await renderPage('pages/AdminPage.jsx', { hash: '#/admin', fetch: fixtures() });
  try {
    await r.waitFor(() => r.query('[data-testid=capacity]'));
    const bar = r.query('[role=progressbar]');
    assert.equal(bar.getAttribute('aria-valuenow'), String(cap.reserved));
    assert.equal(bar.getAttribute('aria-valuemax'), String(cap.limit));
    assert.match(r.textOf(r.query('[data-testid=cap-reserved]')), /1\.0 GiB \/ 3\.2 GiB \(31%\)/);
    for (const run of cap.runs) assert.ok(r.text().includes(run.runId));
    assert.ok(r.text().includes(cap.runs[0].owner.email));
    assert.match(r.textOf(r.query('[data-testid=cap-usage]')), /400 MiB.*50%/);
    assertNoErrors(r);
  } finally { await r.unmount(); }
});

test('audit filters send actor/action/time range to the API', async () => {
  const seen = [];
  const f = fixtures({
    'GET /api/sim/admin/audit?*': (req) => {
      seen.push(req.query.toString());
      if (req.query.get('from')) return { status: 200, body: { items: [] } };
      return { status: 200, body: req.query.get('action') ? auditRevoke : auditAll };
    },
  });
  const r = await renderPage('pages/AdminPage.jsx', { hash: '#/admin', fetch: f });
  try {
    await r.waitFor(() => r.queryAll('tbody tr').length > 0 && r.text().includes('user.update'));
    await r.type(r.query('input[aria-label^="동작"]'), 'service-token.revoke');
    await r.click(r.byText('필터 적용', 'button'));
    await r.waitFor(() => seen.some((q) => q.includes('action=service-token.revoke')));
    await r.waitFor(() => !r.text().includes('user.update'));
    assert.ok(r.text().includes('service-token.revoke'));
    await r.type(r.query('input[aria-label="시작 시각"]'), '2999-01-01T00:00');
    await r.click(r.byText('필터 적용', 'button'));
    await r.waitFor(() => seen.some((q) => /from=299[89]-/.test(q)));
    await r.waitFor(() => r.text().includes('기록이 없습니다'));
    await r.click(r.byText('초기화', 'button'));
    await r.waitFor(() => r.text().includes('user.update'));
    assertNoErrors(r);
  } finally { await r.unmount(); }
});

test('service tokens: list, create shows the token once, revoke', async () => {
  let listCalls = 0;
  let posted = null;
  let deleted = null;
  const withNew = clone(tokens);
  const f = fixtures({
    'GET /api/sim/admin/service-tokens': () => {
      listCalls += 1;
      if (deleted) {
        const out = clone(tokens);
        out.items.find((t) => t.id === created.id).revokedAt = '2026-10-29T15:00:00.000Z';
        return { status: 200, body: out };
      }
      return { status: 200, body: listCalls > 1 && posted ? withNew : tokens };
    },
    'POST /api/sim/admin/service-tokens': (req) => { posted = req.body; return R['POST /api/sim/admin/service-tokens#ci-bot']; },
    [`DELETE /api/sim/admin/service-tokens/${created.id}`]: () => { deleted = created.id; return R['DELETE /api/sim/admin/service-tokens/:id']; },
  });
  const r = await renderPage('pages/AdminPage.jsx', { hash: '#/admin', fetch: f });
  try {
    await r.waitFor(() => r.query('[data-testid=token-table]'));
    const rows = r.queryAll('[data-testid=token-table] tbody tr');
    assert.equal(rows.length, tokens.items.length);
    assert.equal(r.query('tr[data-revoked=true]').querySelectorAll('button').length, 0, 'revoked tokens cannot be revoked again');

    await r.click(r.byText('토큰 생성', 'button'));
    await r.waitFor(() => r.text().includes('이름을 입력하세요'));
    await r.type(r.query('input[aria-label="이름"]'), created.name);
    await r.type(r.query('input[aria-label^="관리자"]'), created.maintainers.join(', '));
    await r.click(r.byText('토큰 생성', 'button'));
    const shown = await r.waitFor(() => r.query('[data-testid=token-value]'));
    assert.deepEqual(posted, { name: created.name, maintainers: created.maintainers });
    assert.equal(shown.textContent, created.token);
    await r.click(r.byText('닫기', 'button'));
    assert.equal(r.query('[data-testid=token-value]'), null);
    assert.ok(!r.text().includes(created.token), 'the raw token is not kept after dismissing');

    const active = r.queryAll('[data-testid=token-table] tbody tr').find((tr) => tr.dataset.revoked === 'false');
    await r.click([...active.querySelectorAll('button')].find((b) => b.textContent === '폐기'));
    await r.click(r.byText('정말 정리', 'button'));
    await r.waitFor(() => deleted === created.id);
    await r.waitFor(() => r.queryAll('tr[data-revoked=true]').length === 2);
    assertNoErrors(r);
  } finally { await r.unmount(); }
});

test('non-admin sees the forbidden state and no capacity call is made', async () => {
  const me = clone(R['GET /api/sim/me']);
  me.body.user.role = 'member';
  const r = await renderPage('pages/AdminPage.jsx', { hash: '#/admin', fetch: fixtureFetch({ 'GET /api/sim/me': me }) });
  try {
    await r.waitFor(() => r.text().includes('403'));
    assert.equal(r.query('[data-testid=capacity]'), null);
    assertNoErrors(r);
  } finally { await r.unmount(); }
});
