// MongoDB wire decoder (docs/m4-contracts.md §X1, §V) on bytes recorded from a real mongo:7 session
// (fixtures/tcp/mongodb.json, written by record-mongodb.mjs) plus synthetic frames for the edge cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BSON } from 'bson';
import { createMongoDecoder } from '../src/decoders/mongodb.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/tcp/mongodb.json', import.meta.url), 'utf8'));
const chunksOf = (conn) => conn.chunks.map((c) => ({ dir: c.dir, buf: Buffer.from(c.data, 'base64') }));
// The application connection is the one that carries more than the monitor's handshake.
const appConn = fixture.connections.reduce((a, b) => (b.chunks.length > a.chunks.length ? b : a));

function run(chunks, decoder = createMongoDecoder()) {
  const messages = [];
  for (const { dir, buf } of chunks) messages.push(...decoder.push(dir, buf));
  messages.push(...decoder.end());
  return { messages, decoder };
}

function oneByte(chunks) {
  const out = [];
  for (const { dir, buf } of chunks) for (let i = 0; i < buf.length; i += 1) out.push({ dir, buf: buf.subarray(i, i + 1) });
  return out;
}

// --- synthetic frame builders ---
function header(len, requestID, responseTo, opCode) {
  const h = Buffer.alloc(16);
  h.writeInt32LE(len, 0);
  h.writeInt32LE(requestID, 4);
  h.writeInt32LE(responseTo, 8);
  h.writeInt32LE(opCode, 12);
  return h;
}
function opMsg(requestID, responseTo, body, { flags = 0, sequences = [] } = {}) {
  const parts = [Buffer.from([0]), Buffer.from(BSON.serialize(body))];
  for (const s of sequences) {
    const id = Buffer.from(`${s.identifier}\0`);
    const docs = s.docs.map((d) => Buffer.from(BSON.serialize(d)));
    const size = Buffer.alloc(4);
    size.writeInt32LE(4 + id.length + docs.reduce((n, d) => n + d.length, 0));
    parts.push(Buffer.from([1]), size, id, ...docs);
  }
  const f = Buffer.alloc(4);
  f.writeUInt32LE(flags);
  const payload = Buffer.concat([f, ...parts]);
  return Buffer.concat([header(16 + payload.length, requestID, responseTo, 2013), payload]);
}

test('recorded mongo:7 session: every command paired with its reply and summarized', () => {
  const { messages, decoder } = run(chunksOf(appConn));
  assert.equal(decoder.status, 'ok');
  assert.equal(decoder.error, undefined);
  assert.deepEqual(messages.map((m) => m.command), [
    'ismaster', 'ping', 'insert', 'find', 'update', 'insert', 'delete', 'aggregate', 'insert', 'aggregate', 'find', 'endSessions',
  ]);
  assert.ok(messages.every((m) => m.dir === 'in'));
  assert.ok(messages.every((m) => typeof m.summary === 'string' && m.summary.length <= 200));
  const s = messages.map((m) => m.summary);
  assert.match(s[0], /^ismaster \(handshake, primary, wire \d+\)$/);
  assert.equal(s[1], 'ping ok');
  assert.equal(s[2], 'insert products (2 docs) ok');
  assert.equal(s[3], 'find products (1 doc)');
  assert.equal(s[4], 'update products (1 matched, 1 modified) ok');
  assert.equal(s[5], 'insert products (1 doc) ok');
  assert.equal(s[6], 'delete products (1 deleted) ok');
  assert.equal(s[7], 'aggregate products (1 doc)');
  assert.match(s[8], /^insert products \(1 doc\) error: 11000 E11000 duplicate key/);
  assert.match(s[9], /^aggregate products error: Location40324 /);
  assert.equal(s[10], 'find products (2 docs)');
  assert.equal(s[11], 'endSessions (unacknowledged)');
});

test('recorded session: documents are relaxed EJSON, kind 1 sequences merged, errors reported', () => {
  const { messages } = run(chunksOf(appConn));
  const insertMany = messages[2];
  // The driver sent insertMany's documents as an OP_MSG kind 1 sequence; they appear as the body's array field.
  const docs = insertMany.document.request.documents;
  assert.equal(docs.length, 2);
  assert.deepEqual(docs[0].createdAt, { $date: '2026-01-02T03:04:05Z' });
  assert.equal(docs[0].price, 49.5);
  assert.equal(insertMany.document.request.$db, 'airsim_rec');
  assert.equal(insertMany.document.reply.n, 2);
  assert.equal(insertMany.error, undefined);

  const find = messages[3];
  assert.deepEqual(find.document.request.filter, { name: 'Keyboard' });
  assert.equal(find.document.reply.cursor.firstBatch[0].name, 'Keyboard');
  assert.equal(typeof find.document.reply.cursor.id, 'number');

  const dup = messages[8];
  assert.equal(dup.error.code, '11000');
  assert.match(dup.error.message, /E11000 duplicate key/);
  const bad = messages[9];
  assert.deepEqual(bad.error, { code: 'Location40324', message: "Unrecognized pipeline stage name: '$noSuchStage'" });
  assert.equal(bad.document.reply.ok, 0);

  for (const m of messages) assert.ok(Buffer.byteLength(JSON.stringify(m.document)) <= 16 * 1024);
});

test('recorded session re-chunked into 1-byte pieces decodes identically', () => {
  const whole = run(chunksOf(appConn));
  const bytes = run(oneByte(chunksOf(appConn)));
  assert.equal(bytes.decoder.status, 'ok');
  assert.deepEqual(bytes.messages, whole.messages);
});

test('every recorded connection (monitor included) decodes without fallback', () => {
  for (const conn of fixture.connections) {
    const { messages, decoder } = run(chunksOf(conn));
    assert.equal(decoder.status, 'ok', `connection ${conn.id}: ${decoder.error}`);
    assert.ok(messages.length >= 1);
    assert.match(messages[0].summary, /handshake/);
  }
});

test('requests and replies pushed in separate bursts still pair by requestID/responseTo', () => {
  const chunks = chunksOf(appConn);
  const ins = Buffer.concat(chunks.filter((c) => c.dir === 'in').map((c) => c.buf));
  const outs = Buffer.concat(chunks.filter((c) => c.dir === 'out').map((c) => c.buf));
  const { messages, decoder } = run([{ dir: 'in', buf: ins }, { dir: 'out', buf: outs }]);
  assert.equal(decoder.status, 'ok');
  const sorted = (ms) => ms.map((m) => m.summary).sort();
  assert.deepEqual(sorted(messages), sorted(run(chunks).messages));
});

test('garbage input switches to fallback and never throws', () => {
  const cases = [
    Buffer.from('GET / HTTP/1.1\r\nHost: x\r\n\r\n'),
    // TLS ClientHello start (record header, handshake header, client version, random...)
    Buffer.concat([Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01, 0x00, 0x01, 0xfc, 0x03, 0x03]), Buffer.alloc(32, 0xab)]),
    Buffer.from([8, 0, 0, 0, 1, 2, 3, 4]), // length below the 16-byte header
    Buffer.from([0xff, 0xff, 0xff, 0x7f]), // absurd length
  ];
  for (const buf of cases) {
    const d = createMongoDecoder();
    assert.deepEqual(d.push('in', buf), []);
    assert.equal(d.status, 'fallback', buf.toString('hex'));
    assert.equal(typeof d.error, 'string');
    // Once in fallback, recorded valid bytes produce nothing more.
    for (const c of chunksOf(appConn)) assert.deepEqual(d.push(c.dir, c.buf), []);
    assert.deepEqual(d.end(), []);
    assert.equal(d.status, 'fallback');
  }

  // Valid header, broken BSON body.
  const frame = opMsg(1, 0, { find: 'x', $db: 'd' });
  frame[frame.length - 1] = 7; // BSON terminator must be 0
  const d = createMongoDecoder();
  assert.deepEqual(d.push('in', frame), []);
  assert.equal(d.status, 'fallback');
  assert.match(d.error, /BSON/);

  // A reply opcode on the request side is not a MongoDB client stream.
  const r = createMongoDecoder();
  assert.deepEqual(r.push('in', opMsg(1, 0, { ok: 1 }).fill(0, 12, 16).fill(1, 12, 13)), []);
  assert.equal(r.status, 'fallback');
  assert.match(r.error, /opcode 1/);

  // A connection that closes before its first complete frame was never decodable.
  const t = createMongoDecoder();
  assert.deepEqual(t.push('in', Buffer.from([0x16, 0x03, 0x01])), []);
  assert.equal(t.status, 'ok');
  assert.deepEqual(t.end(), []);
  assert.equal(t.status, 'fallback');

  // Unknown direction / odd inputs do not throw.
  const e = createMongoDecoder();
  assert.doesNotThrow(() => e.push('in', undefined));
  assert.equal(e.status, 'ok');
  assert.doesNotThrow(() => e.push('sideways', Buffer.from([1])));
  assert.equal(e.status, 'fallback');
});

test('garbage after a valid prefix: earlier messages kept, then fallback', () => {
  const chunks = chunksOf(appConn).slice(0, 6); // handshake, ping, insertMany (requests + replies)
  const d = createMongoDecoder();
  const got = [];
  for (const c of chunks) got.push(...d.push(c.dir, c.buf));
  assert.equal(got.length, 3);
  assert.deepEqual(d.push('out', Buffer.from('\x16\x03\x03garbage-garbage-garbage', 'latin1')), []);
  assert.equal(d.status, 'fallback');
});

test('OP_COMPRESSED → fallback', () => {
  const payload = Buffer.alloc(9); // originalOpcode, uncompressedSize, compressorId
  payload.writeInt32LE(2013, 0);
  payload.writeInt32LE(100, 4);
  payload[8] = 1; // snappy
  const frame = Buffer.concat([header(16 + payload.length + 3, 5, 0, 2012), payload, Buffer.from([1, 2, 3])]);
  const d = createMongoDecoder();
  assert.deepEqual(d.push('in', frame), []);
  assert.equal(d.status, 'fallback');
  assert.match(d.error, /OP_COMPRESSED/);
});

test('kind 1 sequences, exhaust (moreToCome) replies and unanswered requests', () => {
  const d = createMongoDecoder();
  const insert = opMsg(10, 0, { insert: 'orders', ordered: true, $db: 'shop' }, {
    sequences: [{ identifier: 'documents', docs: [{ _id: 1 }, { _id: 2 }, { _id: 3 }] }],
  });
  assert.deepEqual(d.push('in', insert), []);
  const [m] = d.push('out', opMsg(11, 10, { n: 3, ok: 1 }));
  assert.equal(m.summary, 'insert orders (3 docs) ok');
  assert.deepEqual(m.document.request.documents, [{ _id: 1 }, { _id: 2 }, { _id: 3 }]);

  // Streaming hello: each moreToCome reply's requestID is answered by the next reply.
  d.push('in', opMsg(20, 0, { hello: 1, topologyVersion: {}, maxAwaitTimeMS: 10000, $db: 'admin' }, { flags: 1 << 16 }));
  const r1 = d.push('out', opMsg(21, 20, { isWritablePrimary: true, maxWireVersion: 21, ok: 1 }, { flags: 2 }));
  const r2 = d.push('out', opMsg(22, 21, { isWritablePrimary: true, maxWireVersion: 21, ok: 1 }, { flags: 2 }));
  assert.equal(r1.length, 1);
  assert.equal(r2.length, 1);
  assert.equal(r2[0].command, 'hello');
  assert.match(r2[0].summary, /^hello \(handshake, primary, wire 21\) \[streaming\]$/);

  // A request without a reply is reported at end(); the exhaust continuation is not.
  d.push('in', opMsg(30, 0, { find: 'orders', filter: {}, $db: 'shop' }));
  d.push('in', opMsg(31, 0, { find: 'orders', $db: 'shop' }).subarray(0, 20)); // truncated at close
  const tail = d.end();
  assert.equal(tail.length, 1);
  assert.match(d.error, /undecoded byte/);
  assert.equal(tail[0].summary, 'find orders (no reply)');
  assert.equal(d.status, 'ok');
});

test('auth commands are summarized without documents; big documents are capped at 16 KiB', () => {
  const d = createMongoDecoder();
  d.push('in', opMsg(1, 0, { saslStart: 1, mechanism: 'SCRAM-SHA-256', payload: Buffer.from('n,,n=user,r=secret'), $db: 'admin' }));
  const [auth] = d.push('out', opMsg(2, 1, { conversationId: 1, done: false, payload: Buffer.from('r=x'), ok: 1 }));
  assert.equal(auth.summary, 'saslStart (auth) ok');
  assert.equal(auth.document, undefined);

  d.push('in', opMsg(3, 0, { find: 'blobs', filter: {}, $db: 'd' }));
  const big = Array.from({ length: 50 }, (_, i) => ({ _id: i, text: 'x'.repeat(1000) }));
  const [m] = d.push('out', opMsg(4, 3, { cursor: { id: 0, ns: 'd.blobs', firstBatch: big }, ok: 1 }));
  assert.equal(m.summary, 'find blobs (50 docs)');
  assert.equal(m.document.$truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(m.document)) <= 16 * 1024);
  assert.ok(m.document.bytes > 16 * 1024);
});

test('message cap: after maxMessages the decoder reports capped and emits nothing more', () => {
  const d = createMongoDecoder({ maxMessages: 2 });
  const got = [];
  for (let i = 0; i < 4; i += 1) {
    got.push(...d.push('in', opMsg(100 + i, 0, { ping: 1, $db: 'admin' })));
    got.push(...d.push('out', opMsg(200 + i, 100 + i, { ok: 1 })));
  }
  assert.equal(got.length, 2);
  assert.equal(d.status, 'capped');
  assert.deepEqual(d.end(), []);
});
