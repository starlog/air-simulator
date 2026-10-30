// LogsPage embedded mode (container topology dialog): filters live in component state seeded from `initialFilters`,
// the URL hash is never read or written, the event drawer (and replay "새 이벤트 열기") stays inside the view.
// Every server response comes from fixtures/logs-m4.json (record-logs-m4.mjs). The filtered list requests are answered
// with the recorded `?limit=100` rows filtered by serviceId / direction the way the events route filters them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, assertNoErrors, clone, fixtureFetch, renderPage } from './harness.js';

const FIXTURE = JSON.parse(readFileSync(join(FIXTURES_DIR, 'logs-m4.json'), 'utf8'));
const REC = FIXTURE._recorded;
const RUN = REC.runId;
const R = FIXTURE.responses;
const ev = (suffix) => `/api/sim/runs/${encodeURIComponent(RUN)}/events${suffix}`;
const LIST = R[ev('?limit=100')];
// /me and the run document are recorded shapes (fixtures/me.json, fixtures/run.json: alice owns the run); only the runId is re-targeted.
const ME = JSON.parse(readFileSync(join(FIXTURES_DIR, 'me.json'), 'utf8')).body;
const RUN_DOC = { ...JSON.parse(readFileSync(join(FIXTURES_DIR, 'run.json'), 'utf8')).body, runId: RUN };
const SID = 'store-api';
const DASH_HASH = `#/runs/${encodeURIComponent(RUN)}`;

/** Recorded rows matching a list query (serviceId / direction), like GET /runs/:id/events?service=&direction=. */
function listFor(query) {
  const service = query.get('service');
  const direction = query.get('direction');
  const items = clone(LIST.items).filter((e) => (!service || e.serviceId === service) && (!direction || e.direction === direction));
  return { ...clone(LIST), items };
}

function fixtures() {
  const map = {};
  for (const [path, body] of Object.entries(R)) if (!path.includes('/events?')) map[`GET ${path}`] = clone(body);
  return fixtureFetch({
    'GET /api/sim/me': clone(ME),
    [`GET /api/sim/runs/${encodeURIComponent(RUN)}`]: clone(RUN_DOC),
    ...map,
    [`POST ${ev(`/${encodeURIComponent(REC.httpEventId)}/replay`)}`]: clone(FIXTURE.replay.ok),
  });
}

/** Wraps the recorded fixtures so list requests are answered by listFor(). */
function fetchImpl() {
  const base = fixtures();
  return async (url, init) => {
    const u = new URL(String(url), 'http://localhost');
    if (u.pathname === ev('') && (init?.method || 'GET') === 'GET') {
      return new Response(JSON.stringify(listFor(u.searchParams)), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return base(url, init);
  };
}

const listRequests = (r) => r.requests.map((q) => new URL(q.url, 'http://localhost')).filter((u) => u.pathname === ev(''));
const rowOf = (r, id) => r.query(`.logs-row[data-event-id="${id}"]`);

test('fixture: the recorded list holds store-api rows and the recorded replay', () => {
  assert.ok(LIST.items.some((e) => e.serviceId === SID));
  assert.ok(LIST.items.some((e) => e.serviceId !== SID));
  assert.equal(LIST.items.find((e) => e._id === REC.httpEventId).serviceId, SID);
  assert.equal(FIXTURE.replay.ok.body.eventId, REC.replayedEventId);
});

test('embedded: initial service filter applied, hash ignored and never written; filters / reset / drawer / replay stay inside', async () => {
  // A hash carrying other filters and an event id: an embedded page must not read it.
  const hash = `#/runs/${encodeURIComponent(RUN)}/logs?kind=tcp-message&event=${encodeURIComponent(REC.httpEventId)}`;
  const r = await renderPage('pages/LogsPage.jsx', {
    hash,
    props: { runId: RUN, embedded: true, initialFilters: { service: SID } },
    fetch: fetchImpl(),
  });
  const writes = [];
  const { history } = r.window;
  const origReplace = history.replaceState;
  const origPush = history.pushState;
  history.replaceState = (...args) => {
    writes.push(['replace', ...args]);
    return origReplace.apply(history, args);
  };
  history.pushState = (...args) => {
    writes.push(['push', ...args]);
    return origPush.apply(history, args);
  };
  try {
    const mine = LIST.items.filter((e) => e.serviceId === SID);
    await r.waitFor(() => r.queryAll('.logs-row').length === mine.length);
    assert.deepEqual(r.queryAll('.logs-row').map((el) => el.getAttribute('data-event-id')), mine.map((e) => e._id));
    for (const u of listRequests(r)) assert.equal(u.search, `?service=${SID}&limit=100`);
    assert.ok(r.query('.logs-page.logs-embedded'));
    assert.equal(r.query('.logs-page h1'), null, 'no page title: the dialog has its own');
    const inputs = r.queryAll('.logs-filters input.input');
    assert.equal(inputs[0].value, SID);
    assert.equal(r.queryAll('.logs-filters select')[2].value, '', 'kind of the hash is not applied');
    assert.equal(r.query('.drawer'), null, 'event of the hash is not opened');
    assert.equal(r.window.location.hash, hash);

    // A filter change: new request with both filters, no hash write.
    const before = listRequests(r).length;
    await r.type(r.queryAll('.logs-filters select')[0], 'ingress');
    await r.waitFor(() => listRequests(r).length > before);
    assert.equal(listRequests(r).at(-1).search, `?service=${SID}&direction=ingress&limit=100`);
    assert.equal(r.window.location.hash, hash);

    // A hashchange (e.g. another page's link) does not touch the embedded filters.
    await r.act(async () => {
      r.window.happyDOM.setURL(`http://localhost/#/runs/${encodeURIComponent(RUN)}/logs?service=cache`);
      r.window.dispatchEvent(new r.window.Event('hashchange'));
    });
    await r.flush(10);
    assert.equal(inputs[0].value, SID);
    r.window.happyDOM.setURL(`http://localhost/${DASH_HASH}`);

    // Reset clears the filters in state only.
    const n = listRequests(r).length;
    await r.click(r.byText('필터 초기화', 'button'));
    // (The table is virtualized: every recorded row is listed, the visible ones are rendered.)
    await r.waitFor(() => listRequests(r).length > n && r.text().includes(`${LIST.items.length}건 표시`) && rowOf(r, LIST.items[1]._id));
    assert.equal(listRequests(r).at(-1).search, '?limit=100');
    assert.equal(inputs[0].value, '');
    assert.equal(r.window.location.hash, DASH_HASH);

    // Typing the service filter again (state only), then the event drawer, replay and "새 이벤트 열기" open the new
    // event in the same view.
    await r.type(inputs[0], SID);
    await r.waitFor(() => listRequests(r).at(-1).search === `?service=${SID}&limit=100` && r.queryAll('.logs-row').length === mine.length);
    assert.equal(r.window.location.hash, DASH_HASH);
    await r.click(await r.waitFor(() => rowOf(r, REC.httpEventId)));
    await r.waitFor(() => r.query('.logs-drawer .actions') && r.query('[data-testid=replay-button]'));
    await r.click(r.query('[data-testid=replay-button]'));
    await r.waitFor(() => r.query('[data-testid=replay-result]'));
    await r.click(r.query('[data-testid=replay-open]'));
    await r.waitFor(() => r.requests.some((q) => q.url.endsWith(`/events/${encodeURIComponent(REC.replayedEventId)}`)) && r.query('[data-testid=replay-badge-event]'));
    assert.ok(r.query('.logs-embedded .drawer'));
    assert.equal(r.window.location.hash, DASH_HASH);
    assert.deepEqual(writes, [], 'no history writes');
    assertNoErrors(r);
  } finally {
    history.replaceState = origReplace;
    history.pushState = origPush;
    await r.unmount();
  }
});

test('not embedded: hash filters still drive the page and are written back (unchanged behaviour)', async () => {
  const r = await renderPage('pages/LogsPage.jsx', {
    hash: `#/runs/${encodeURIComponent(RUN)}/logs?service=${SID}`,
    props: { runId: RUN },
    fetch: fetchImpl(),
  });
  try {
    const mine = LIST.items.filter((e) => e.serviceId === SID);
    await r.waitFor(() => r.queryAll('.logs-row').length === mine.length);
    assert.equal(r.query('.logs-embedded'), null);
    assert.ok(r.query('.logs-page h1'));
    await r.type(r.queryAll('.logs-filters select')[0], 'ingress');
    await r.waitFor(() => r.window.location.hash === `#/runs/${encodeURIComponent(RUN)}/logs?service=${SID}&direction=ingress`);
    assertNoErrors(r);
  } finally {
    await r.unmount();
  }
});
