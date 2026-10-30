// BaselinesPage "알림" panel render tests against the real responses recorded by record-notify-m4.mjs (docs/m4-contracts.md §G).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, fixtureFetch, loadFixture, renderPage } from './harness.js';

const R = loadFixture('notify-m4').responses;
const NAME = R['get-unset'].body.name;
const P = `/api/sim/baselines/${NAME}`;
const HOOK = R['put-set'].body.notify.slack.webhook;
const spec = (x) => ({ status: x.status, body: x.body });

async function open(detail, extra = {}) {
  const r = await renderPage('pages/BaselinesPage.jsx', {
    hash: `#/baselines/${NAME}`,
    props: { name: NAME },
    fetch: fixtureFetch({ [`GET ${P}`]: spec(detail), ...extra }),
  });
  await r.waitFor(() => r.query('[data-testid=bl-notify]'));
  return r;
}
const input = (r) => r.query('[data-testid=bl-notify] input');
const btn = (r, text) => r.byText(text, '[data-testid=bl-notify] button');

test('maintainer sees the recorded webhook and can clear it', async () => {
  const r = await open(R['get-maintainer'], { [`PUT ${P}/notify`]: spec(R['put-clear']) });
  try {
    assert.equal(input(r).value, HOOK);
    await r.click(btn(r, '웹훅 제거'));
    await r.waitFor(() => r.text().includes('웹훅이 제거되었습니다'));
    const sent = r.requests.find((q) => q.method === 'PUT');
    assert.equal(sent.url, `${P}/notify`);
    assert.deepEqual(JSON.parse(sent.body), { slack: { webhook: null } });
    assert.equal(input(r).value, '');
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('unset webhook: entering a URL saves it through PUT notify', async () => {
  const r = await open(R['get-unset'], { [`PUT ${P}/notify`]: spec(R['put-set']) });
  try {
    assert.ok(r.textOf(r.query('[data-testid=bl-notify]')).includes('설정된 웹훅이 없습니다'));
    assert.equal(btn(r, '웹훅 저장').disabled, true);
    await r.type(input(r), HOOK);
    await r.click(btn(r, '웹훅 저장'));
    await r.waitFor(() => r.text().includes('웹훅이 저장되었습니다'));
    const sent = r.requests.find((q) => q.method === 'PUT');
    assert.deepEqual(JSON.parse(sent.body), R['put-set'].request.body);
    assert.equal(input(r).value, HOOK);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('non-maintainer sees only the mask and no form', async () => {
  const r = await open(R['get-masked']);
  try {
    const panel = r.textOf(r.query('[data-testid=bl-notify]'));
    assert.ok(panel.includes(R['get-masked'].body.notify.slack.webhook), panel);
    assert.equal(input(r), null);
    assert.ok(!r.text().includes(HOOK));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('server validation error (400) and forbidden (403) are shown', async () => {
  const bad = R['put-http-400'].request.body.slack.webhook;
  let answer = R['put-http-400'];
  const r = await open(R['get-unset'], { [`PUT ${P}/notify`]: () => spec(answer) });
  try {
    await r.type(input(r), bad);
    await r.click(btn(r, '웹훅 저장'));
    await r.waitFor(() => r.query('[data-testid=bl-notify] .bl-msg-err'));
    assert.ok(r.textOf(r.query('[data-testid=bl-notify] .bl-msg-err')).includes(R['put-http-400'].body.error));
    assert.equal(input(r).value, bad, 'input keeps the rejected value');

    answer = R['put-forbidden'];
    await r.click(btn(r, '웹훅 저장'));
    await r.waitFor(() => r.textOf(r.query('[data-testid=bl-notify] .bl-msg-err')).includes('권한이 없습니다'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});
