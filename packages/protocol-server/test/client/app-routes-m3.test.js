// App route test: M3 page stubs and navigation, plus existing routes still resolving.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, fixtureFetch, loadFixture, renderPage } from './harness.js';

const me = loadFixture('me');
const images = loadFixture('images');
const runs = loadFixture('runs');
const RUN = 'run-1';

function fixtures() {
  return fixtureFetch({
    'GET /api/sim/me': me,
    'GET /api/sim/health': { ok: true },
    'GET /api/sim/images': images,
    'GET /api/sim/runs?*': runs,
  });
}

async function renderHash(hash) {
  return renderPage('App.jsx', { hash, fetch: fixtures() });
}

const CASES = [
  ['#/readiness', '준비도'],
  ['#/compat', '호환성'],
  ['#/archives', '아카이브'],
  [`#/runs/${RUN}/traces/t-1`, '트레이스'],
  [`#/runs/${RUN}/services/api/plan`, 'Plan 격차'],
];

for (const [hash, title] of CASES) {
  test(`App route ${hash} shows the stub page`, async () => {
    const r = await renderHash(hash);
    try {
      const h = await r.waitFor(() => r.query('main h2'));
      assert.equal(h.textContent, title);
      assert.ok(r.text().includes('준비 중'));
    } finally {
      await r.unmount();
    }
    assertNoErrors(r);
  });
}

test('nav links to the M3 pages are present', async () => {
  const r = await renderHash('#/readiness');
  try {
    await r.waitFor(() => r.query('main h2'));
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
    assert.ok(!r.text().includes('준비 중'));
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
