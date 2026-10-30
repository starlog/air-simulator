// LogsPage M3 render test (FR-8.5 P1, §S1): full-body download, pending/sampled-out/dropped notes, TCP payload hex view
// and chunk timeline. Every response comes from fixtures/logs-m3.json (record-logs-m3.mjs, real proxy capture + ingest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FIXTURES_DIR, assertNoErrors, clone, fixtureFetch, loadFixture, renderPage } from './harness.js';

const FIXTURE = loadFixture('logs-m3');
const RUN = FIXTURE._recorded.runId;
const IDS = FIXTURE._recorded.ids;
const R = FIXTURE.responses;
const ev = (suffix) => `/api/sim/runs/${encodeURIComponent(RUN)}/events${suffix}`;
const one = (id) => R[ev(`/${id}`)];

// /me and the run document are recorded shapes (fixtures/me.json, fixtures/run.json: alice owns the run); only the runId is re-targeted.
const ME = JSON.parse(readFileSync(join(FIXTURES_DIR, 'me.json'), 'utf8')).body;
const RUN_DOC = { ...JSON.parse(readFileSync(join(FIXTURES_DIR, 'run.json'), 'utf8')).body, runId: RUN };
const accessRoutes = () => ({ 'GET /api/sim/me': clone(ME), [`GET /api/sim/runs/${encodeURIComponent(RUN)}`]: clone(RUN_DOC) });

function fixtures() {
  const map = {};
  for (const [path, body] of Object.entries(R)) {
    if (body && body.bodyBase64 !== undefined) {
      map[`GET ${path}`] = () => new Response(Buffer.from(body.bodyBase64, 'base64'), { status: body.status, headers: body.headers });
    } else {
      map[`GET ${path}`] = clone(body);
    }
  }
  return fixtureFetch({ ...accessRoutes(), ...map });
}

const render = () => renderPage('pages/LogsPage.jsx', { hash: `#/runs/${encodeURIComponent(RUN)}/logs?event=`, props: { runId: RUN }, fetch: fixtures() });
const tabButton = (r, label) => r.queryAll('.logs-drawer [role=tab]').find((b) => r.textOf(b).startsWith(label));

async function open(r, id, tab) {
  await r.waitFor(() => r.query(`.logs-row[data-event-id="${id}"]`));
  await r.click(r.query(`.logs-row[data-event-id="${id}"]`));
  await r.waitFor(() => r.requests.some((q) => q.url.endsWith(`/events/${id}`)) && r.query('.logs-drawer .actions'));
  if (tab) {
    await r.click(await r.waitFor(() => tabButton(r, tab)));
  }
}

test('fixture: stored, pending, sampled-out, dropped and tcp events were recorded', () => {
  assert.ok(one(IDS.full).response.bodyRef.fileId);
  assert.equal(one(IDS.pending).response.bodyRef.pending, true);
  assert.equal(one(IDS.sampled).bodySampled, false);
  assert.equal(one(IDS.dropped).response.fullBodyDropped, 'too-large');
  assert.ok(one(IDS.tcpFull).tcp.payload.in.chunks.length >= 2);
  assert.equal(one(IDS.tcpTrunc).tcp.payload.truncated, true);
  assert.equal(one(IDS.tcpPending).tcp.payload.in.pending, true);
});

test('stored full body: content badge and a download link to the body route', async () => {
  const r = await render();
  try {
    await open(r, IDS.full, '응답');
    const a = await r.waitFor(() => r.query('[data-testid=download-response]'));
    assert.equal(a.tagName, 'A');
    assert.equal(a.getAttribute('href'), `/api/sim/runs/${encodeURIComponent(RUN)}/events/${IDS.full}/body/response`);
    assert.ok(r.query('[data-testid=content-badge-event]'));
    assert.ok(r.query('[data-testid=full-body-response] [data-testid=content-badge]'));
    assert.ok(r.textOf(r.query('.logs-drawer')).includes('전체 본문 내려받기'));
    assert.ok(!r.text().includes('[object Object]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('pending full body: download disabled with a hint, no badge', async () => {
  const r = await render();
  try {
    await open(r, IDS.pending, '응답');
    const b = await r.waitFor(() => r.query('[data-testid=download-response]'));
    assert.equal(b.tagName, 'BUTTON');
    assert.equal(b.disabled, true);
    assert.ok(r.textOf(r.query('[data-testid=pending-response]')).includes('업로드'));
    assert.equal(r.query('[data-testid=content-badge-event]'), null);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('sampled-out body and dropped full body show their notes', async () => {
  const r = await render();
  try {
    await open(r, IDS.sampled, '응답');
    assert.ok(r.textOf(await r.waitFor(() => r.query('[data-testid=sampled-out]'))).includes('샘플링'));
    assert.equal(r.query('[data-testid=download-response]'), null);
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
  const r2 = await render();
  try {
    await open(r2, IDS.dropped, '응답');
    assert.ok(r2.textOf(await r2.waitFor(() => r2.query('[data-testid=full-body-dropped]'))).includes('too-large'));
    assert.equal(r2.query('[data-testid=download-response]'), null);
  } finally {
    await r2.unmount();
  }
  assertNoErrors(r2);
});

function expectedHex(buf) {
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

test('tcp payload: hex + ASCII dump of the downloaded bytes and the chunk timeline', async () => {
  const r = await render();
  try {
    await open(r, IDS.tcpFull, '페이로드');
    const inPart = await r.waitFor(() => r.query('[data-testid=tcp-in] [data-testid=hex-dump]'));
    const e = one(IDS.tcpFull);
    const inBytes = Buffer.from(R[ev(`/${IDS.tcpFull}/body/tcp-in`)].bodyBase64, 'base64');
    const outBytes = Buffer.from(R[ev(`/${IDS.tcpFull}/body/tcp-out`)].bodyBase64, 'base64');
    assert.equal(inBytes.length, e.tcp.payload.in.size);
    const dump = (el) => el.textContent.replace(/\s+/g, '');
    assert.ok(dump(inPart).includes(expectedHex(inBytes.subarray(0, 16))));
    assert.ok(r.textOf(inPart).includes('GET'));
    const outPart = await r.waitFor(() => r.query('[data-testid=tcp-out] [data-testid=hex-dump]'));
    assert.ok(dump(outPart).includes(expectedHex(outBytes.subarray(0, 16))));
    // the non-printable bytes (0x00 0x01 0x7f 0x80 0xff 0x0a) show as dots in the ASCII column
    assert.ok(outPart.textContent.includes('.'));
    // chunk timeline: one button per recorded chunk, with offset, size and relative time
    const chunks = r.queryAll('[data-testid=chunks-in] .tcp-chunk');
    assert.equal(chunks.length, e.tcp.payload.in.chunks.length);
    chunks.forEach((b, i) => {
      assert.equal(b.dataset.offset, String(e.tcp.payload.in.chunks[i].offset));
      assert.ok(r.textOf(b).includes(`#${i + 1}`));
    });
    assert.ok(r.textOf(chunks[1]).includes('+'));
    await r.click(chunks[1]);
    const hit = r.queryAll('[data-testid=tcp-in] .hex-row.hit');
    assert.ok(hit.length >= 1);
    assert.ok(r.queryAll('[data-testid=tcp-in] .hex-row').length >= hit.length);
    assert.ok(r.query('[data-testid=tcp-in] [data-testid=download-tcp-in]').getAttribute('href').endsWith('/body/tcp-in'));
    assert.equal(r.query('[data-testid=tcp-truncated]'), null);
    assert.ok(r.query('[data-testid=content-badge-event]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
});

test('tcp payload: truncated flag note; pending parts disable the download and skip the fetch', async () => {
  const r = await render();
  try {
    await open(r, IDS.tcpTrunc, '페이로드');
    await r.waitFor(() => r.query('[data-testid=tcp-truncated]'));
  } finally {
    await r.unmount();
  }
  assertNoErrors(r);
  const r2 = await render();
  try {
    await open(r2, IDS.tcpPending, '페이로드');
    const b = await r2.waitFor(() => r2.query('[data-testid=tcp-in] [data-testid=download-tcp-in]'));
    assert.equal(b.disabled, true);
    assert.equal(r2.query('[data-testid=hex-dump]'), null);
    assert.ok(!r2.requests.some((q) => q.url.includes('/body/')));
  } finally {
    await r2.unmount();
  }
  assertNoErrors(r2);
});
