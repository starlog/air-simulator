// PlanGapPage render tests (FR-8.7, §S7) against the real responses recorded by record-plan-gap.mjs:
// S <-> T diff (catalog diff API), cause -> affected operations matrix, policy editor with dryRun preview and apply.
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage, UnmatchedRequestError } from './harness.js';

const rec = loadFixture('plan-gap');
const R = rec.responses;
const RUN = rec._recorded.runId;
const SVC = rec._recorded.serviceId;
const RUN_PATH = `/api/sim/runs/${RUN}`;
const PLAN_PATH = `${RUN_PATH}/services/${SVC}/plan`;
const RECOMPILE = `${PLAN_PATH}/recompile`;
const plan = R[`GET ${PLAN_PATH}`].body;
const [STORE, WALLET] = rec._recorded.diffs;
const diffPath = (d) => `/api/sim/catalog/protocols/${d.protocolId}/diff?from=${d.from}&to=${d.to}`;
const storeDiff = R[`GET ${diffPath(STORE)}`].body;
const walletDiff = R[`GET ${diffPath(WALLET)}`].body;
const storeProto = plan.protocols.find((p) => p.protocolId === STORE.protocolId);

const sameJson = (a, b) => isDeepStrictEqual(a, b);

/**
 * Fixture fetch over the recorded responses. POST recompile answers the recorded dryRun preview whose request body
 * matches, or the recorded apply (after which GET run/plan answer the recorded post-apply responses).
 */
function fixtures({ me, applyResponse = rec.apply } = {}) {
  const state = { applied: false, posts: [] };
  const map = {};
  for (const [key, v] of Object.entries(R)) map[key] = v;
  if (me) map['GET /api/sim/me'] = me;
  map[`GET ${RUN_PATH}`] = () => (state.applied ? rec.afterApply.run : R[`GET ${RUN_PATH}`]);
  map[`GET ${PLAN_PATH}`] = () => (state.applied ? rec.afterApply.plan : R[`GET ${PLAN_PATH}`]);
  map[`POST ${RECOMPILE}`] = (req) => {
    state.posts.push(req.body);
    if (req.body?.dryRun === true) {
      const hit = [rec.preview, rec.previewAdapt].find((p) => sameJson(p.request, req.body));
      return hit ? { status: hit.status, body: hit.body } : { status: 400, body: { error: `no recording for ${JSON.stringify(req.body)}`, code: 'bad-request' } };
    }
    if (!sameJson(applyResponse.request, req.body)) {
      return { status: 400, body: { error: `no recording for ${JSON.stringify(req.body)}`, code: 'bad-request' } };
    }
    if (applyResponse.status === 200) state.applied = true;
    return { status: applyResponse.status, body: applyResponse.body };
  };
  return { fetch: fixtureFetch(map), state };
}

const render = (f, opts = {}) => renderPage('pages/PlanGapPage.jsx', {
  hash: `#/runs/${RUN}/services/${SVC}/plan`,
  props: { runId: RUN, serviceId: SVC },
  fetch: f.fetch,
  ...opts,
});
const select = (r, label) => r.query(`select[aria-label="${label}"]`);
const cells = (r, tr) => [...tr.querySelectorAll('td')].map((td) => r.textOf(td));
const causeRows = (r) => r.queryAll('[data-testid=pg-matrix] button.pg-cause');

/** Cause groups like the page builds them (kind/section/location/detail/via), most affected first. */
function expectedCauses(proto) {
  const map = new Map();
  for (const op of proto.operations) {
    for (const c of op.causes || []) {
      const id = [c.kind, c.section, c.location, c.detail, c.via ?? ''].join('\u0000');
      if (!map.has(id)) map.set(id, { c, ops: new Set() });
      map.get(id).ops.add(op.key);
    }
  }
  return [...map.values()].sort((a, b) => b.ops.size - a.ops.size || a.c.location.localeCompare(b.c.location));
}

test('PlanGapPage: S <-> T diff with Designer colours and the cause -> operations matrix', async () => {
  const f = fixtures();
  const r = await render(f);
  try {
    await r.waitFor(() => r.query('[data-testid=pg-diff] .pg-change'));
    // Header and protocol tabs (the service serves two protocols).
    assert.ok(r.text().includes(`Plan 격차 · ${SVC}`));
    assert.equal(r.textOf(r.query('[data-testid=pg-revision]')), `리비전 ${plan.revision}`);
    assert.ok(r.query(`a[href="#/runs/${RUN}/services/${SVC}"]`), 'back link to the service page');
    const tabs = r.queryAll('[role=tab]');
    assert.equal(tabs.length, plan.protocols.length);
    assert.ok(r.textOf(tabs[0]).includes(`${STORE.name} (${STORE.from} → ${STORE.to})`), r.textOf(tabs[0]));
    const meta = r.textOf(r.query('[data-testid=pg-meta]'));
    assert.ok(meta.includes(STORE.from) && meta.includes(STORE.to) && meta.includes('업그레이드 필요'), meta);

    // Diff summary chips = the recorded catalog diff summary.
    const chips = r.textOf(r.query('[data-testid=pg-diff-summary]'));
    const s = storeDiff.summary;
    for (const part of [`추가 ${s.added}`, `삭제 ${s.removed}`, `변경 ${s.changed}`, `호환성 깨짐 ${s.breaking}`]) assert.ok(chips.includes(part), chips);
    // First section header and first change rows carry the Designer change colour classes.
    const first = storeDiff.changes[0];
    const sec = [...r.query('[data-testid=pg-diff] .pg-sec').children].map((el) => r.textOf(el));
    assert.deepEqual(sec, ['정보', String(storeDiff.changes.filter((c) => c.section === first.section).length)]);
    const rows = r.queryAll('[data-testid=pg-diff] .pg-change');
    assert.ok(rows[0].classList.contains(`pg-change-${first.kind}`));
    assert.ok(r.textOf(rows[0]).includes(first.location));
    const removed = storeDiff.changes.find((c) => c.kind === 'removed' && c.breaking);
    const removedRow = rows.find((el) => r.textOf(el).includes(removed.location));
    assert.ok(removedRow?.classList.contains('pg-change-removed'), 'removed change row');
    assert.ok(r.textOf(removedRow).includes('호환성 깨짐'));
    assert.equal(r.textOf(removedRow.querySelector('.pg-icon')), '−');

    // Breaking only: every visible change is breaking.
    await r.click(r.query('[data-testid=pg-diff-card] input[type=checkbox]'));
    const breakingRows = r.queryAll('[data-testid=pg-diff] .pg-change');
    assert.ok(breakingRows.length > 0);
    assert.ok(breakingRows.every((el) => el.querySelector('.pg-badge-breaking')), 'only breaking rows');

    // Cause matrix: groups of the plan causes, most affected first.
    const expected = expectedCauses(storeProto);
    const cRows = causeRows(r);
    assert.ok(cRows.length > 0);
    assert.equal(r.textOf(r.query('[data-testid=pg-matrix-card] .pg-tools .pg-note')), `${expected.length} / ${expected.length}`);
    const top = expected[0];
    assert.equal(cRows[0].dataset.location, top.c.location);
    assert.ok(r.textOf(cRows[0]).includes(String(top.ops.size)));
    assert.ok(r.textOf(cRows[0]).includes(top.c.via === 'global' ? '전역' : top.c.via ? `모델 ${top.c.via}` : '직접'));
    await r.click(cRows[0]);
    const detail = await r.waitFor(() => r.query('[data-testid=pg-cause-detail]'));
    assert.ok(r.textOf(detail).includes(`영향받는 operation (${top.ops.size})`));
    for (const key of top.ops) assert.ok(r.textOf(detail).includes(key), key);
    const firstOp = storeProto.operations.find((o) => o.key === [...top.ops][0]);
    const detailRow = [...detail.querySelectorAll('tbody tr')][0];
    assert.ok(r.textOf(detailRow).includes(firstOp.classification) && r.textOf(detailRow).includes(firstOp.decision));

    // Operation filter (reverse direction): only causes of that operation.
    const removedOp = storeProto.operations.find((o) => o.classification === 'removed');
    await r.type(select(r, 'Operation'), removedOp.key);
    const filtered = causeRows(r);
    assert.equal(filtered.length, removedOp.causes.length);
    assert.equal(filtered[0].dataset.location, removedOp.causes[0].location);
    assert.ok(filtered[0].classList.contains('pg-change-removed'));

    // Second protocol: its diff is requested and rendered.
    await r.click(tabs[1]);
    await r.waitFor(() => r.textOf(r.query('[data-testid=pg-diff-summary]') || r.container).includes(`추가 ${walletDiff.summary.added}`));
    assert.ok(r.requests.some((q) => q.url.includes(`/catalog/protocols/${WALLET.protocolId}/diff`)));
    const wTop = expectedCauses(plan.protocols.find((p) => p.protocolId === WALLET.protocolId))[0];
    await r.waitFor(() => causeRows(r)[0]?.dataset.location === wTop.c.location);
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('PlanGapPage: policy dryRun preview shows the changed decisions, apply recompiles (owner/admin)', async () => {
  const f = fixtures();
  const r = await render(f);
  try {
    await r.waitFor(() => select(r, 'changedPolicy'));
    assert.equal(select(r, 'changedPolicy').value, plan.policies.changedPolicy);
    assert.equal(select(r, 'changeSensitivity').value, plan.policies.changeSensitivity);
    assert.ok(!r.query('[data-testid=pg-owner-only]'), 'the local admin owns the run');
    const btn = (label) => r.byText(label, 'button');
    assert.equal(btn('판정 미리보기').disabled, true, 'nothing changed yet');
    assert.ok([...select(r, 'changedPolicy').options].some((o) => o.value === 'adapt'));

    for (const [k, v] of Object.entries(rec.preview.request.simulation)) await r.type(select(r, k), v);
    assert.ok(r.text().includes('바뀐 정책: '));
    await r.click(btn('판정 미리보기'));
    const panel = await r.waitFor(() => r.query('[data-testid=pg-preview]'));
    assert.ok(sameJson(f.state.posts.at(-1), rec.preview.request));

    // Expected: operations whose decision or classification differs between the plan and the recorded preview.
    const before = new Map(plan.protocols.flatMap((p) => p.operations.map((o) => [`${p.protocolId} ${o.key}`, o])));
    const changed = rec.preview.body.preview.protocols.flatMap((p) => p.operations
      .filter((o) => { const b = before.get(`${p.protocolId} ${o.key}`); return !b || b.decision !== o.decision || b.classification !== o.classification; })
      .map((o) => ({ ...o, protocolName: p.name })));
    assert.ok(changed.length > 0);
    assert.ok(r.textOf(panel).includes(`판정이 바뀌는 operation: ${changed.length}개`), r.textOf(panel));
    const removedOp = changed.find((o) => o.classification === 'removed');
    const row = await r.waitFor(() => r.queryAll('[data-testid=pg-preview-rows] [role=row][data-op]').find((el) => el.dataset.op === removedOp.key));
    const old = before.get(`${plan.protocols.find((p) => p.name === removedOp.protocolName).protocolId} ${removedOp.key}`);
    assert.ok(r.textOf(row).includes(`${old.decision}→${removedOp.decision}`), r.textOf(row));
    // Decision counts before / after.
    const count = (p, d) => p.protocols.flatMap((x) => x.operations).filter((o) => o.decision === d).length;
    const bypassRow = [...r.query('[data-testid=pg-counts]').querySelectorAll('tbody tr')].find((tr) => r.textOf(tr).startsWith('bypass'));
    assert.deepEqual(cells(r, bypassRow), ['bypass', String(count(plan, 'bypass')), String(count(rec.preview.body.preview, 'bypass'))]);

    // Apply: recompile without dryRun, then the page shows the new revision from the reloaded plan.
    await r.click(btn('적용 (재컴파일)'));
    await r.waitFor(() => r.query('[role=status]'));
    assert.ok(sameJson(f.state.posts.at(-1), rec.apply.request));
    assert.equal(r.textOf(r.query('[role=status]')), `리비전 ${rec.apply.body.revision}으로 적용했습니다.`);
    await r.waitFor(() => r.textOf(r.query('[data-testid=pg-revision]')) === `리비전 ${rec.afterApply.plan.body.revision}`);
    assert.equal(select(r, 'changedPolicy').value, rec.afterApply.plan.body.policies.changedPolicy);
    assert.ok(!r.query('[data-testid=pg-preview]'), 'preview cleared after apply');
    assert.ok(r.text().includes('바뀐 정책이 없습니다.'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('PlanGapPage: adapt + impact preview, reset, and a plan.updated event reloads the plan', async () => {
  const f = fixtures();
  const r = await render(f);
  try {
    await r.waitFor(() => select(r, 'changedPolicy'));
    for (const [k, v] of Object.entries(rec.previewAdapt.request.simulation)) await r.type(select(r, k), v);
    await r.click(r.byText('판정 미리보기', 'button'));
    await r.waitFor(() => r.query('[data-testid=pg-counts]'));
    assert.ok(sameJson(f.state.posts.at(-1), rec.previewAdapt.request));
    const adaptN = rec.previewAdapt.body.preview.protocols.flatMap((p) => p.operations).filter((o) => o.decision === 'adapt').length;
    assert.ok(adaptN > 0);
    const adaptRow = [...r.query('[data-testid=pg-counts]').querySelectorAll('tbody tr')].find((tr) => r.textOf(tr).startsWith('adapt'));
    assert.deepEqual(cells(r, adaptRow), ['adapt', '0', String(adaptN)]);

    await r.click(r.byText('되돌리기', 'button'));
    assert.equal(select(r, 'changedPolicy').value, plan.policies.changedPolicy);
    assert.ok(!r.query('[data-testid=pg-preview]'));

    const gets = () => r.requests.filter((q) => q.method === 'GET' && q.url.endsWith(`/services/${SVC}/plan`)).length;
    const n = gets();
    await r.sse(RUN).emit('plan.updated', { serviceId: 'other', revision: 9, reason: 'recompile' });
    await r.flush(20);
    assert.equal(gets(), n, 'another service: no reload');
    await r.sse(RUN).emit('plan.updated', { serviceId: SVC, revision: 2, reason: 'recompile' });
    await r.waitFor(() => gets() > n);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('PlanGapPage: a member who does not own the run cannot preview or apply', async () => {
  const me = clone(R['GET /api/sim/me'].body);
  me.user = { ...me.user, id: 'u-someone-else', email: 'bob@team.test', name: 'Bob', role: 'member' };
  const f = fixtures({ me });
  const r = await render(f);
  try {
    await r.waitFor(() => r.query('[data-testid=pg-owner-only]'));
    assert.equal(select(r, 'changedPolicy').disabled, true);
    assert.equal(r.byText('적용 (재컴파일)', 'button'), null);
    assert.equal(r.byText('판정 미리보기', 'button'), null);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('PlanGapPage: a recompile error (run not active) is shown', async () => {
  const f = fixtures({ applyResponse: { ...rec.applyStopped, request: rec.apply.request } });
  const r = await render(f);
  try {
    await r.waitFor(() => select(r, 'changedPolicy'));
    for (const [k, v] of Object.entries(rec.apply.request.simulation)) await r.type(select(r, k), v);
    await r.click(r.byText('적용 (재컴파일)', 'button'));
    const banner = await r.waitFor(() => r.query('[data-testid=pg-policy] .error-banner'));
    assert.ok(r.textOf(banner).includes(`(${rec.applyStopped.body.code})`), r.textOf(banner));
    assert.ok(!r.query('[role=status]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('PlanGapPage: English, narrow width', async () => {
  const f = fixtures();
  const r = await render(f, { lang: 'en', width: 760 });
  try {
    await r.waitFor(() => r.query('[data-testid=pg-diff] .pg-change'));
    assert.ok(r.text().includes('S ↔ T diff'));
    assert.ok(r.text().includes('Cause → affected operations'));
    assert.ok(r.text().includes(`${storeDiff.summary.added} added`));
    assert.ok(r.byText('Preview decisions', 'button'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('PlanGapPage: renders without errors when every endpoint answers 404', async () => {
  const notFound = async (url, init) => {
    try {
      return await fixtureFetch({})(url, init);
    } catch (err) {
      if (!(err instanceof UnmatchedRequestError)) throw err;
      return new Response(JSON.stringify({ error: 'not found', code: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
  };
  const r = await renderPage('pages/PlanGapPage.jsx', { props: { runId: 'nope', serviceId: 'api' }, fetch: notFound });
  try {
    await r.waitFor(() => r.query('.error-banner'));
    assert.ok(r.text().includes('이 서비스의 Plan이 없습니다.'));
    assert.equal(r.query('[data-testid=pg-policy]'), null);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ServicePage header links to the Plan / gap page', async () => {
  const known = fixtureFetch({ [`GET ${RUN_PATH}`]: R[`GET ${RUN_PATH}`] });
  // Endpoints of the other service-page tabs are not part of this recording: they answer 404 like an empty server.
  const fetch = async (url, init) => {
    try {
      return await known(url, init);
    } catch (err) {
      if (!(err instanceof UnmatchedRequestError)) throw err;
      return new Response(JSON.stringify({ error: 'not found', code: 'not_found' }), { status: 404, headers: { 'content-type': 'application/json' } });
    }
  };
  const r = await renderPage('pages/ServicePage.jsx', { props: { runId: RUN, serviceId: SVC }, fetch });
  try {
    const link = await r.waitFor(() => r.query(`a[href="#/runs/${RUN}/services/${SVC}/plan"]`));
    assert.equal(r.textOf(link), 'Plan 격차');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
