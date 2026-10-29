// BaselinesPage render test against recorded server responses: list, detail, revision view,
// plan preview (services whose image is an object) and the run-with-variables form.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, fixtureFetch, loadFixture, renderPage } from './harness.js';

const baselines = loadFixture('baselines');
const baseline = loadFixture('baseline');
const rev1 = loadFixture('baseline-rev1');
const preview = loadFixture('plan-preview');
const run = loadFixture('run');
const NAME = baseline.body.name;

function fixtures(extra = {}) {
  return fixtureFetch({
    'GET /api/sim/baselines': baselines,
    [`GET /api/sim/baselines/${NAME}`]: baseline,
    [`GET /api/sim/baselines/${NAME}@1`]: rev1,
    'POST /api/sim/plans/preview': preview,
    ...extra,
  });
}

test('BaselinesPage: list of baselines', async () => {
  const r = await renderPage('pages/BaselinesPage.jsx', { hash: '#/baselines', fetch: fixtures() });
  try {
    const link = await r.waitFor(() => r.query(`a[href="#/baselines/${NAME}"]`));
    const row = link.parentElement;
    const text = r.textOf(row);
    const item = baselines.body.items[0];
    assert.ok(text.includes(NAME) && text.includes(`r${item.latestRevision}`), text);
    assert.ok(text.includes(item.description) && text.includes(item.maintainers[0]), text);
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('BaselinesPage: detail, revision r1 view and plan preview with object images', async () => {
  const r = await renderPage('pages/BaselinesPage.jsx', { hash: `#/baselines/${NAME}`, props: { name: NAME }, fetch: fixtures() });
  try {
    await r.waitFor(() => r.query('h2')?.textContent === NAME);
    assert.ok(r.text().includes(`r${baseline.body.revision}`));
    assert.ok(r.text().includes(baseline.body.description));
    assert.equal(r.query('textarea.bl-text').value, baseline.body.config);

    // Revision list (virtualized) -> view r1.
    const r1Row = await r.waitFor(() => r.queryAll('.bl-list .bl-row').find((row) => r.textOf(row.querySelector('b')) === 'r1') || null);
    await r.click(r1Row.querySelector('button'));
    await r.waitFor(() => r.text().includes('리비전 1 보는 중'));
    assert.ok(r.text().includes(`작성자: ${rev1.body.author}`), r.text());
    const editors = r.queryAll('textarea.bl-text');
    const readOnly = editors.find((t) => t.readOnly);
    assert.ok(readOnly, 'read-only revision editor');
    assert.equal(readOnly.value, rev1.body.config);

    // Plan preview: the recorded services carry image objects { ref, id, ... }.
    const services = preview.body.services;
    assert.ok(services.some((s) => s.image && typeof s.image === 'object'), 'recorded preview has object images');
    await r.click(r.byText('계획 미리보기', 'button'));
    await r.waitFor(() => r.queryAll('details summary').length === services.length);
    const summaries = r.queryAll('details summary').map((s) => r.textOf(s));
    for (const s of services) {
      const line = summaries.find((x) => x.startsWith(s.serviceId));
      assert.ok(line, `${s.serviceId} in ${JSON.stringify(summaries)}`);
      if (s.image) assert.ok(line.includes(s.image.ref), line);
      assert.ok(line.includes(`오퍼레이션: ${s.operations.length}`), line);
    }
    const sent = r.requests.find((q) => q.method === 'POST' && q.url === '/api/sim/plans/preview');
    assert.ok(sent && JSON.parse(sent.body).config.includes('apiVersion'), 'preview posts the editor YAML');
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('BaselinesPage: run-with-variables form posts the baseline revision, variables and opens the run', async () => {
  const created = run._recorded.create;
  let posted = null;
  const r = await renderPage('pages/BaselinesPage.jsx', {
    hash: `#/baselines/${NAME}`,
    props: { name: NAME },
    fetch: fixtures({
      'POST /api/sim/runs': (req) => {
        posted = req.body;
        return { status: created.status, body: created.body };
      },
    }),
  });
  try {
    const label = await r.waitFor(() => r.queryAll('label.bl-vrow').find((l) => r.textOf(l).startsWith('STORE_API_IMAGE')) || null);
    const input = label.querySelector('input');
    assert.equal(input.value, 'aircode/store-api:3.4.1', 'variable default prefilled');
    await r.type(input, 'aircode/store-api:3.6.0-dev.2');
    assert.equal(input.value, 'aircode/store-api:3.6.0-dev.2');
    await r.click(r.byText('Run 시작', 'button'));
    await r.waitFor(() => posted !== null && r.window.location.hash === `#/runs/${created.body.runId}`);
    assert.deepEqual(posted, {
      baseline: `${NAME}@${baseline.body.revision}`,
      set: { STORE_API_IMAGE: 'aircode/store-api:3.6.0-dev.2' },
      pin: false,
    });
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
