// AC-P1-17 (full body), AC-P1-18 (TCP payload capture) and AC-P1-16 (run archives) end to end.
// Config: examples/golden-store/sim-rest.yaml with store-web `capture.fullBody: true` and store-db
// `serves[tcp].capture.payload: true` (M3 §C3/§C4, §X10/§X11, §S1, §S12).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { E2E, startStack, loadGolden } from './helpers.js';
// Worktrees resolve @airsim/shared to the main checkout: import the workspace source by relative path.
import { parseConfig } from '../../../shared/src/config-schema.js';
import { startRetention } from '../../server/retention.js';

const t = E2E ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BLOB_BYTES = 5 * 1024 * 1024;
const INLINE_BYTES = 64 * 1024;
const TCP_DATA = 'GET / HTTP/1.0\r\n\r\n'; // mongod answers an HTTP request on its native port, then closes.

let stack;
let runId;
let archiveDir;
let rawConfig;
const ids = {}; // eventIds recorded by the tests: blob, tcp
const shas = {}; // sha256 of stored parts by `${eventId}:${part}`

const idOf = (e) => e?._id ?? e?.id;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Deterministic web-client /blob payload: byte i = i mod 251. */
function blobBytes(n) {
  const b = Buffer.allocUnsafe(n);
  for (let i = 0; i < n; i++) b[i] = i % 251;
  return b;
}

async function poll(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(1000);
  }
  throw new Error(`timeout waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** Pages through the event list API (bodyless). */
async function listAll(id, params = {}) {
  const items = [];
  let cursor;
  do {
    const qs = new URLSearchParams({ ...params, limit: '500' });
    if (cursor) qs.set('cursor', cursor);
    const r = await stack.api(`/api/sim/runs/${id}/events?${qs}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    items.push(...r.body.items);
    cursor = r.body.nextCursor;
  } while (cursor);
  return items;
}

/** Downloads one stored part: { status, buf, headers }. */
async function download(id, eventId, part) {
  const res = await fetch(`${stack.adminUrl}/api/sim/runs/${id}/events/${eventId}/body/${part}`);
  return { status: res.status, buf: Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

/** NDJSON export (gzip transfer, decoded by fetch) parsed into events. */
async function exportNdjson(id, params = {}) {
  const qs = new URLSearchParams({ format: 'ndjson', ...params });
  const res = await fetch(`${stack.adminUrl}/api/sim/runs/${id}/events/export?${qs}`);
  assert.equal(res.status, 200, await res.clone().text());
  const text = await res.text();
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

/** Metrics through the API, rows sorted for comparison. */
async function metricsOf(id) {
  const r = await stack.api(`/api/sim/runs/${id}/metrics?step=5s&groupBy=service,direction,decision,statusClass`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return (r.body.series || []).map((x) => JSON.stringify(x)).sort();
}

/** Event comparable across an archive import: stored-file ids are reassigned when bodies are restored. */
function comparable(e) {
  const c = structuredClone(e);
  for (const ref of [c.request?.bodyRef, c.response?.bodyRef, c.tcp?.payload?.in, c.tcp?.payload?.out]) {
    if (ref && typeof ref === 'object') delete ref.fileId;
  }
  return c;
}
const byId = (events) => new Map(events.map((e) => [idOf(e), comparable(e)]));

const targetOf = (svc) => stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
  '--filter', `label=io.aircode.sim.service=${svc}`, '--filter', 'label=io.aircode.sim.role=target']).trim();

function captureConfig() {
  return loadGolden('sim-rest', (config) => {
    for (const svc of config.services) {
      if (svc.id === 'store-api') svc.image = 'aircode/store-api:3.4.1'; // ignore STORE_API_IMAGE
      if (svc.id === 'store-web') svc.capture = { ...(svc.capture || {}), fullBody: true };
      if (svc.id === 'store-db') {
        svc.serves = svc.serves.map((s) => (s.protocol === 'tcp' ? { ...s, capture: { payload: true } } : s));
      }
    }
    return config;
  });
}

before(async () => {
  if (!E2E) return;
  archiveDir = mkdtempSync(join(tmpdir(), 'airsim-e2e-archives-'));
  stack = await startStack({ archiveDir });
  rawConfig = captureConfig();
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config: rawConfig } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  runId = r.body.runId;
  await stack.waitForStatus(runId, ['running']);
});

after(async () => {
  if (stack) await stack.stop();
  if (archiveDir) rmSync(archiveDir, { recursive: true, force: true });
});

t('AC-P1-18: capture.payload yields the tcp-payload-unmasked warning and reaches the store-db plan', async () => {
  const dbIndex = rawConfig.services.findIndex((s) => s.id === 'store-db');
  const parsed = parseConfig(rawConfig);
  assert.equal(parsed.ok, true, JSON.stringify(parsed.errors));
  const w = (parsed.warnings || []).find((x) => x.code === 'tcp-payload-unmasked');
  assert.ok(w, JSON.stringify(parsed.warnings));
  assert.equal(w.path, `services[${dbIndex}].serves[0].capture.payload`);
  const dbSvc = parsed.config.services[dbIndex];
  assert.deepEqual(dbSvc.serves[0].capture, { payload: true, maxBytesPerDirection: 65536, decoder: null });

  // The plan of store-db carries the capture settings on its tcp ingress listener (§P4).
  const p = await stack.api(`/api/sim/runs/${runId}/services/store-db/plan`);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const ing = (p.body.ingress || []).find((l) => l.mode === 'tcp' && l.port === 27017);
  assert.ok(ing, JSON.stringify(p.body.ingress));
  assert.equal(ing.capture?.payload, true, JSON.stringify(ing));

  // Server-side config validation (`airsim validate` prints res.warnings) reports the warning too.
  const v = await stack.api('/api/sim/configs/validate', { method: 'POST', body: { config: rawConfig } });
  assert.equal(v.status, 200, JSON.stringify(v.body));
  assert.equal(v.body.ok, true, JSON.stringify(v.body.errors));
  assert.ok(
    (v.body.warnings || []).some((x) => x.code === 'tcp-payload-unmasked'),
    `validate response has no tcp-payload-unmasked warning: ${JSON.stringify(Object.keys(v.body))}`,
  );
});

t('AC-P1-17: a 5 MiB response keeps 64 KiB inline, the full body downloads with matching sha256 and exports', async () => {
  const expected = blobBytes(BLOB_BYTES);
  const expectedSha = sha256(expected);
  const url = new URL('/blob', await stack.expose(runId, 'store-web', 3000));
  url.searchParams.set('bytes', String(BLOB_BYTES));
  const res = await fetch(url);
  assert.equal(res.status, 200);
  const got = Buffer.from(await res.arrayBuffer());
  assert.equal(got.length, BLOB_BYTES);
  assert.equal(sha256(got), expectedSha);

  // The body reference is applied once the proxy's upload landed (pending -> { fileId, size, sha256 }).
  const listed = await poll(async () => {
    const items = await listAll(runId, { service: 'store-web', direction: 'ingress', kind: 'http' });
    return items.find((e) => e.request?.path === '/blob' && e.response?.bodyRef?.fileId);
  }, 90000, 'store-web /blob event with a stored response bodyRef');
  ids.blob = idOf(listed);

  const ev = (await stack.api(`/api/sim/runs/${runId}/events/${ids.blob}`)).body;
  assert.equal(ev.response.status, 200);
  assert.equal(ev.response.bodySize, BLOB_BYTES);
  assert.equal(ev.response.truncated, true);
  assert.equal(ev.response.encoding, 'base64');
  const inline = Buffer.from(ev.response.body, 'base64');
  assert.equal(inline.length, INLINE_BYTES, 'event keeps the first 64 KiB');
  assert.ok(inline.equals(expected.subarray(0, INLINE_BYTES)), 'inline bytes are the head of the body');
  assert.equal(ev.response.bodyRef.size, BLOB_BYTES);
  assert.equal(ev.response.bodyRef.sha256, expectedSha);
  assert.equal(ev.response.bodyRef.pending, undefined);

  const d = await download(runId, ids.blob, 'response');
  assert.equal(d.status, 200, d.buf.toString().slice(0, 300));
  assert.equal(d.buf.length, BLOB_BYTES);
  assert.equal(sha256(d.buf), expectedSha);
  assert.equal(d.headers.get('x-air-sha256'), expectedSha);
  assert.equal(d.headers.get('content-length'), String(BLOB_BYTES));
  assert.match(d.headers.get('content-disposition') || '', /^attachment/);
  assert.match(d.headers.get('content-type') || '', /application\/octet-stream/);
  shas[`${ids.blob}:response`] = expectedSha;

  // No request body was stored for a GET.
  assert.equal((await download(runId, ids.blob, 'request')).status, 404);

  const exported = await exportNdjson(runId, { service: 'store-web', fullBodies: 'true' });
  const line = exported.find((e) => idOf(e) === ids.blob);
  assert.ok(line, 'exported NDJSON contains the /blob event');
  assert.ok(line.fullBody?.response, `fullBody.response missing: ${JSON.stringify(Object.keys(line.fullBody || {}))}`);
  const full = Buffer.from(line.fullBody.response, 'base64');
  assert.equal(full.length, BLOB_BYTES);
  assert.equal(sha256(full), expectedSha);
  // Without fullBodies the export keeps only the inline body.
  const plain = (await exportNdjson(runId, { service: 'store-web' })).find((e) => idOf(e) === ids.blob);
  assert.ok(plain);
  assert.equal(plain.fullBody, undefined);
});

t('AC-P1-18: store-api -> store-db connection records tcp-in/tcp-out bytes matching the wire', async () => {
  const apiTarget = targetOf('store-api');
  assert.ok(apiTarget, 'store-api target container');
  const since = Date.now();
  const u = new URL('http://127.0.0.1:8080/__tcp');
  u.searchParams.set('target', 'store-db:27017');
  u.searchParams.set('data', TCP_DATA);
  u.searchParams.set('timeoutMs', '5000');
  const out = JSON.parse(stack.docker(['exec', apiTarget, 'wget', '-q', '-T', '15', '-O', '-', '--post-data=', u.toString()]));
  assert.equal(out.error, undefined, JSON.stringify(out));
  assert.equal(out.bytesOut, Buffer.byteLength(TCP_DATA));
  assert.ok(out.bytesIn > 0, `mongod answered nothing: ${JSON.stringify(out)}`);
  const wireOut = Buffer.from(out.hex, 'hex');
  assert.match(wireOut.toString('latin1'), /^HTTP\/1\.0 200 OK/);

  const listed = await poll(async () => {
    const items = await listAll(runId, { service: 'store-db', direction: 'ingress', kind: 'tcp' });
    return items.find((e) => e.phase === 'closed' && new Date(e.ts).getTime() >= since - 5000
      && e.tcp?.payload?.in?.fileId && e.tcp?.payload?.out?.fileId);
  }, 90000, 'closed store-db tcp event with stored tcp-in/tcp-out payloads');
  ids.tcp = idOf(listed);

  const ev = (await stack.api(`/api/sim/runs/${runId}/events/${ids.tcp}`)).body;
  assert.equal(ev.kind, 'tcp');
  assert.equal(ev.peer?.to, 'store-db');
  assert.equal(ev.tcp.bytesIn, out.bytesOut);
  assert.equal(ev.tcp.bytesOut, out.bytesIn);
  const pay = ev.tcp.payload;
  assert.equal(pay.truncated, false);
  const wireIn = Buffer.from(TCP_DATA, 'utf8');
  for (const [dir, part, bytes] of [['in', 'tcp-in', wireIn], ['out', 'tcp-out', wireOut]]) {
    assert.equal(pay[dir].size, bytes.length, `${part} size`);
    assert.equal(pay[dir].sha256, sha256(bytes), `${part} sha256`);
    assert.ok(Array.isArray(pay[dir].chunks) && pay[dir].chunks.length >= 1, `${part} chunks`);
    assert.equal(pay[dir].chunks.reduce((s, c) => s + c.length, 0), bytes.length, `${part} chunk lengths`);
    const d = await download(runId, ids.tcp, part);
    assert.equal(d.status, 200, d.buf.toString().slice(0, 300));
    assert.equal(d.buf.toString('hex'), bytes.toString('hex'), `${part} bytes (hex) match the wire`);
    assert.equal(d.headers.get('x-air-sha256'), sha256(bytes));
    const chunks = JSON.parse(Buffer.from(d.headers.get('x-air-chunks') || '', 'base64').toString('utf8'));
    assert.deepEqual(chunks.map((c) => [c.offset, c.length]), pay[dir].chunks.map((c) => [c.offset, c.length]));
    assert.ok(chunks.every((c) => !Number.isNaN(Date.parse(c.ts))), `${part} chunk timestamps`);
    shas[`${ids.tcp}:${part}`] = sha256(bytes);
  }
});

t('AC-P1-16: stopping archives the run; after a retention purge the import restores events, bodies and metrics', async () => {
  assert.ok(ids.blob && ids.tcp, 'earlier tests recorded the full-body and tcp-payload events');
  const stop = await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
  assert.equal(stop.status, 200, JSON.stringify(stop.body));
  await stack.waitForStatus(runId, ['stopped'], 180000);

  const entry = await poll(async () => {
    const r = await stack.api('/api/sim/archives');
    return r.status === 200 && (r.body.items || []).find((x) => x.runId === runId);
  }, 120000, 'archive index entry');
  await stack.server.ctx.archives.idle();
  assert.match(entry.file, new RegExp(`^${runId}\\.tar\\.(zst|gz)$`));
  const file = join(archiveDir, entry.file);
  assert.ok(existsSync(file), `archive file ${file}`);
  assert.equal(statSync(file).size, entry.sizeBytes);
  assert.equal(entry.imported, false);
  const dl = await fetch(`${stack.adminUrl}/api/sim/archives/${runId}`);
  assert.equal(dl.status, 200);
  assert.equal(Buffer.from(await dl.arrayBuffer()).length, entry.sizeBytes);

  // Snapshot through the API: every event (system included) with its full bodies, and the metrics.
  const beforeEvents = await exportNdjson(runId, { system: 'true', fullBodies: 'true' });
  const beforeMetrics = await metricsOf(runId);
  assert.ok(beforeEvents.some((e) => idOf(e) === ids.blob) && beforeEvents.some((e) => idOf(e) === ids.tcp));
  assert.ok(beforeMetrics.length > 0, 'metrics recorded');

  // Retention with a cutoff of "now": everything of the stopped run is older, so it is purged.
  const retention = startRetention({ ...stack.server.ctx, config: { ...stack.server.ctx.config, retentionDays: 0 } });
  let purged;
  try {
    purged = await retention.runOnce();
  } finally {
    retention.stop();
  }
  assert.ok(purged, 'retention runOnce succeeded');
  assert.ok(purged.events >= beforeEvents.length, JSON.stringify(purged));
  assert.equal((await listAll(runId, { system: 'true' })).length, 0, 'events purged');
  assert.equal((await metricsOf(runId)).length, 0, 'metrics purged');
  assert.ok(existsSync(file), 'archive file survives the purge');

  // Import refuses while the run exists, then restores after the run is deleted.
  const conflict = await stack.api(`/api/sim/archives/${runId}/import`, { method: 'POST', body: {} });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
  const del = await stack.api(`/api/sim/runs/${runId}`, { method: 'DELETE' });
  assert.equal(del.status, 200, JSON.stringify(del.body));
  assert.equal((await stack.api(`/api/sim/runs/${runId}`)).status, 404);
  assert.equal((await download(runId, ids.blob, 'response')).status, 404);

  const imp = await stack.api(`/api/sim/archives/${runId}/import`, { method: 'POST', body: {} });
  assert.equal(imp.status, 200, JSON.stringify(imp.body));
  assert.equal(imp.body.runId, runId);
  assert.equal(imp.body.events, beforeEvents.length);
  assert.ok(imp.body.bodies >= 3, JSON.stringify(imp.body));
  assert.ok(imp.body.metrics > 0, JSON.stringify(imp.body));

  const run = (await stack.api(`/api/sim/runs/${runId}`)).body;
  assert.equal(run.archived, true);
  assert.equal(run.status, 'stopped');
  const listedArchive = (await stack.api('/api/sim/archives')).body.items.find((x) => x.runId === runId);
  assert.equal(listedArchive?.imported, true);

  const afterEvents = await exportNdjson(runId, { system: 'true', fullBodies: 'true' });
  const before = byId(beforeEvents);
  const restored = byId(afterEvents);
  assert.deepEqual([...restored.keys()].sort(), [...before.keys()].sort(), 'same event ids');
  for (const [id, e] of before) assert.deepEqual(restored.get(id), e, `event ${id} restored unchanged`);

  for (const [key, sha] of Object.entries(shas)) {
    const [eventId, part] = key.split(':');
    const d = await download(runId, eventId, part);
    assert.equal(d.status, 200, `${key}: ${d.buf.toString().slice(0, 200)}`);
    assert.equal(sha256(d.buf), sha, `${key} sha256 after import`);
  }
  const blobEvent = (await stack.api(`/api/sim/runs/${runId}/events/${ids.blob}`)).body;
  assert.equal(blobEvent.response.bodyRef.sha256, shas[`${ids.blob}:response`]);
  assert.equal(Buffer.from(blobEvent.response.body, 'base64').length, INLINE_BYTES);

  assert.deepEqual(await metricsOf(runId), beforeMetrics, 'metrics restored');
});
