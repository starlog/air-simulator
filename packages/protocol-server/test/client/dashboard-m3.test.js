// Run dashboard M3 render tests (§S6 swap, §S7 target update + approve, §S13 layout overrides) against the real
// responses and SSE frames recorded by record-dashboard-m3.mjs (fixtures/dashboard-m3.json): per-card swap with
// progress from SSE 'swap', the swap history from run.swaps, the 'T 갱신 가능' badge from services.targetUpdate and
// alert target-update with the approve button (POST .../plan/recompile { targetVersions }), and the layout editing
// mode saved with PUT .../layout/overrides. Derived documents copy recorded values and keep their shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const fx = loadFixture('dashboard-m3');
const R = fx.responses;
const FRAMES = fx.frames;
const RUN_ID = fx._recorded.runId;
const PAGE = 'pages/RunDashboardPage.jsx';
const owner = loadFixture('me').body.user;
const member = { ...clone(owner), id: `${owner.id.slice(0, -4)}beef`, email: 'bob@team.test', name: 'Bob' };
const BASE = `/api/sim/runs/${RUN_ID}`;

const res = (key) => {
  assert.ok(R[key], `recorded response "${key}"`);
  return clone(R[key]);
};
const body = (key) => res(key).body;

/** Recorded run doc right after the first swap finished: the 'swap running' snapshot with the final record. */
function runAfterFirstSwap() {
  const run = body('GET run (swap running)');
  const final = body('GET run (target update)').swaps[0];
  assert.equal(run.swaps[0].swapId, final.swapId);
  run.swaps = [final];
  run.services.find((s) => s.serviceId === 'store-api').status = body('GET run (target update)').services.find((s) => s.serviceId === 'store-api').status;
  return run;
}

/**
 * Stateful fixture server: GET run / layout serve state.run / state.layout (recorded documents), metrics and
 * coverage are the recorded bodies, and `handlers` answer the writes (request bodies are collected in `writes`).
 */
function server({ run = body('GET run (initial)'), layout = body('GET layout (initial)'), handlers = {} } = {}) {
  const state = { run, layout, writes: [] };
  const write = (method, path) => (req) => {
    state.writes.push({ method, path, body: req.body });
    const h = handlers[`${method} ${path}`];
    if (!h) throw new Error(`unexpected ${method} ${path}`);
    return typeof h === 'function' ? h(req, state) : h;
  };
  const fetch = fixtureFetch({
    [`GET ${BASE}`]: () => ({ status: 200, body: clone(state.run) }),
    [`GET ${BASE}/layout`]: () => ({ status: 200, body: clone(state.layout) }),
    [`GET ${BASE}/metrics?*`]: (req) => {
      const g = req.query.get('groupBy');
      if (g === 'serviceId,operationKey,decision,statusClass,direction') return res('GET metrics ops');
      if (g === 'serviceId,peer,direction') return res('GET metrics peers');
      throw new Error(`unexpected metrics query ${req.url}`);
    },
    [`GET ${BASE}/coverage`]: () => res('GET coverage'),
    ...Object.fromEntries(Object.keys(handlers).map((k) => {
      const [method, path] = k.split(' ');
      return [`${method} ${BASE}${path}`, write(method, path)];
    })),
  });
  return { state, fetch };
}

const cardEl = (r, id) => r.query(`.dash-card[data-service="${id}"]`);
const buttonIn = (r, el, text) => [...el.querySelectorAll('button')].find((b) => r.textOf(b) === text) || null;
const framesOf = (swapId) => FRAMES.filter((f) => f.type === 'swap' && f.data.swapId === swapId);

test('fixture: recorded responses have the shapes the page renders', () => {
  assert.equal(res('POST swap (image)').status, 202);
  assert.deepEqual(Object.keys(body('POST swap (image)')), ['swapId']);
  assert.equal(res('POST swap (metadata-missing)').status, 422);
  const swaps = body('GET run (overrides)').swaps;
  assert.deepEqual(swaps.map((s) => s.status), ['done', 'rolled-back', 'done']);
  assert.equal(swaps[2].to.virtual, true);
  const upd = body('GET run (target update)').services.find((s) => s.serviceId === 'store-api').targetUpdate;
  assert.deepEqual(Object.keys(upd).sort(), ['available', 'current', 'detectedAt', 'protocolId']);
  assert.deepEqual(Object.keys(body('POST recompile (approve)')).sort(), ['plan', 'revision']);
  assert.ok(FRAMES.some((f) => f.type === 'alert' && f.data.kind === 'target-update'));
  assert.deepEqual(Object.keys(body('PUT layout overrides')).sort(), ['layout', 'layoutOverrides']);
});

test('swap: owner swaps an image from the card, a refused swap shows the server error, SSE swap drives the progress badge and the history', async () => {
  const swapId = body('POST swap (image)').swapId;
  let first = true;
  const srv = server({
    handlers: {
      'POST /services/store-api/swap': (req, state) => {
        if (first) {
          first = false;
          return res('POST swap (metadata-missing)');
        }
        state.run = body('GET run (swap running)');
        return res('POST swap (image)');
      },
    },
  });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => cardEl(r, 'store-api') && r.sse(RUN_ID).sources.length > 0);
    assert.equal(r.query('[data-testid="swap-timeline"]'), null, 'no swaps yet');
    // Every card of the owner has a swap button; the form opens on the card.
    assert.equal(r.queryAll('.dash-card').filter((c) => buttonIn(r, c, '교체')).length, r.queryAll('.dash-card').length);
    await r.click(buttonIn(r, cardEl(r, 'store-api'), '교체'));
    const form = cardEl(r, 'store-api').querySelector('[data-testid="swap-form"]');
    assert.ok(form);
    assert.ok(buttonIn(r, form, '가상으로 전환'), 'a real service can become virtual');

    // Refused: the 422 message stays in the form, nothing else changes.
    await r.type('.dash-card[data-service="store-api"] input[name="image"]', 'aircode/store-api:nometa');
    await r.click(buttonIn(r, form, '교체 시작'));
    await r.waitFor(() => cardEl(r, 'store-api').querySelector('.dash-swap-form [role="alert"]'));
    assert.ok(r.textOf(cardEl(r, 'store-api').querySelector('.dash-swap-form [role="alert"]')).includes('metadata-missing'));
    assert.deepEqual(srv.state.writes[0].body, { image: 'aircode/store-api:nometa' });

    // Accepted: 202 { swapId } -> 'swapping' badge at once, the form closes.
    await r.type('.dash-card[data-service="store-api"] input[name="image"]', 'aircode/store-api:3.6.0');
    await r.click(buttonIn(r, cardEl(r, 'store-api').querySelector('.dash-swap-form'), '교체 시작'));
    await r.waitFor(() => cardEl(r, 'store-api').querySelector('[data-swap-status="running"]'));
    assert.deepEqual(srv.state.writes[1].body, { image: 'aircode/store-api:3.6.0' });
    assert.equal(cardEl(r, 'store-api').querySelector('[data-testid="swap-form"]'), null);
    assert.equal(r.textOf(cardEl(r, 'store-api').querySelector('.dash-swap-badge')), '교체 중');
    assert.equal(buttonIn(r, cardEl(r, 'store-api'), '교체').disabled, true, 'no second swap while one runs');
    // The run reload shows the running entry in the history.
    await r.waitFor(() => r.query(`[data-testid="swap-timeline"] [data-swap="${swapId}"][data-status="running"]`));

    // The recorded SSE frames of this swap, then the run document after it finished.
    srv.state.run = runAfterFirstSwap();
    for (const f of FRAMES.slice(FRAMES.findIndex((x) => x.type === 'swap' && x.data.swapId === swapId))) {
      await r.sse(RUN_ID).emit(f.type, f.data);
      if (f.type === 'swap' && f.data.status !== 'running') break;
    }
    assert.equal(framesOf(swapId).at(-1).data.status, 'done');
    assert.equal(r.textOf(cardEl(r, 'store-api').querySelector('.dash-swap-badge')), '교체 완료');
    await r.waitFor(() => r.query(`[data-testid="swap-timeline"] [data-swap="${swapId}"][data-status="done"]`));
    const row = r.query(`[data-swap="${swapId}"]`);
    assert.ok(r.textOf(row).includes('store-api:3.4.1 → store-api:3.6.0'), r.textOf(row));
    assert.ok(r.textOf(row).includes(owner.email));
    assert.ok(r.textOf(row).includes('교체 완료'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('swap: rolled-back SSE shows the error on the card; the history lists every recorded swap (virtual target too)', async () => {
  const srv = server({ run: runAfterFirstSwap() });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => cardEl(r, 'store-api') && r.sse(RUN_ID).sources.length > 0);
    const bad = body('POST swap (crashing image)').swapId;
    const frames = framesOf(bad);
    assert.deepEqual(frames.map((f) => f.data.status), ['running', 'rolled-back']);
    srv.state.run = body('GET run (target update)');
    await r.sse(RUN_ID).emit('swap', frames[0].data);
    assert.equal(r.textOf(cardEl(r, 'store-api').querySelector('.dash-swap-badge')), '교체 중');
    await r.sse(RUN_ID).emit('swap', frames[1].data);
    assert.equal(r.textOf(cardEl(r, 'store-api').querySelector('.dash-swap-badge')), '교체 롤백됨');
    const alert = cardEl(r, 'store-api').querySelector('.dash-swap-error');
    assert.ok(r.textOf(alert).includes(frames[1].data.error.message));
    assert.ok(r.textOf(alert).includes('swap-unhealthy'));

    await r.waitFor(() => r.queryAll('[data-testid="swap-timeline"] [data-swap]').length === 3);
    const ids = r.queryAll('[data-testid="swap-timeline"] [data-swap]').map((x) => x.getAttribute('data-swap'));
    const recorded = srv.state.run.swaps;
    assert.deepEqual(ids, [...recorded].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).map((s) => s.swapId), 'newest first');
    const rolled = r.query(`[data-swap="${bad}"]`);
    assert.ok(r.textOf(rolled).includes('교체 롤백됨'));
    assert.ok(r.textOf(rolled).includes('swap-unhealthy'));
    assert.ok(rolled.querySelector('.pill-rolled-back'));
    const virt = r.query(`[data-swap="${recorded[2].swapId}"]`);
    assert.ok(r.textOf(virt).includes('postgres:16 → 가상'), r.textOf(virt));
    assert.ok(!r.query('.dash-swaps').classList.contains('narrow'));
    assert.ok(r.query('.dash-shead'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('swap: virtual swap of a real service posts { virtual: true }; a virtual service offers only an image', async () => {
  const srv = server({ handlers: { 'POST /services/store-db/swap': () => res('POST swap (virtual)') } });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => cardEl(r, 'ledger') && cardEl(r, 'store-db'));
    await r.click(buttonIn(r, cardEl(r, 'ledger'), '교체'));
    assert.ok(cardEl(r, 'ledger').querySelector('[data-testid="swap-form"]'));
    assert.equal(buttonIn(r, cardEl(r, 'ledger'), '가상으로 전환'), null, 'already virtual');
    await r.click(buttonIn(r, cardEl(r, 'ledger'), '취소'));
    assert.equal(cardEl(r, 'ledger').querySelector('[data-testid="swap-form"]'), null);

    await r.click(buttonIn(r, cardEl(r, 'store-db'), '교체'));
    await r.click(buttonIn(r, cardEl(r, 'store-db'), '가상으로 전환'));
    await r.waitFor(() => cardEl(r, 'store-db').querySelector('[data-swap-status="running"]'));
    assert.deepEqual(srv.state.writes.map((w) => [w.method, w.path, w.body]), [['POST', '/services/store-db/swap', { virtual: true }]]);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('swap: a page opened during a swap shows it from run.swaps', async () => {
  const srv = server({ run: body('GET run (swap running)') });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => cardEl(r, 'store-api')?.querySelector('[data-swap-status="running"]'));
    assert.equal(buttonIn(r, cardEl(r, 'store-api'), '교체').disabled, true);
    assert.equal(cardEl(r, 'store-web').querySelector('.dash-swap-badge'), null);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('target update: SSE alert shows the badge at once, approve recompiles with targetVersions and the badge goes away', async () => {
  const alert = FRAMES.find((f) => f.type === 'alert' && f.data.kind === 'target-update').data;
  const approved = body('POST recompile (approve)');
  const srv = server({
    run: runAfterFirstSwap(),
    handlers: {
      'POST /services/store-api/plan/recompile': (req, state) => {
        state.run = body('GET run (approved)');
        return res('POST recompile (approve)');
      },
    },
  });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => cardEl(r, 'store-api') && r.sse(RUN_ID).sources.length > 0);
    assert.equal(r.query('[data-testid="target-update"]'), null);
    // The watcher stores services.targetUpdate before publishing the alert.
    srv.state.run = body('GET run (target update)');
    srv.state.layout = body('GET layout (target update)');
    await r.sse(RUN_ID).emit('alert', alert);
    const box = () => cardEl(r, 'store-api').querySelector('[data-testid="target-update"]');
    assert.ok(box(), 'badge at once from the SSE alert');
    assert.ok(r.textOf(box()).includes('T 갱신 가능'));
    assert.ok(r.textOf(box()).includes(`Online Store API ${alert.current} → ${alert.available}`), r.textOf(box()));
    // After the run reload the stored targetUpdate keeps it (one entry per protocol).
    await r.waitFor(() => r.requests.filter((q) => q.url === BASE).length >= 2);
    await r.flush(20);
    assert.equal(box().querySelectorAll('.dash-tupdate-versions > span').length, 1);

    await r.click(buttonIn(r, box(), '승인'));
    await r.waitFor(() => r.query('.dash-notice'));
    const w = srv.state.writes.find((x) => x.path === '/services/store-api/plan/recompile');
    assert.deepEqual(w.body, { targetVersions: { [alert.protocolId]: alert.available } });
    assert.equal(r.textOf(r.query('.dash-notice')), `store-api: 새 T 적용 완료 (플랜 rev ${approved.revision})`);
    await r.waitFor(() => !cardEl(r, 'store-api').querySelector('[data-testid="target-update"]'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('target update: stored on load; a refused approve shows the server error; members see the badge without approve', async () => {
  const srv = server({
    run: body('GET run (target update)'),
    layout: body('GET layout (target update)'),
    handlers: { 'POST /services/store-api/plan/recompile': () => res('POST recompile (version-not-found)') },
  });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => cardEl(r, 'store-api')?.querySelector('[data-testid="target-update"]'));
    await r.click(buttonIn(r, cardEl(r, 'store-api'), '승인'));
    await r.waitFor(() => r.query('.error-banner'));
    assert.ok(r.textOf(r.query('.error-banner')).includes('version-not-found'));
    assert.ok(cardEl(r, 'store-api').querySelector('[data-testid="target-update"]'), 'kept after a failure');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);

  const srv2 = server({ run: body('GET run (target update)'), layout: body('GET layout (target update)') });
  const m = await renderPage(PAGE, { width: 420, props: { runId: RUN_ID, me: member }, fetch: srv2.fetch });
  try {
    await m.waitFor(() => cardEl(m, 'store-api')?.querySelector('[data-testid="target-update"]'));
    assert.equal(buttonIn(m, cardEl(m, 'store-api'), '승인'), null);
    assert.equal(m.queryAll('.dash-card button').filter((b) => m.textOf(b) === '교체').length, 0);
    assert.equal(m.byText('레이아웃 편집', 'button'), null);
    // The swap history is visible to everybody (two-line rows at a narrow width).
    await m.waitFor(() => m.queryAll('[data-testid="swap-timeline"] [data-swap]').length === 3);
    assert.ok(m.query('.dash-swaps').classList.contains('narrow'));
    assert.equal(m.query('.dash-shead'), null);
  } finally {
    await m.unmount();
  }
  assertNoErrors(m);
});

test('layout editing: size, order, hide and reuse for the config name are saved with PUT layout/overrides', async () => {
  const saved = body('PUT layout overrides');
  let fail = true;
  const srv = server({
    run: body('GET run (approved)'),
    handlers: {
      'PUT /layout/overrides': (req, state) => {
        if (fail) {
          fail = false;
          return res('PUT layout overrides (invalid)');
        }
        state.run = body('GET run (overrides)');
        state.layout = body('GET layout (overrides)');
        return res('PUT layout overrides');
      },
    },
  });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => cardEl(r, 'store-api') && r.byText('레이아웃 편집', 'button'));
    const before = r.queryAll('.dash-card').map((c) => c.getAttribute('data-service'));
    await r.click(r.byText('레이아웃 편집', 'button'));
    const rows = () => r.queryAll('.dash-le-row').map((x) => x.getAttribute('data-service'));
    assert.deepEqual(rows(), before, 'editor lists the cards in layout order');
    assert.equal(r.byText('레이아웃 편집', 'button'), null);
    const name = srv.state.run.config.name;
    assert.ok(r.text().includes(`이 구성 이름(${name})에 재사용`));

    // store-api: full row and first; store-db hidden; reuse for the config name.
    await r.type('select[name="size-store-api"]', 'l');
    while (rows()[0] !== 'store-api') await r.click(r.query('button[aria-label="store-api 위로"]'));
    assert.equal(r.query('button[aria-label="store-api 위로"]').disabled, true);
    await r.click('input[name="hidden-store-db"]');
    await r.click('input[name="reuseForName"]');
    assert.ok(r.query('.dash-le-row[data-service="store-db"]').classList.contains('is-hidden'));

    // The first save is refused (recorded 400): the editor stays open with the message.
    await r.click(r.byText('저장', 'button'));
    await r.waitFor(() => r.query('[data-testid="layout-editor"] [role="alert"]'));
    assert.ok(r.textOf(r.query('[data-testid="layout-editor"] [role="alert"]')).includes('invalid-request'));

    await r.click(r.byText('저장', 'button'));
    await r.waitFor(() => !r.query('[data-testid="layout-editor"]'));
    const put = srv.state.writes.at(-1);
    assert.equal(put.method, 'PUT');
    assert.equal(put.body.reuseForName, true);
    assert.deepEqual(put.body.cards['store-api'], { size: 'l', order: 1 });
    const edited = ['store-api', ...before.filter((id) => id !== 'store-api')];
    assert.deepEqual(put.body.cards['store-db'], { order: edited.indexOf('store-db') + 1, hidden: true });
    assert.deepEqual(Object.keys(put.body.cards).sort(), [...edited].sort(), 'the new order of every card');
    assert.equal(put.body.cards.ledger.hidden, undefined);
    for (const c of Object.values(put.body.cards)) {
      assert.ok(Object.keys(c).every((k) => ['size', 'order', 'hidden'].includes(k)));
    }

    // The recorded response layout is rendered at once: store-api first and full row, store-db gone.
    assert.equal(r.textOf(r.query('.dash-notice')), '레이아웃을 저장했습니다.');
    const order = saved.layout.groups.flatMap((g) => g.cards.map((c) => c.serviceId));
    assert.deepEqual(r.queryAll('.dash-card').map((c) => c.getAttribute('data-service')), order);
    assert.equal(order[0], 'store-api');
    assert.equal(cardEl(r, 'store-db'), null);
    assert.equal(cardEl(r, 'store-api').getAttribute('data-span'), 'full');

    // Editing again starts from the saved state (store-db hidden, reuse checked).
    await r.click(r.byText('레이아웃 편집', 'button'));
    assert.equal(r.query('input[name="hidden-store-db"]').checked, true);
    assert.equal(r.query('input[name="reuseForName"]').checked, true);
    assert.equal(r.query('select[name="size-store-api"]').value, 'l');
    await r.click(r.byText('취소', 'button'));
    assert.equal(r.query('[data-testid="layout-editor"]'), null);
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('stopped run: no swap / approve actions, the badge and history stay visible', async () => {
  const run = body('GET run (target update)');
  run.status = 'stopped';
  const srv = server({ run, layout: body('GET layout (target update)') });
  const r = await renderPage(PAGE, { props: { runId: RUN_ID, me: owner }, fetch: srv.fetch });
  try {
    await r.waitFor(() => cardEl(r, 'store-api')?.querySelector('[data-testid="target-update"]'));
    assert.equal(r.queryAll('.dash-card button').filter((b) => ['교체', '승인'].includes(r.textOf(b))).length, 0);
    await r.waitFor(() => r.queryAll('[data-testid="swap-timeline"] [data-swap]').length === 3);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
