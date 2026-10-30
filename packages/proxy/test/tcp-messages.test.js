// tcp-message events (docs/m4-contracts.md §X1 registry, §X2 wiring, §V event fields).
// An in-process TCP relay (startTcpRelay, plan compiled by the real compiler) sits in front of a fake server that
// replays the recorded wire sessions in fixtures/tcp/*.json byte for byte.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startTcpRelay } from '../src/tcp.js';
import { createCapture } from '../src/capture.js';
import { DECODERS, createDecoder, redactDocument } from '../src/decoders/index.js';
// Relative import: worktrees resolve workspace packages to the main checkout.
import { compilePlan } from '../../protocol-server/server/compiler/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'tcp', `${name}.json`), 'utf8'));
/** Connections of a fixture as arrays of { dir, buf } (mongodb has several, redis/postgres one). */
const connectionsOf = (fx) => (fx.connections || [fx]).map((c) => c.chunks.map((ch) => ({ dir: ch.dir, buf: Buffer.from(ch.data, 'base64') })));

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout waiting for condition');
};

const dirs = [];
const cleanups = [];
after(async () => {
  for (const c of cleanups) await c().catch(() => {});
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

/** Waits until `received()` bytes reach `n` (or the socket closed). */
function waitBytes(sock, received, n) {
  return new Promise((resolve) => {
    const check = () => {
      if (received() >= n || sock.destroyed) {
        sock.off('data', onData);
        sock.off('close', check);
        resolve();
      }
    };
    const onData = () => setImmediate(check);
    sock.on('data', onData);
    sock.on('close', check);
    check();
  });
}

/**
 * Fake server that replays scripted chunks: for every connection (in order) it takes the next script; 'out' chunks are
 * written once all preceding 'in' bytes arrived.
 */
async function startReplayServer() {
  const scripts = [];
  const server = net.createServer((sock) => {
    const script = scripts.shift() || [];
    let got = 0;
    sock.on('data', (d) => { got += d.length; });
    sock.on('error', () => {});
    (async () => {
      let needIn = 0;
      for (const ch of script) {
        if (ch.dir === 'in') {
          needIn += ch.buf.length;
          continue;
        }
        await waitBytes(sock, () => got, needIn);
        if (sock.destroyed) return;
        sock.write(ch.buf);
      }
    })();
  });
  // The ingress relay dials target:<listener port>: the fake Target listens on [::1]:P, the relay binds 127.0.0.1:P.
  await new Promise((r) => server.listen(0, '::1', r));
  cleanups.push(() => new Promise((r) => server.close(() => r())));
  return { port: server.address().port, scripts };
}

/** Client side of a script: writes 'in' chunks once all preceding 'out' bytes arrived, then ends. */
async function playClient(port, script) {
  const c = net.connect(port, '127.0.0.1');
  c.on('error', () => {});
  await new Promise((r) => c.once('connect', r));
  let got = 0;
  c.on('data', (d) => { got += d.length; });
  let needOut = 0;
  for (const ch of script) {
    if (ch.dir === 'out') {
      needOut += ch.buf.length;
      continue;
    }
    await waitBytes(c, () => got, needOut);
    c.write(ch.buf);
  }
  await waitBytes(c, () => got, needOut);
  c.end();
  if (!c.destroyed) await new Promise((r) => c.once('close', r));
  return got;
}

/**
 * Relay with one tcp ingress listener compiled by the real compiler from a tcp serves entry.
 * @param {object} serveCapture serves[].capture of the tcp entry (decoder, payload, ...).
 * @param {string[]} [redact] capture.redact paths.
 */
async function setup(serveCapture, redact = []) {
  const fake = await startReplayServer();
  const plan = await compilePlan({
    runId: 'r1',
    serviceId: 'db',
    revision: 1,
    simulation: {},
    serves: [],
    capture: { maxBodyBytes: 65536, redact, redactDefaults: true, bodySampleRate: 1, fullBody: false, fullBodyMaxBytes: 10485760, loadSampleRate: 0.01 },
    topology: { ingress: [{ port: fake.port, mode: 'tcp' }], egress: [], peers: {}, ctlGateway: null },
    tcpServes: [{ protocol: 'tcp', port: fake.port, ...(serveCapture ? { capture: serveCapture } : {}) }],
  });
  const bodyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airsim-tcpmsg-'));
  dirs.push(bodyDir);
  const events = [];
  const uploads = [];
  const ingest = {
    enqueue(e) {
      events.push(e);
      for (const d of e[Symbol.for('airsim.fullBodies')] || []) {
        uploads.push({ eventId: e._id, part: d.part, size: d.size, bytes: fs.readFileSync(d.file) });
      }
    },
  };
  const metrics = [];
  const relay = await startTcpRelay({
    cfg: { serviceId: 'db' },
    ips: {},
    plan,
    capture: createCapture(plan, { serviceId: 'db', runId: 'r1', bodyDir }),
    ingest,
    metrics: { record: (e) => metrics.push(e) },
    targetHost: '::1',
    bindHosts: { ingress: ['127.0.0.1'] },
  });
  cleanups.unshift(() => relay.close());
  return { plan, fake, events, uploads, metrics, port: relay.listeners[0].port };
}

/** Plays one connection through the relay and returns its closed event and its tcp-message events. */
async function playConnection(ctx, script) {
  const before = ctx.events.filter((e) => e.kind === 'tcp' && e.phase === 'closed').length;
  ctx.fake.scripts.push(script);
  await playClient(ctx.port, script);
  await until(() => ctx.events.filter((e) => e.kind === 'tcp' && e.phase === 'closed').length > before);
  const closed = ctx.events.filter((e) => e.kind === 'tcp' && e.phase === 'closed')[before];
  const messages = ctx.events.filter((e) => e.kind === 'tcp-message' && e.tcpMessage.connectionEventId === closed._id);
  return { closed, messages };
}

/** What the decoder yields for a script fed directly (the reference for the relay's events). */
function decodeDirect(name, script, { end = true } = {}) {
  const d = createDecoder(name);
  const out = [];
  for (const ch of script) out.push(...d.push(ch.dir, ch.buf));
  if (end) out.push(...d.end());
  return { messages: out, status: d.status };
}

/** Common assertions on the tcp-message events of one connection. */
function assertMessageEvents(messages, closed, expected, { redact = [], decoder } = {}) {
  assert.equal(messages.length, expected.length);
  messages.forEach((ev, i) => {
    const m = expected[i];
    assert.equal(ev.kind, 'tcp-message');
    assert.equal(ev.phase, 'complete');
    assert.equal(ev.runId, 'r1');
    assert.equal(ev.serviceId, 'db');
    assert.equal(ev.direction, closed.direction);
    assert.deepEqual(ev.peer, closed.peer);
    assert.equal(ev.traceId, closed.traceId);
    assert.equal(ev.decision, 'passthrough');
    assert.ok(ev.ts instanceof Date && ev.endTs instanceof Date && ev.ts <= ev.endTs);
    assert.notEqual(ev._id, closed._id);
    const tm = ev.tcpMessage;
    assert.equal(tm.connectionEventId, closed._id);
    assert.equal(tm.seq, i + 1);
    assert.equal(tm.direction, m.dir);
    assert.equal(tm.command, m.command);
    assert.equal(tm.summary, m.summary);
    assert.ok(tm.summary.length <= 200);
    if (m.document === undefined) assert.equal('document' in tm, false);
    else assert.deepEqual(tm.document, redactDocument(m.document, redact, { decoder }));
    if (m.rows === undefined) assert.equal('rows' in tm, false);
    else assert.equal(tm.rows, m.rows);
    if (m.error === undefined || m.error === null) assert.equal('error' in tm, false);
    else assert.deepEqual(tm.error, m.error);
  });
}

// ── registry ────────────────────────────────────────────────────────────────

test('registry: DECODERS, createDecoder dispatch, unknown names fall back, message cap', () => {
  assert.deepEqual([...DECODERS], ['mongodb', 'redis', 'postgres']);
  for (const name of DECODERS) {
    const d = createDecoder(name);
    assert.equal(d.name, name);
    assert.equal(d.status, 'ok');
    assert.equal(d.error, null);
    assert.equal(d.messages, 0);
    assert.deepEqual(d.push('in', Buffer.alloc(0)), []);
  }
  const unknown = createDecoder('mysql');
  assert.equal(unknown.status, 'fallback');
  assert.match(unknown.error, /unknown decoder/);
  assert.deepEqual(unknown.push('in', Buffer.from('x')), []);
  assert.deepEqual(unknown.end(), []);

  // The registry enforces maxMessages for every decoder (redis/postgres have no cap of their own).
  const [redis] = connectionsOf(fixture('redis'));
  const capped = createDecoder('redis', { maxMessages: 3 });
  const got = [];
  for (const ch of redis) got.push(...capped.push(ch.dir, ch.buf));
  got.push(...capped.end());
  assert.equal(got.length, 3);
  assert.equal(capped.status, 'capped');
  assert.equal(capped.messages, 3);
  assert.deepEqual(got.map((m) => m.command), ['PING', 'SET', 'GET']);
});

test('redactDocument: capture.redact path syntax, mongodb request/reply parts, truncated previews, no mutation', () => {
  const doc = { user: { password: 'p', name: 'n' }, list: [{ token: 't1' }, { token: 't2' }] };
  const red = redactDocument(doc, ['$.user.password', "$['list'][*].token", 'not-a-path']);
  assert.deepEqual(red, { user: { password: '****', name: 'n' }, list: [{ token: '****' }, { token: '****' }] });
  assert.equal(doc.user.password, 'p', 'input not mutated');
  assert.deepEqual(redactDocument(doc, ['$..token']).list, [{ token: '****' }, { token: '****' }]);
  assert.equal(redactDocument('SELECT 1', ['$..x']), 'SELECT 1');
  assert.equal(redactDocument(doc, []), doc);

  const mongo = { request: { find: 'users', filter: { email: 'a@b' } }, reply: { cursor: { firstBatch: [{ email: 'a@b' }] } } };
  assert.deepEqual(redactDocument(mongo, ['$.filter.email', '$.cursor.firstBatch[*].email'], { decoder: 'mongodb' }), {
    request: { find: 'users', filter: { email: '****' } },
    reply: { cursor: { firstBatch: [{ email: '****' }] } },
  });
  const preview = JSON.stringify({ request: { insert: 'u', documents: [{ secret: 'abc', other: 1 }] }, reply: { ok: 1 } }).slice(0, 60);
  const truncated = redactDocument({ $truncated: true, bytes: 99999, preview }, ['$.documents[*].secret'], { decoder: 'mongodb' });
  assert.equal(truncated.$truncated, true);
  assert.equal(truncated.bytes, 99999);
  assert.ok(!truncated.preview.includes('abc'));
  assert.ok(truncated.preview.includes('"secret":"****"'));
  const redisPreview = redactDocument({ truncated: true, preview: '{"pw":"hunter2","x":"aaaa' }, ['$.pw'], { decoder: 'redis' });
  assert.equal(redisPreview.preview, '{"pw":"****","x":"aaaa');
  const broken = redactDocument({ truncated: true, preview: 'not json at all' }, ['$.pw'], { decoder: 'redis' });
  assert.ok(!broken.preview.includes('not json'));
});

// ── relay wiring with the recorded sessions ────────────────────────────────

test('redis: one tcp-message per command/reply pair, pushes are dir out, close event gets tcp.decoder', async () => {
  const redact = ['$.f1'];
  const ctx = await setup({ decoder: 'redis', payload: true }, redact);
  assert.deepEqual(ctx.plan.ingress[0].capture, { payload: true, maxBytesPerDirection: 65536, decoder: 'redis' });
  const [script] = connectionsOf(fixture('redis'));
  const { closed, messages } = await playConnection(ctx, script);
  const expected = decodeDirect('redis', script);
  assert.equal(expected.messages.length, 34);
  assertMessageEvents(messages, closed, expected.messages, { redact, decoder: 'redis' });

  assert.equal(messages[0].tcpMessage.command, 'PING');
  const set = messages.find((e) => e.tcpMessage.summary === 'SET user:1 (OK)');
  assert.equal(set.tcpMessage.command, 'SET');
  assert.equal(set.tcpMessage.direction, 'in');
  assert.equal(set.tcpMessage.document, 'OK');
  // Only the unpaired pub/sub push is dir 'out'.
  const outs = messages.filter((e) => e.tcpMessage.direction === 'out');
  assert.deepEqual(outs.map((e) => e.tcpMessage.command), ['MESSAGE']);
  assert.deepEqual(outs[0].tcpMessage.document, ['message', 'news', 'hello']);
  // Redaction with capture.redact paths (RESP3 HGETALL map).
  const maps = messages.filter((e) => e.tcpMessage.command === 'HGETALL' && !Array.isArray(e.tcpMessage.document));
  assert.deepEqual(maps.map((e) => e.tcpMessage.document), [{ f1: '****', f2: 'v2' }]);
  const err = messages.find((e) => e.tcpMessage.command === 'NOSUCHCOMMAND');
  assert.equal(err.tcpMessage.error.code, 'ERR');

  assert.deepEqual(closed.tcp.decoder, { name: 'redis', status: 'ok', messages: 34 });
  // Raw payload capture keeps working independently of the decoder.
  const inBytes = Buffer.concat(script.filter((c) => c.dir === 'in').map((c) => c.buf));
  const outBytes = Buffer.concat(script.filter((c) => c.dir === 'out').map((c) => c.buf));
  assert.equal(closed.tcp.bytesIn, inBytes.length);
  assert.equal(closed.tcp.bytesOut, outBytes.length);
  assert.deepEqual(closed.tcp.payload, { truncated: false, in: { pending: true, size: inBytes.length }, out: { pending: true, size: outBytes.length } });
  assert.deepEqual(ctx.uploads.find((u) => u.part === 'tcp-in').bytes, inBytes);
  // Messages are enqueued before the close event; metrics only see the connection.
  const closedIdx = ctx.events.indexOf(closed);
  for (const m of messages) assert.ok(ctx.events.indexOf(m) < closedIdx);
  assert.equal(ctx.metrics.some((e) => e.kind === 'tcp-message'), false);
  // The open event carries no decoder outcome.
  assert.equal(ctx.events.find((e) => e.kind === 'tcp' && e.phase === 'open').tcp.decoder, undefined);
});

test('mongodb: requests paired with replies by requestID per connection, documents redacted per part', async () => {
  const redact = ['$..name', '$.filter.name'];
  const ctx = await setup({ decoder: 'mongodb' }, redact);
  const conns = connectionsOf(fixture('mongodb'));
  assert.equal(conns.length, 2);
  const results = [];
  for (const script of conns) results.push(await playConnection(ctx, script));

  const counts = [];
  for (const [i, { closed, messages }] of results.entries()) {
    const expected = decodeDirect('mongodb', conns[i]);
    counts.push(expected.messages.length);
    assertMessageEvents(messages, closed, expected.messages, { redact, decoder: 'mongodb' });
    assert.deepEqual(closed.tcp.decoder, { name: 'mongodb', status: 'ok', messages: expected.messages.length });
    assert.equal(closed.tcp.payload, undefined, 'payload capture stays off');
  }
  assert.deepEqual(counts, [1, 12]);
  assert.notEqual(results[0].closed.traceId, results[1].closed.traceId);
  assert.ok(results[1].messages.every((e) => e.traceId === results[1].closed.traceId));

  const msgs = results[1].messages.map((e) => e.tcpMessage);
  assert.deepEqual(msgs.map((m) => m.command), [
    'ismaster', 'ping', 'insert', 'find', 'update', 'insert', 'delete', 'aggregate', 'insert', 'aggregate', 'find', 'endSessions',
  ]);
  assert.ok(msgs.every((m) => m.direction === 'in'));
  const find = msgs.find((m) => m.command === 'find');
  assert.equal(find.summary, 'find products (1 doc)');
  assert.deepEqual(find.document.request.filter, { name: '****' }, 'request-relative path');
  assert.equal(find.document.request.find, 'products');
  assert.equal(find.document.reply.cursor.firstBatch[0].name, '****', 'reply part redacted');
  assert.equal(find.document.reply.ok, 1);
  const insert = msgs.find((m) => m.command === 'insert');
  assert.ok(insert.document.request.documents.every((d) => d.name === '****'));
  const dup = msgs.find((m) => m.error);
  assert.equal(dup.command, 'insert');
  assert.match(dup.error.message, /E11000/);
  // The handshake reply's client metadata is masked by the deep path too.
  assert.equal(msgs[0].document.request.client.application.name, '****');
});

test('postgres: query / parse / execute messages with rows and errors', async () => {
  const ctx = await setup({ decoder: 'postgres', maxBytesPerDirection: 1024 });
  const [script] = connectionsOf(fixture('postgres'));
  const { closed, messages } = await playConnection(ctx, script);
  const expected = decodeDirect('postgres', script);
  assert.equal(expected.messages.length, 19);
  assertMessageEvents(messages, closed, expected.messages, { decoder: 'postgres' });
  assert.deepEqual(new Set(messages.map((e) => e.tcpMessage.command)), new Set(['query', 'parse', 'execute']));
  const select = messages.find((e) => e.tcpMessage.document === 'SELECT id, name FROM users ORDER BY id');
  assert.equal(select.tcpMessage.summary, 'SELECT 3');
  assert.equal(select.tcpMessage.rows, 3);
  const missing = messages.find((e) => e.tcpMessage.document === 'SELECT * FROM nope');
  assert.equal(missing.tcpMessage.error.code, '42P01');
  assert.deepEqual(closed.tcp.decoder, { name: 'postgres', status: 'ok', messages: 19 });
});

test('cap: at most 1000 tcp-message events per connection, then tcp.decoder.status capped', async () => {
  const ctx = await setup({ decoder: 'redis' });
  const [redis] = connectionsOf(fixture('redis'));
  // The recorded SET user:1 request and its +OK reply, pipelined 1005 times.
  const setIdx = redis.findIndex((c) => c.dir === 'in' && c.buf.toString('latin1').includes('SET\r\n$6\r\nuser:1'));
  const [req, reply] = [redis[setIdx], redis[setIdx + 1]];
  assert.equal(reply.buf.toString(), '+OK\r\n');
  const n = 1005;
  const script = [{ dir: 'in', buf: Buffer.concat(Array(n).fill(req.buf)) }, { dir: 'out', buf: Buffer.concat(Array(n).fill(reply.buf)) }];
  const { closed, messages } = await playConnection(ctx, script);
  assert.equal(messages.length, 1000);
  assert.deepEqual(messages.map((e) => e.tcpMessage.seq), Array.from({ length: 1000 }, (_, i) => i + 1));
  assert.ok(messages.every((e) => e.tcpMessage.summary === 'SET user:1 (OK)'));
  assert.deepEqual(closed.tcp.decoder, { name: 'redis', status: 'capped', messages: 1000 });
  assert.equal(closed.tcp.bytesIn, req.buf.length * n);
  assert.equal(closed.tcp.bytesOut, reply.buf.length * n);
});

test('fallback: garbage (TLS bytes) yields no messages, raw payload capture continues', async () => {
  const ctx = await setup({ decoder: 'redis', payload: true });
  const hello = Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0x00, 0x2f, 0x01]), Buffer.alloc(40, 0xab)]);
  const [redis] = connectionsOf(fixture('redis'));
  // TLS-looking bytes first, then a real PING exchange the decoder must ignore from now on.
  const script = [{ dir: 'in', buf: hello }, { dir: 'out', buf: Buffer.from('-ERR\r\n') }, redis[0], redis[1]];
  const { closed, messages } = await playConnection(ctx, script);
  assert.equal(messages.length, 0);
  assert.equal(closed.tcp.decoder.name, 'redis');
  assert.equal(closed.tcp.decoder.status, 'fallback');
  assert.equal(closed.tcp.decoder.messages, 0);
  assert.equal(typeof closed.tcp.decoder.error, 'string');
  const inBytes = Buffer.concat([hello, redis[0].buf]);
  assert.equal(closed.tcp.payload.in.size, inBytes.length);
  assert.deepEqual(ctx.uploads.find((u) => u.part === 'tcp-in' && u.eventId === closed._id).bytes, inBytes);
});

test('fallback mid-stream: messages before the bad frame are kept, nothing after', async () => {
  const ctx = await setup({ decoder: 'mongodb', payload: true });
  const conns = connectionsOf(fixture('mongodb'));
  const real = conns[1];
  // Garbage after the 4th reply (ismaster, ping, insert, find), then the rest of the recorded session.
  let outs = 0;
  const cut = real.findIndex((c) => c.dir === 'out' && ++outs === 4) + 1;
  const garbage = { dir: 'in', buf: Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n') };
  const script = [...real.slice(0, cut), garbage, ...real.slice(cut)];
  const before = decodeDirect('mongodb', real.slice(0, cut), { end: false });
  assert.equal(before.messages.length, 4);
  const { closed, messages } = await playConnection(ctx, script);
  assertMessageEvents(messages, closed, before.messages, { decoder: 'mongodb' });
  assert.equal(closed.tcp.decoder.status, 'fallback');
  assert.equal(closed.tcp.decoder.messages, 4);
  assert.match(closed.tcp.decoder.error, /length/);
  const inBytes = script.filter((c) => c.dir === 'in').reduce((s, c) => s + c.buf.length, 0);
  assert.equal(closed.tcp.payload.in.size, inBytes);
  assert.equal(closed.tcp.bytesIn, inBytes);
});

test('no decoder: plain tcp listener emits no tcp-message events and no tcp.decoder (M3 shape)', async () => {
  const ctx = await setup(undefined);
  assert.deepEqual(ctx.plan.ingress[0].capture, { payload: false, maxBytesPerDirection: 65536, decoder: null });
  const [script] = connectionsOf(fixture('redis'));
  const { closed, messages } = await playConnection(ctx, script.slice(0, 4));
  assert.equal(messages.length, 0);
  assert.equal(ctx.events.some((e) => e.kind === 'tcp-message'), false);
  assert.equal('decoder' in closed.tcp, false);
  assert.equal(closed.tcp.closeReason, 'end');
});
