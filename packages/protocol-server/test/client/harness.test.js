// Self-tests of the render harness: server objects rendered as React children (React error #31, the
// M1.5 crash class), console.error and unmatched requests must fail; fixtureFetch matching rules; fake SSE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLIENT_SRC, assertNoErrors, fixtureFetch, loadFixture, renderComponent, renderPage } from './harness.js';

const image = loadFixture('image-detail').body;

test('rendering a server object as a React child is reported as a failure', async () => {
  // KeyValue renders values as children: passing the recorded uploadedBy object ({ id, email }) directly
  // is exactly the M1.5 bug (ImagesPage / BaselinesPage crashed with React error #31).
  assert.equal(typeof image.uploadedBy, 'object');
  const r = await renderComponent('components/ui.jsx', 'KeyValue', { items: [['uploader', image.uploadedBy]] });
  try {
    assert.ok(r.errors.length > 0, 'an error is captured');
    assert.ok(r.errors.some((e) => /Objects are not valid as a React child/.test(e.message)), JSON.stringify(r.errors.map((e) => e.message)));
    assert.throws(() => assertNoErrors(r), /Objects are not valid as a React child/);
    await assert.rejects(r.waitFor(() => true), /page reported errors/);
  } finally {
    await r.unmount();
  }
});

test('the same component with string values renders cleanly', async () => {
  const r = await renderComponent('components/ui.jsx', 'KeyValue', { items: [['uploader', image.uploadedBy.email]] });
  try {
    await r.waitFor(() => r.text().includes(image.uploadedBy.email));
    assert.equal(r.query('dt').textContent, 'uploader');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('a page component (temp module outside client/src) that renders an object fails, and console.error fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'airsim-harness-selftest-'));
  try {
    const file = join(dir, 'Bad.jsx');
    writeFileSync(file, [
      "import { useEffect, useState } from 'react';",
      'export default function Bad({ load }) {',
      '  const [img, setImg] = useState(null);',
      "  useEffect(() => { fetch('/api/sim/images/x').then((r) => r.json()).then(setImg); }, []);",
      '  return <div>{img ? <span>{img.uploadedBy}</span> : "loading"}</div>;',
      '}',
      'export function Noisy() { console.error("boom %s", "here"); return <p>ok</p>; }',
    ].join('\n'));
    const r = await renderPage(file, { fetch: fixtureFetch({ 'GET /api/sim/images/x': loadFixture('image-detail') }) });
    try {
      await assert.rejects(r.waitFor(() => r.text().includes('alice'), { timeout: 2000 }), /Objects are not valid as a React child/);
    } finally {
      await r.unmount();
    }
    assert.throws(() => assertNoErrors(r));

    const n = await renderComponent(file, 'Noisy', {}, { strict: false });
    await n.unmount();
    assert.equal(n.errors.length, 1);
    assert.equal(n.errors[0].kind, 'console.error');
    assert.match(n.errors[0].message, /boom here/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('requests without a fixture are reported with a clear message', async () => {
  const r = await renderPage('pages/BaselinesPage.jsx', { fetch: fixtureFetch({}) });
  try {
    await assert.rejects(r.waitFor(() => false, { timeout: 2000 }), /no fixture for GET \/api\/sim\/baselines/);
  } finally {
    await r.unmount();
  }
  assert.ok(r.errors.some((e) => e.kind === 'fetch-unmatched'));
});

test('fixtureFetch: methods, exact and predicate query matching, specs, functions and fixture files', async () => {
  const run = loadFixture('run');
  const f = fixtureFetch({
    'GET /api/sim/runs/r-1': run,
    'GET /api/sim/runs/r-1/metrics?step=5s&groupBy=serviceId': { series: [1] },
    'GET /api/sim/runs/r-1/coverage': { status: 500, body: { error: 'nope' } },
    'GET /api/sim/runs/r-1/events': { query: (q) => q.get('phase') === 'open', body: { items: ['open'] } },
    'GET /api/sim/images?*': { items: [] },
    'POST /api/sim/runs': (req) => ({ status: 202, body: { runId: 'r-2', echo: req.body } }),
    'GET /api/sim/images/aircode/store-api:1': { ok: true },
  });
  const json = async (p, init) => (await f(p, init)).json();
  assert.deepEqual(await json('/api/sim/runs/r-1'), run.body);
  assert.deepEqual(await json('/api/sim/runs/r-1/metrics?groupBy=serviceId&step=5s'), { series: [1] });
  await assert.rejects(f('/api/sim/runs/r-1/metrics?step=5s'), /no fixture for GET/);
  const cov = await f('/api/sim/runs/r-1/coverage');
  assert.equal(cov.status, 500);
  assert.deepEqual(await json('/api/sim/runs/r-1/events?phase=open'), { items: ['open'] });
  await assert.rejects(f('/api/sim/runs/r-1/events?phase=closed'), /no fixture/);
  assert.deepEqual(await json('/api/sim/images?q=abc'), { items: [] });
  const post = await f('/api/sim/runs', { method: 'POST', body: JSON.stringify({ a: 1 }) });
  assert.equal(post.status, 202);
  assert.deepEqual(await post.json(), { runId: 'r-2', echo: { a: 1 } });
  await assert.rejects(f('/api/sim/runs/r-1', { method: 'DELETE' }), /no fixture for DELETE/);
  assert.deepEqual(await json(`/api/sim/images/${encodeURIComponent('aircode/store-api:1')}`), { ok: true });
});

test('fake EventSource: sse(runId).emit delivers named events to openStream handlers', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'airsim-harness-sse-'));
  try {
    const file = join(dir, 'Stream.jsx');
    const api = join(CLIENT_SRC, 'api.js');
    writeFileSync(file, [
      "import { useEffect, useState } from 'react';",
      `import { openStream } from ${JSON.stringify(api)};`,
      'export default function Stream({ runId }) {',
      "  const [s, setS] = useState({ live: false, last: '' });",
      "  useEffect(() => openStream(runId, { open: () => setS((x) => ({ ...x, live: true })), 'service.status': (d) => setS((x) => ({ ...x, last: d.status })) }), [runId]);",
      "  return <p>{s.live ? 'live' : 'offline'} {s.last}</p>;",
      '}',
    ].join('\n'));
    const r = await renderPage(file, { props: { runId: 'r-1' } });
    try {
      await r.waitFor(() => r.text() === 'live');
      await r.sse('r-1').emit('service.status', { serviceId: 'store-api', status: 'unhealthy' });
      await r.waitFor(() => r.text() === 'live unhealthy');
      assert.equal(r.sse('other').sources.length, 0);
      await assert.rejects(r.sse('other').emit('x', {}), /no open EventSource/);
    } finally {
      await r.unmount();
    }
    assertNoErrors(r);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
