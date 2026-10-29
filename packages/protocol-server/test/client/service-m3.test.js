// ServicePage M3 render tests (FR-7.8, FR-8.9) against the responses recorded by record-service-m3.mjs:
// container logs tab (target/proxy, tail, 2 s polling, follow toggle) and ws.inject on open ws connections.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const rec = loadFixture('service-m3');
const R = rec.responses;
const RUN = rec._recorded.runId;
const SID = rec._recorded.serviceId;
const CONN = rec._recorded.connectionId;
const RUN_PATH = `/api/sim/runs/${RUN}`;
const SVC_PATH = `${RUN_PATH}/services/${SID}`;
const LOGS = (q) => `${SVC_PATH}/logs?${q}`;
const injectOf = (name) => rec.injects.find((i) => i.name === name);
const plan = R[`GET ${SVC_PATH}/plan`].body;
const targetLogs = R[`GET ${LOGS('tail=200&container=target')}`].body;
const proxyLogs = R[`GET ${LOGS('tail=200&container=proxy')}`].body;
const laterLogs = rec.logsLater[`GET ${LOGS('tail=200&container=target')}`].body;

/** Server-direction messages of the /driver channel as the plan says. */
const serverMessages = plan.protocols
  .flatMap((p) => p.operations)
  .filter((o) => (o.direction ?? o.match?.direction) === 'server' && o.key.startsWith('/driver › '))
  .map((o) => o.key);
const clientMessages = plan.protocols
  .flatMap((p) => p.operations)
  .filter((o) => (o.direction ?? o.match?.direction) === 'client' && o.key.startsWith('/driver › '))
  .map((o) => o.key);

function fixtures({ logs, post, state = { logCalls: [], posts: [] } } = {}) {
  const map = {};
  for (const [key, v] of Object.entries(R)) map[key] = v;
  map[`GET ${LOGS('tail=200&container=target')}`] = (req) => {
    state.logCalls.push(req.query.toString());
    return logs ? logs(state) : R[`GET ${LOGS('tail=200&container=target')}`];
  };
  map[`POST ${SVC_PATH}/ws/${CONN}/inject`] = (req) => {
    state.posts.push(req.body);
    return post ? post(req) : { status: 500, body: { error: 'unexpected' } };
  };
  return { fetch: fixtureFetch(map), state };
}

const render = (f, props = {}) => renderPage('pages/ServicePage.jsx', {
  hash: `#/runs/${RUN}/services/${SID}`,
  props: { runId: RUN, serviceId: SID, ...props },
  fetch: f.fetch,
});
const lineTexts = (r) => r.queryAll('.clog-row').map((el) => r.textOf(el));
const tabBtn = (r, label) => r.byText(label, '[role=tab], button');

test('ServicePage logs tab: target lines, proxy switch, tail selection', async () => {
  const f = fixtures();
  const r = await render(f);
  try {
    await r.waitFor(() => r.text().includes('개요'));
    await r.click(tabBtn(r, '컨테이너 로그'));
    await r.waitFor(() => r.queryAll('.clog-row').length > 0);
    const shown = lineTexts(r);
    assert.equal(shown.length, targetLogs.items.length);
    for (const [i, it] of targetLogs.items.entries()) assert.ok(shown[i].includes(it.line), `${it.line} in ${shown[i]}`);
    assert.ok(r.text().includes(`${targetLogs.items.length}줄`));

    await r.type(r.query('select[aria-label="컨테이너"]'), 'proxy');
    await r.waitFor(() => lineTexts(r).some((l) => l.includes(proxyLogs.items[0].line)));
    assert.equal(lineTexts(r).length, proxyLogs.items.length);
    assert.ok(r.requests.some((q) => q.url.includes('container=proxy') && q.url.includes('tail=200')));

    await r.type(r.query('select[aria-label="컨테이너"]'), 'target');
    await r.type(r.query('select[aria-label="줄 수"]'), '100');
    await r.waitFor(() => r.requests.some((q) => q.url.includes('tail=100') && q.url.includes('container=target')));
    await r.waitFor(() => lineTexts(r).length === R[`GET ${LOGS('tail=100&container=target')}`].body.items.length);
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ServicePage logs tab: polls every 2 s while following and stops when follow is off', async () => {
  // The recorded "later" answer is served once the page has been showing the first answer for a while
  // (StrictMode mounts the effect twice, so the call count itself is not a reliable switch).
  let calls = 0;
  let later = false;
  const f = fixtures({ logs: () => { calls += 1; return later ? rec.logsLater[`GET ${LOGS('tail=200&container=target')}`] : R[`GET ${LOGS('tail=200&container=target')}`]; } });
  const r = await render(f);
  try {
    await r.waitFor(() => r.text().includes('개요'));
    await r.click(tabBtn(r, '컨테이너 로그'));
    await r.waitFor(() => r.queryAll('.clog-row').length === targetLogs.items.length);
    const first = calls;
    assert.ok(first >= 1);
    later = true;
        assert.ok(laterLogs.items.length > targetLogs.items.length);
    await r.waitFor(() => lineTexts(r).length === laterLogs.items.length, { timeout: 4500 });
    assert.ok(lineTexts(r).some((l) => l.includes('ws inject driverStatusChanged')));
    assert.ok(calls > first, 'polled again');
    assert.equal(lineTexts(r).length, laterLogs.items.length);

    const follow = r.query('input[type=checkbox][aria-label^="따라가기"]');
    assert.equal(follow.checked, true);
    await r.click(follow);
    await r.flush(50);
    const before = calls;
    await r.flush(2400);
    assert.equal(calls, before, 'no polling while follow is off');
    await r.click(r.byText('새로고침', 'button'));
    await r.waitFor(() => calls === before + 1);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ServicePage logs tab: API error is shown and empty logs say so', async () => {
  const f = fixtures({ logs: () => ({ status: 503, body: { error: 'container logs are not available', code: 'unavailable' } }) });
  const r = await render(f);
  try {
    await r.waitFor(() => r.text().includes('개요'));
    await r.click(tabBtn(r, '컨테이너 로그'));
    await r.waitFor(() => r.text().includes('container logs are not available'));
    assert.equal(r.queryAll('.clog-row').length, 0);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);

  const e = fixtures({ logs: () => ({ body: { items: [] } }) });
  const r2 = await render(e);
  try {
    await r2.waitFor(() => r2.text().includes('개요'));
    await r2.click(tabBtn(r2, '컨테이너 로그'));
    await r2.waitFor(() => r2.text().includes('로그가 없습니다.'));
  } finally {
    await r2.unmount();
  }
  assertNoErrors(r2);
});

async function openInject(r) {
  await r.waitFor(() => r.query('button[data-action=inject]'));
  await r.click(r.query('button[data-action=inject]'));
  await r.waitFor(() => r.query('[data-testid=svc-inject] select option'));
}

test('ServicePage inject: picker lists only server-direction messages of the channel; result toast shows the event id', async () => {
  const ok = injectOf('ok');
  const f = fixtures({ post: () => ({ status: ok.status, body: ok.body }) });
  const r = await render(f);
  try {
    await openInject(r);
    assert.ok(serverMessages.length > 0 && clientMessages.length > 0);
    const opts = r.queryAll('[data-testid=svc-inject] select option').map((o) => o.value);
    assert.deepEqual(opts, serverMessages);
    for (const c of clientMessages) assert.ok(!opts.includes(c), c);
    assert.ok(opts.every((o) => o.startsWith('/driver › ')), 'only the connection channel');
    assert.ok(r.textOf(r.query('[data-testid=svc-inject]')).includes(CONN));

    await r.type(r.query('#svc-inject-message'), ok.request.message);
    await r.click(r.byText('보내기', 'button'));
    const toast = await r.waitFor(() => r.query('[data-testid=svc-toast]'));
    assert.ok(r.textOf(toast).includes(ok.body.eventId), r.textOf(toast));
    assert.equal(toast.dataset.ok, 'true');
    assert.deepEqual(f.state.posts, [ok.request], 'no payload key without payload text');
    assert.equal(r.query('[data-testid=svc-inject]'), null, 'panel closes after success');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('ServicePage inject: optional JSON payload is validated and sent', async () => {
  const p = injectOf('payload');
  const f = fixtures({ post: () => ({ status: p.status, body: p.body }) });
  const r = await render(f);
  try {
    await openInject(r);
    await r.type(r.query('#svc-inject-message'), p.request.message);
    await r.type(r.query('#svc-inject-payload'), '{ not json');
    await r.waitFor(() => r.text().includes('올바른 JSON이 아닙니다'));
    assert.equal(r.byText('보내기', 'button').disabled, true);
    await r.type(r.query('#svc-inject-payload'), JSON.stringify(p.request.payload));
    assert.equal(r.byText('보내기', 'button').disabled, false);
    await r.click(r.byText('보내기', 'button'));
    const toast = await r.waitFor(() => r.query('[data-testid=svc-toast]'));
    assert.ok(r.textOf(toast).includes(p.body.eventId));
    assert.deepEqual(f.state.posts, [p.request]);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

for (const name of ['connection-not-found', 'message-not-found', 'message-not-server-direction']) {
  test(`ServicePage inject: ${name} answer is shown in an error toast`, async () => {
    const e = injectOf(name);
    const f = fixtures({ post: () => ({ status: e.status, body: e.body }) });
    const r = await render(f);
    try {
      await openInject(r);
      await r.click(r.byText('보내기', 'button'));
      const toast = await r.waitFor(() => r.query('[data-testid=svc-toast]'));
      assert.equal(toast.dataset.ok, 'false');
      assert.equal(toast.getAttribute('role'), 'alert');
      assert.ok(r.textOf(toast).includes(name), r.textOf(toast));
      assert.ok(r.query('[data-testid=svc-inject]'), 'panel stays open to retry');
    } finally {
      await r.unmount();
    }
    assertNoErrors(r);
  });
}

test('ServicePage inject: hidden for users who cannot control the run; English strings', async () => {
  const f = fixtures();
  const r = await renderPage('pages/ServicePage.jsx', {
    hash: `#/runs/${RUN}/services/${SID}`,
    props: { runId: RUN, serviceId: SID, me: { id: 'someone-else', role: 'user' } },
    fetch: f.fetch,
  });
  try {
    await r.waitFor(() => r.text().includes('열린 연결 (1)'));
    assert.equal(r.query('button[data-action=inject]'), null);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);

  const en = await renderPage('pages/ServicePage.jsx', {
    hash: `#/runs/${RUN}/services/${SID}`, props: { runId: RUN, serviceId: SID }, fetch: fixtures().fetch, lang: 'en',
  });
  try {
    await en.waitFor(() => en.query('button[data-action=inject]'));
    assert.equal(en.textOf(en.query('button[data-action=inject]')), 'Inject message');
    assert.ok(en.byText('Container logs', '[role=tab], button'));
    assert.ok(en.query(`a[href="#/runs/${RUN}/services/${SID}/plan"]`), 'Plan gap header link kept');
  } finally {
    await en.unmount();
  }
  assertNoErrors(en);
});
