// App route test: the M3 routes resolve to their own pages (not the runs fallback) and render without errors,
// the M3 nav links exist, and existing routes still resolve. Feature tasks fill the pages in, so only routing is
// asserted here; endpoints the pages call that have no fixture answer 404 like an empty server would.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, fixtureFetch, loadFixture, renderPage, UnmatchedRequestError } from './harness.js';

const me = loadFixture('me');
const images = loadFixture('images');
const runs = loadFixture('runs');
const RUN = 'run-1';

function fixtures() {
  const known = fixtureFetch({
    'GET /api/sim/me': me,
    'GET /api/sim/health': { ok: true },
    'GET /api/sim/images': images,
    'GET /api/sim/runs?*': runs,
  });
  return async (url, init) => {
    try {
      return await known(url, init);
    } catch (err) {
      if (!(err instanceof UnmatchedRequestError)) throw err;
      return new Response(JSON.stringify({ error: 'not found', code: 'not_found' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }
  };
}

async function renderHash(hash) {
  return renderPage('App.jsx', { hash, fetch: fixtures() });
}

/** The runs page is the fallback for unknown routes; an M3 route must not end up there. */
const isRunsFallback = (r) => [...r.queryAll('main h1, main h2')].some((h) => h.textContent.trim() === '실행 목록');

const M3_ROUTES = ['#/readiness', '#/compat', '#/archives', `#/runs/${RUN}/traces/t-1`, `#/runs/${RUN}/services/api/plan`, '#/protocols/p-1/versions/1.0.0'];

for (const hash of M3_ROUTES) {
  test(`App route ${hash} renders its own page`, async () => {
    const r = await renderHash(hash);
    try {
      await r.waitFor(() => (r.query('main') && r.text().trim().length > 0 ? true : null));
      await r.flush(50);
      assert.ok(!isRunsFallback(r), `${hash} fell back to the runs page`);
    } finally {
      await r.unmount();
    }
    assertNoErrors(r);
  });
}

test('nav links to the M3 pages are present', async () => {
  const r = await renderHash('#/images');
  try {
    await r.waitFor(() => (r.text().includes('총 사용 용량') ? true : null));
    for (const [href, label] of [['#/readiness', '준비도'], ['#/compat', '호환성'], ['#/archives', '아카이브']]) {
      const a = r.query(`nav a[href="${href}"]`);
      assert.ok(a, href);
      assert.equal(a.textContent, label);
    }
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('existing routes still work', async () => {
  const r = await renderHash('#/images');
  try {
    await r.waitFor(() => (r.text().includes('총 사용 용량') ? true : null));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
  const r2 = await renderHash('#/nonexistent/x');
  try {
    await r2.waitFor(() => (r2.query('main .runs, main table, main h2') ? true : null));
  } finally {
    await r2.unmount();
  }
});
