// LogsPage render test for the M4 parts (docs/m4-contracts.md §G): Replay button with result / skipped headers /
// errors, tcp-message rows (command, summary), the "메시지" tab of a tcp connection (kind=tcp-message&trace=<traceId>)
// and the replayOf badge. Every server response comes from fixtures/logs-m4.json (record-logs-m4.mjs: real tcp relay
// with decoders, real ingress + replay handler, real ingest / events / replay routes on the test MongoDB).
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
const one = (id) => R[ev(`/${encodeURIComponent(id)}`)];
const REPLAY_PATH = (id) => ev(`/${encodeURIComponent(id)}/replay`);
// /me and the run document are recorded shapes (fixtures/me.json, fixtures/run.json: alice owns the run); only the runId is re-targeted.
const ME = JSON.parse(readFileSync(join(FIXTURES_DIR, 'me.json'), 'utf8')).body;
const RUN_DOC = { ...JSON.parse(readFileSync(join(FIXTURES_DIR, 'run.json'), 'utf8')).body, runId: RUN };
const accessRoutes = () => ({ 'GET /api/sim/me': clone(ME), [`GET /api/sim/runs/${encodeURIComponent(RUN)}`]: clone(RUN_DOC) });

const MONGO_CONN = REC.mongoConnectionIds.find((id) => REC.messageCounts[id] === 12);
const REDIS_CONN = REC.redisConnectionId;

function fixtures(extra = {}) {
  const map = {};
  for (const [path, body] of Object.entries(R)) map[`GET ${path}`] = clone(body);
  map[`POST ${REPLAY_PATH(REC.httpEventId)}`] = clone(FIXTURE.replay.ok);
  return fixtureFetch({ ...accessRoutes(), ...map, ...extra });
}

/** `event` opens the drawer for that id (hash ?event=), `query` adds hash filters (the table is virtualized). */
function render({ event, query, ...opts } = {}) {
  const qs = event ? `?event=${encodeURIComponent(event)}` : query ? `?${query}` : '';
  return renderPage('pages/LogsPage.jsx', {
    hash: `#/runs/${encodeURIComponent(RUN)}/logs${qs}`,
    props: { runId: RUN },
    fetch: fixtures(opts.extra),
    ...opts,
  });
}

const rowOf = (r, id) => r.query(`.logs-row[data-event-id="${id}"]`);
const tabButton = (r, label) => r.queryAll('.logs-drawer [role=tab]').find((b) => r.textOf(b).startsWith(label));

async function openRow(r, id) {
  if (!r.query('.logs-drawer .actions')) {
    const row = await r.waitFor(() => rowOf(r, id));
    await r.click(row);
  }
  await r.waitFor(() => r.requests.some((q) => q.url.endsWith(`/events/${encodeURIComponent(id)}`)) && r.query('.logs-drawer .actions'));
}

test('fixture: recorded replay, tcp connections and decoded messages are present', () => {
  assert.equal(FIXTURE.replay.ok.status, 200);
  assert.equal(FIXTURE.replay.ok.body.replayOf, REC.httpEventId);
  assert.ok(FIXTURE.replay.ok.body.skippedHeaders.includes('authorization'));
  assert.equal(FIXTURE.replay.notRunning.status, 409);
  assert.equal(one(REC.replayedEventId).replayOf, REC.httpEventId);
  assert.equal(one(MONGO_CONN).tcp.decoder.name, 'mongodb');
  assert.equal(one(REDIS_CONN).tcp.decoder.name, 'redis');
  assert.ok(LIST.items.some((e) => e.kind === 'tcp-message'));
});

test('table: tcp-message rows show command and summary', async () => {
  const messages = R[ev('?kind=tcp-message&limit=100')].items;
  const r = await render({ query: 'kind=tcp-message' });
  try {
    await r.waitFor(() => r.queryAll('.logs-row').length > 5);
    // The table is virtualized: every rendered row is a recorded tcp-message.
    for (const row of r.queryAll('.logs-row')) {
      const e = messages.find((x) => x._id === row.getAttribute('data-event-id'));
      assert.ok(e, 'row of a recorded message');
      const text = r.textOf(row);
      assert.ok(text.includes(e.tcpMessage.command), text);
      assert.ok(text.includes(e.tcpMessage.summary), text);
      assert.ok(text.includes('TCP'));
      assert.equal(row.querySelector('[data-testid=replay-badge]'), null);
    }
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('table: only the replayed http row carries the replay badge', async () => {
  const http = R[ev('?kind=http&limit=100')].items;
  assert.equal(http.length, 2);
  const r = await render({ query: 'kind=http' });
  try {
    await r.waitFor(() => r.queryAll('.logs-row').length === http.length);
    const badges = r.queryAll('.logs-row [data-testid=replay-badge]');
    assert.equal(badges.length, 1);
    assert.ok(rowOf(r, REC.replayedEventId).querySelector('[data-testid=replay-badge]'));
    assert.equal(rowOf(r, REC.httpEventId).querySelector('[data-testid=replay-badge]'), null);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('replay: button posts to the replay route, shows the new event link and the skipped headers', async () => {
  const r = await render({ event: REC.httpEventId });
  try {
    await openRow(r, REC.httpEventId);
    const button = await r.waitFor(() => r.query('[data-testid=replay-button]'));
    assert.equal(r.query('[data-testid=replay-result]'), null);
    await r.click(button);
    const result = await r.waitFor(() => r.query('[data-testid=replay-result]'));
    const post = r.requests.filter((q) => q.method === 'POST');
    assert.equal(post.length, 1);
    assert.equal(decodeURIComponent(post[0].url.split('?')[0]), REPLAY_PATH(REC.httpEventId));
    assert.deepEqual(JSON.parse(post[0].body), {});
    assert.ok(r.textOf(result).includes(REC.replayedEventId));
    const skipped = r.textOf(r.query('[data-testid=replay-skipped]'));
    for (const h of FIXTURE.replay.ok.body.skippedHeaders) assert.ok(skipped.includes(h), skipped);

    // The link opens the new event: replay badge and a link back to the original.
    await r.click(r.query('[data-testid=replay-open]'));
    await r.waitFor(() => r.requests.some((q) => q.url.endsWith(`/events/${encodeURIComponent(REC.replayedEventId)}`)) && r.query('[data-testid=replay-badge-event]'));
    assert.equal(r.query('[data-testid=replay-result]'), null, 'the result belongs to the original event');
    const original = r.byText(/원본 이벤트 열기/, 'button');
    assert.ok(original, 'link to the original event');
    await r.click(original);
    await r.waitFor(() => r.query('[data-testid=replay-button]') && !r.query('[data-testid=replay-badge-event]'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('replay: a server refusal is shown as an error and no result is listed', async () => {
  const refused = FIXTURE.replay.notRunning;
  const r = await render({ event: REC.httpEventId, extra: { [`POST ${REPLAY_PATH(REC.httpEventId)}`]: clone(refused) } });
  try {
    await openRow(r, REC.httpEventId);
    await r.click(await r.waitFor(() => r.query('[data-testid=replay-button]')));
    const alert = await r.waitFor(() => r.query('.logs-drawer [data-testid=replay-box] [role=alert]'));
    assert.ok(r.textOf(alert).includes(refused.body.error), r.textOf(alert));
    assert.ok(r.textOf(alert).includes(refused.body.code));
    assert.equal(r.query('[data-testid=replay-result]'), null);
    assert.equal(r.query('[data-testid=replay-button]').disabled, false, 'the button can be used again');
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('replay: tcp connections and tcp messages have no Replay button', async () => {
  const msg = LIST.items.find((e) => e.kind === 'tcp-message');
  for (const id of [MONGO_CONN, msg._id]) {
    const r = await render({ event: id });
    try {
      await openRow(r, id);
      assert.equal(r.query('[data-testid=replay-button]'), null);
    } finally {
      await r.unmount();
    }
    assertNoErrors(r);
  }
});

test('tcp connection: the 메시지 tab lists the decoded messages of its trace', async () => {
  const r = await render({ event: MONGO_CONN });
  try {
    await openRow(r, MONGO_CONN);
    const conn = one(MONGO_CONN);
    assert.ok(r.textOf(r.query('.logs-drawer')).includes('mongodb'), 'decoder outcome in the overview');
    await r.click(await r.waitFor(() => tabButton(r, '메시지')));
    const rows = await r.waitFor(() => {
      const list = r.queryAll('[data-testid=tcp-message-row]');
      return list.length === REC.messageCounts[MONGO_CONN] ? list : null;
    });
    const query = r.requests.map((q) => new URL(q.url, 'http://x')).find((u) => u.searchParams.get('kind') === 'tcp-message' && u.searchParams.get('trace') === conn.traceId);
    assert.ok(query, 'kind=tcp-message&trace=<traceId>');
    const expected = R[ev(`?kind=tcp-message&trace=${encodeURIComponent(conn.traceId)}&limit=500`)].items
      .map((m) => m.tcpMessage)
      .sort((a, b) => a.seq - b.seq);
    rows.forEach((row, i) => {
      assert.ok(r.textOf(row).includes(expected[i].command), `${i}: ${r.textOf(row)}`);
      assert.ok(r.textOf(row).includes(expected[i].summary));
    });
    assert.ok(r.textOf(rows[0]).includes('ismaster'), 'ordered by seq');
    assert.ok(!r.text().includes('[object Object]'));

    // A row opens the message: command, summary and the decoded document.
    await r.click(rows[2]);
    const id = rows[2].getAttribute('data-event-id');
    await r.waitFor(() => r.requests.some((q) => q.url.endsWith(`/events/${encodeURIComponent(id)}`)) && tabButton(r, '문서'));
    const msg = one(id).tcpMessage;
    assert.ok(r.textOf(r.query('.logs-drawer')).includes(msg.summary));
    await r.click(tabButton(r, '문서'));
    const doc = await r.waitFor(() => r.query('[data-testid=tcp-message-document]'));
    assert.ok(r.textOf(doc).includes('request'), r.textOf(doc));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('redis connection: pushes and replies are listed, a connection without messages shows the empty text', async () => {
  const empty = clone(R[ev(`?kind=tcp-message&trace=${encodeURIComponent(one(REDIS_CONN).traceId)}&limit=500`)]);
  empty.items = [];
  const r = await render({ event: REDIS_CONN, extra: { [`GET ${ev(`?kind=tcp-message&trace=${encodeURIComponent(one(REDIS_CONN).traceId)}&limit=500`)}`]: empty } });
  try {
    await openRow(r, REDIS_CONN);
    await r.click(await r.waitFor(() => tabButton(r, '메시지')));
    await r.waitFor(() => r.text().includes('디코딩된 메시지가 없습니다'));
    assert.equal(r.queryAll('[data-testid=tcp-message-row]').length, 0);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
  const full = await render({ event: REDIS_CONN });
  try {
    await openRow(full, REDIS_CONN);
    await full.click(await full.waitFor(() => tabButton(full, '메시지')));
    await full.waitFor(() => full.queryAll('[data-testid=tcp-message-row]').length > 0);
    const text = full.textOf(full.query('[data-testid=tcp-messages]'));
    assert.ok(text.includes('redis'));
    assert.ok(text.includes(`${REC.messageCounts[REDIS_CONN]}`));
  } finally {
    await full.unmount();
  }
  assertNoErrors(full);
});

test('narrow viewport: the drawer renders the replay box and the messages tab without errors', async () => {
  const r = await render({ event: REC.httpEventId, width: 420, height: 800 });
  try {
    await openRow(r, REC.httpEventId);
    await r.click(await r.waitFor(() => r.query('[data-testid=replay-button]')));
    await r.waitFor(() => r.query('[data-testid=replay-result]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

// Replay gating (§G): owner or admin, and only while the run is running|degraded.
const hasButton = (r) => !!r.query('[data-testid=replay-button]');
async function replayAccess(extra, { expectButton }) {
  const r = await render({ event: REC.httpEventId, extra });
  try {
    await openRow(r, REC.httpEventId);
    await r.waitFor(() => r.requests.some((q) => q.url.endsWith('/api/sim/me')) && r.requests.some((q) => q.url.endsWith(`/api/sim/runs/${encodeURIComponent(RUN)}`)));
    if (expectButton) await r.waitFor(() => hasButton(r));
    else await new Promise((res) => setTimeout(res, 50));
    return { has: hasButton(r), hint: r.query('[data-testid=replay-hint]') && r.textOf(r.query('[data-testid=replay-hint]')), disabled: r.query('[data-testid=replay-button-disabled]')?.disabled };
  } finally {
    await r.unmount();
  }
}

test('replay gating: the run owner sees the button', async () => {
  const res = await replayAccess({}, { expectButton: true });
  assert.equal(res.has, true);
  assert.equal(res.hint, null);
});

test('replay gating: another member does not see the button nor the hint', async () => {
  const other = clone(ME);
  other.user.id = 'someone-else';
  other.user.email = 'bob@team.test';
  const res = await replayAccess({ 'GET /api/sim/me': other }, { expectButton: false });
  assert.equal(res.has, false);
  assert.equal(res.hint, null);
});

test('replay gating: a stopped run shows the disabled hint instead of the button', async () => {
  const stopped = { ...clone(RUN_DOC), status: 'stopped' };
  const r = await render({ event: REC.httpEventId, extra: { [`GET /api/sim/runs/${encodeURIComponent(RUN)}`]: stopped } });
  try {
    await openRow(r, REC.httpEventId);
    const hint = await r.waitFor(() => r.query('[data-testid=replay-hint]'));
    assert.ok(r.textOf(hint).includes('실행 중인 Run에서만 재전송할 수 있습니다'), r.textOf(hint));
    assert.equal(hasButton(r), false);
    assert.equal(r.query('[data-testid=replay-button-disabled]').disabled, true);
  } finally {
    await r.unmount();
  }
});

test('replay gating: an admin who is not the owner sees the button', async () => {
  const admin = clone(ME);
  admin.user.id = 'admin-id';
  admin.user.role = 'admin';
  const res = await replayAccess({ 'GET /api/sim/me': admin }, { expectButton: true });
  assert.equal(res.has, true);
});

test('replay gating: a failed /me hides the button', async () => {
  const res = await replayAccess({ 'GET /api/sim/me': { status: 500, body: { error: { code: 'x', message: 'boom' } } } }, { expectButton: false });
  assert.equal(res.has, false);
});
