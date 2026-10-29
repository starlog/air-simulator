// Ingest disk spool (docs/m3-contracts.md §X9, AC-P1-8): ring overflow and outages spill to segment files that are
// replayed in order after recovery; the byte cap evicts the oldest segments; heartbeats carry spool stats.
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { loadProxyConfig, DEFAULT_SPOOL_MAX_BYTES } from '../src/config.js';
import { createIngestClient } from '../src/ingest-client.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeoutMs = 5000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(stepMs);
  }
}

const servers = [];
const dirs = [];
const clients = [];
after(async () => {
  for (const c of clients) await c.close().catch(() => {});
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise((r) => s.close(() => r()));
  }
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'airsim-spool-'));
  dirs.push(d);
  return d;
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

/**
 * In-process fake ingest. `state.down` = false | '503' | 'reset' (connection destroyed, i.e. unreachable).
 * Records decoded /events batches and /heartbeat bodies.
 */
async function fakeIngest() {
  const state = { down: false };
  const batches = [];
  const heartbeats = [];
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const raw = await readBody(req);
    requests.push({ method: req.method, url: req.url });
    if (state.down === 'reset') {
      req.socket.destroy();
      return;
    }
    if (state.down) {
      res.writeHead(503).end('down');
      return;
    }
    if (req.url === '/ingest/v1/heartbeat') {
      heartbeats.push(JSON.parse(raw.toString('utf8')));
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      return;
    }
    const text = req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
    const events = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
    batches.push(events);
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ accepted: events.length }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, state, batches, heartbeats, requests, all: () => batches.flat() };
}

const ev = (i) => ({
  id: `e${i}`,
  runId: 'r1',
  serviceId: 's1',
  kind: 'http',
  direction: 'ingress',
  request: { method: 'GET', path: `/x/${i}`, headers: {}, body: `req-${i}`, bodySize: 5 },
  response: { status: 200, headers: {}, body: `res-${i}`, bodySize: 5 },
});

const cfgFor = (url, extra = {}) => ({ ingestUrl: url, token: 'tok-1', runId: 'r1', serviceId: 's1', ...extra });

function client(cfg, options) {
  const c = createIngestClient(cfg, options);
  clients.push(c);
  return c;
}

function segmentFiles(dir) {
  return fs
    .readdirSync(dir)
    .filter((n) => /^spool-\d+\.ndjson$/.test(n))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]));
}

function idsOf(list) {
  return list.map((e) => e.id);
}

function range(from, to) {
  return Array.from({ length: to - from + 1 }, (_, i) => `e${from + i}`);
}

describe('ingest disk spool', () => {
  test('events beyond the ring buffer land in segments and are replayed in order after recovery', async () => {
    const srv = await fakeIngest();
    srv.state.down = '503';
    const dir = tmpDir();
    const c = client(cfgFor(srv.url, { spoolDir: dir }), {
      ringSize: 5,
      maxBatchEvents: 3,
      flushIntervalMs: 60000,
      minBackoffMs: 20,
      maxBackoffMs: 40,
      spoolSegmentBytes: 700,
      spoolAfterMs: 60000, // only the ring overflow spills in this test
    });
    for (let i = 1; i <= 40; i += 1) assert.equal(c.enqueue(ev(i)), true);

    const files = segmentFiles(dir);
    assert.ok(files.length >= 2, `expected several segments, got ${files.length}`);
    let onDisk = 0;
    for (const f of files) {
      const size = fs.statSync(path.join(dir, f)).size;
      assert.ok(size <= 700, `segment ${f} is ${size} bytes`);
      onDisk += fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).length;
    }
    assert.ok(onDisk >= 35, `expected the overflow on disk, got ${onDisk}`);
    assert.equal(c.dropped(), 0, 'nothing dropped while the spool has room');
    assert.equal(c.queueLength(), 40);
    const st = c.spoolStats();
    assert.equal(st.segments, files.length);
    assert.equal(st.bytes, files.reduce((n, f) => n + fs.statSync(path.join(dir, f)).size, 0));

    await c.flush(200); // still down: returns within the timeout
    assert.ok(srv.requests.length >= 1);
    assert.equal(srv.batches.length, 0);

    // Events arriving during the outage queue behind the spool.
    for (let i = 41; i <= 45; i += 1) c.enqueue(ev(i));

    srv.state.down = false;
    await c.flush(5000);
    assert.equal(c.queueLength(), 0);
    const got = srv.all();
    assert.deepEqual(idsOf(got), range(1, 45), 'in order, no loss, no duplicates');
    for (const e of got) {
      assert.equal(e.bodyDropped, undefined, `${e.id} kept its body`);
      assert.equal(e.request.body, `req-${e.id.slice(1)}`);
    }
    assert.ok(srv.batches.every((b) => b.length <= 3));
    assert.deepEqual(segmentFiles(dir), [], 'replayed segments are deleted');
    assert.deepEqual(c.spoolStats(), { bytes: 0, segments: 0 });
    assert.equal(c.dropped(), 0);
  });

  test('an unreachable ingest for longer than the threshold moves queued batches to disk', async () => {
    const srv = await fakeIngest();
    srv.state.down = 'reset';
    const dir = tmpDir();
    const c = client(cfgFor(srv.url, { spoolDir: dir }), {
      ringSize: 1000,
      maxBatchEvents: 4,
      flushIntervalMs: 10,
      minBackoffMs: 20,
      maxBackoffMs: 40,
      spoolAfterMs: 150,
    });
    for (let i = 1; i <= 6; i += 1) c.enqueue(ev(i));
    await sleep(60);
    assert.deepEqual(segmentFiles(dir), [], 'no spill before the threshold');

    await waitFor(() => segmentFiles(dir).length > 0, 3000);
    await waitFor(() => c.stats().queue === 0 && c.queueLength() === 6, 3000);
    const lines = segmentFiles(dir).flatMap((f) =>
      fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id),
    );
    assert.deepEqual(lines, range(1, 6));

    // Still unreachable: newer events go to disk in batches too.
    for (let i = 7; i <= 14; i += 1) c.enqueue(ev(i));
    assert.ok(c.spoolStats().bytes > 0);

    srv.state.down = false;
    await c.flush(5000);
    assert.deepEqual(idsOf(srv.all()), range(1, 14));
    assert.equal(c.dropped(), 0);
    assert.deepEqual(c.spoolStats(), { bytes: 0, segments: 0 });
  });

  test('the byte cap evicts the oldest segments and counts them in dropped', async () => {
    const srv = await fakeIngest();
    srv.state.down = '503';
    const dir = tmpDir();
    const c = client(cfgFor(srv.url, { spoolDir: dir, spoolMaxBytes: 2000 }), {
      ringSize: 2,
      maxBatchEvents: 2,
      flushIntervalMs: 60000,
      minBackoffMs: 20,
      maxBackoffMs: 40,
      spoolSegmentBytes: 500,
      spoolAfterMs: 60000,
    });
    const total = 60;
    for (let i = 1; i <= total; i += 1) c.enqueue(ev(i));
    const st = c.spoolStats();
    assert.ok(st.bytes <= 2000, `spool bytes ${st.bytes} within the cap`);
    assert.ok(st.segments >= 1);
    const dropped = c.dropped();
    assert.ok(dropped > 0, 'oldest segments were evicted');
    assert.equal(c.stats().spool.dropped, dropped);
    assert.equal(c.queueLength(), total - dropped);
    const first = segmentFiles(dir)[0];
    const firstId = JSON.parse(fs.readFileSync(path.join(dir, first), 'utf8').split('\n')[0]).id;
    assert.equal(firstId, `e${dropped + 1}`, 'what remains starts right after the evicted events');

    srv.state.down = false;
    await c.flush(5000);
    const got = idsOf(srv.all());
    assert.equal(got.length + c.dropped(), total, 'every event is delivered or counted as dropped');
    assert.deepEqual(got, range(total - got.length + 1, total), 'the newest events survive, in order');
    assert.equal(new Set(got).size, got.length);
    assert.deepEqual(segmentFiles(dir), []);
  });

  test('heartbeats carry spool stats', async () => {
    const srv = await fakeIngest();
    const dir = tmpDir();
    const c = client(cfgFor(srv.url, { spoolDir: dir }), {
      ringSize: 2,
      maxBatchEvents: 2,
      flushIntervalMs: 60000,
      minBackoffMs: 5000,
      maxBackoffMs: 5000,
      spoolAfterMs: 60000,
    });
    srv.state.down = '503';
    for (let i = 1; i <= 10; i += 1) c.enqueue(ev(i));
    const st = c.spoolStats();
    assert.ok(st.bytes > 0 && st.segments >= 1);
    // Hold off the replay so the stats are stable: the client is in backoff after its first failure.
    await waitFor(() => c.stats().failures >= 1, 2000);
    srv.state.down = false;
    assert.equal(await c.heartbeat({ epoch: 'ep1', queue: c.queueLength(), dropped: c.dropped() }), true);
    const hb = srv.heartbeats.at(-1);
    assert.equal(hb.epoch, 'ep1');
    assert.equal(hb.queue, 10);
    assert.deepEqual(hb.spool, c.spoolStats());
    assert.ok(hb.spool.bytes > 0);

    await c.flush(5000);
    assert.deepEqual(idsOf(srv.all()), range(1, 10));
    assert.equal(await c.heartbeat({ epoch: 'ep1' }), true);
    assert.deepEqual(srv.heartbeats.at(-1).spool, { bytes: 0, segments: 0 });
  });

  test('segments left by a previous process are replayed first; close keeps undelivered events on disk', async () => {
    const srv = await fakeIngest();
    srv.state.down = 'reset';
    const dir = tmpDir();
    const opts = { ringSize: 100, flushIntervalMs: 60000, minBackoffMs: 20, maxBackoffMs: 40, flushTimeoutMs: 150 };
    const c1 = client(cfgFor(srv.url, { spoolDir: dir }), { ...opts, ringSize: 3, maxBatchEvents: 2 });
    for (let i = 1; i <= 8; i += 1) c1.enqueue(ev(i));
    await c1.close(); // ingest down: ring contents are written to the spool
    assert.ok(segmentFiles(dir).length >= 1);
    const ids = segmentFiles(dir).flatMap((f) =>
      fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).id),
    );
    assert.deepEqual([...ids].sort(), range(1, 8).sort(), 'all undelivered events are on disk');

    srv.state.down = false;
    const c2 = client(cfgFor(srv.url, { spoolDir: dir }), opts);
    c2.enqueue(ev(9));
    await c2.flush(5000);
    const got = idsOf(srv.all());
    assert.equal(got.length, 9);
    assert.equal(new Set(got).size, 9);
    assert.equal(got.at(-1), 'e9', 'leftover segments go before new events');
    assert.deepEqual(segmentFiles(dir), []);
  });

  test('spool is off when the env is unset', async () => {
    const base = {
      AIRSIM_RUN_ID: 'r1',
      AIRSIM_SERVICE_ID: 's1',
      AIRSIM_TOKEN: 'tok',
      AIRSIM_INGEST_URL: 'http://127.0.0.1:1/',
      AIRSIM_SUBNETS: JSON.stringify({ ctl: '10.0.0.0/26', sim: '10.0.0.64/26' }),
    };
    const off = loadProxyConfig(base);
    assert.equal(off.spoolDir, null);
    assert.equal(off.spoolMaxBytes, DEFAULT_SPOOL_MAX_BYTES);
    assert.equal(DEFAULT_SPOOL_MAX_BYTES, 209715200);
    assert.equal(loadProxyConfig({ ...base, AIRSIM_SPOOL_DIR: '' }).spoolDir, null);
    const dir = tmpDir();
    const on = loadProxyConfig({ ...base, AIRSIM_SPOOL_DIR: ` ${dir} `, AIRSIM_SPOOL_MAX_BYTES: '1048576' });
    assert.equal(on.spoolDir, dir);
    assert.equal(on.spoolMaxBytes, 1048576);
    assert.throws(() => loadProxyConfig({ ...base, AIRSIM_SPOOL_MAX_BYTES: 'lots' }), /AIRSIM_SPOOL_MAX_BYTES/);

    const srv = await fakeIngest();
    srv.state.down = '503';
    const c = client(
      { ...cfgFor(srv.url), spoolDir: off.spoolDir, spoolMaxBytes: off.spoolMaxBytes },
      { ringSize: 3, flushIntervalMs: 60000, minBackoffMs: 20, maxBackoffMs: 40, spoolAfterMs: 0 },
    );
    for (let i = 1; i <= 5; i += 1) c.enqueue(ev(i));
    assert.equal(c.dropped(), 2, 'ring buffer behaviour: oldest events dropped');
    assert.equal(c.spoolStats(), null);
    assert.equal(c.stats().spool, null);
    srv.state.down = false;
    assert.equal(await c.heartbeat({ epoch: 'x' }), true);
    assert.equal('spool' in srv.heartbeats.at(-1), false);
    await c.flush(5000);
    assert.deepEqual(idsOf(srv.all()), ['e3', 'e4', 'e5']);
    assert.deepEqual(fs.readdirSync(dir), [], 'nothing written to a directory the client was not given');

    // A client built from a config with the env set uses the spool.
    const c2 = client({ ...cfgFor(srv.url), spoolDir: on.spoolDir, spoolMaxBytes: on.spoolMaxBytes }, { ringSize: 3 });
    assert.deepEqual(c2.spoolStats(), { bytes: 0, segments: 0 });
  });
});
