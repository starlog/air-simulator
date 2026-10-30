// MongoDB wire protocol decoder (docs/m4-contracts.md §X1, §V).
//
// Pure and incremental: `push(dir, buf)` takes raw relay chunks ('in' = client → server, 'out' = server → client),
// reassembles frames split across chunks and returns the completed request/response pairs as Messages:
//   { dir, command, summary, document?, error? }
// Decoded opcodes: OP_MSG (2013, kind 0 body + kind 1 document sequences), plus the legacy OP_QUERY (2004) /
// OP_REPLY (1) pair the drivers still use for the initial `hello` handshake. OP_COMPRESSED (2012), unknown opcodes,
// bad frame lengths or bad BSON switch the decoder to status 'fallback' for good. The decoder never throws.
import { BSON, EJSON } from 'bson';

export const name = 'mongodb';

const OP_REPLY = 1;
const OP_QUERY = 2004;
const OP_COMPRESSED = 2012;
const OP_MSG = 2013;

const HEADER_BYTES = 16;
const MAX_FRAME_BYTES = 48 * 1000 * 1000; // MongoDB maxMessageSizeBytes
const MAX_PENDING = 1000;
const SUMMARY_MAX = 200;

const DEFAULT_MAX_DOCUMENT_BYTES = 16 * 1024;
const DEFAULT_MAX_MESSAGES = 1000;

// OP_MSG flag bits
const FLAG_CHECKSUM = 1;
const FLAG_MORE_TO_COME = 2;

// Commands that belong to connection setup / health: kept as messages, but summarized in one short line.
const HANDSHAKE = new Set(['hello', 'ismaster', 'ping', 'buildinfo', 'getnonce', 'getparameter', 'hostinfo', 'whatsmyuri', 'getcmdlineopts', 'getlog', 'endsessions']);
// Authentication commands carry credential material: never record their documents.
const AUTH = new Set(['saslstart', 'saslcontinue', 'authenticate', 'logout', 'speculativeauthenticate']);

class DecodeError extends Error {}

/**
 * Chunk queue per direction: avoids re-concatenating the whole buffer for every small chunk (1-byte pushes stay
 * linear).
 */
function createQueue() {
  const chunks = [];
  let length = 0;
  return {
    get length() { return length; },
    add(buf) {
      if (buf.length) { chunks.push(buf); length += buf.length; }
    },
    /** First `n` bytes without consuming them, or null when fewer are buffered. */
    peek(n) {
      if (length < n) return null;
      if (chunks[0].length >= n) return chunks[0].subarray(0, n);
      const head = Buffer.alloc(n);
      let off = 0;
      for (const c of chunks) {
        const k = Math.min(c.length, n - off);
        c.copy(head, off, 0, k);
        off += k;
        if (off === n) break;
      }
      return head;
    },
    take(n) {
      const out = Buffer.allocUnsafe(n);
      let off = 0;
      while (off < n) {
        const c = chunks[0];
        const need = n - off;
        if (c.length <= need) {
          c.copy(out, off);
          off += c.length;
          chunks.shift();
        } else {
          c.copy(out, off, 0, need);
          chunks[0] = c.subarray(need);
          off += need;
        }
      }
      length -= n;
      return out;
    },
    clear() { chunks.length = 0; length = 0; },
  };
}

function readCString(buf, off, end) {
  const zero = buf.indexOf(0, off);
  if (zero < 0 || zero >= end) throw new DecodeError('unterminated cstring');
  return { value: buf.toString('utf8', off, zero), next: zero + 1 };
}

function readDocument(buf, off, end) {
  if (off + 5 > end) throw new DecodeError('truncated BSON document');
  const size = buf.readInt32LE(off);
  if (size < 5 || off + size > end) throw new DecodeError('bad BSON document size');
  let doc;
  try {
    doc = BSON.deserialize(buf.subarray(off, off + size), { promoteLongs: false, validation: { utf8: false } });
  } catch (err) {
    throw new DecodeError(`bad BSON: ${err?.message || err}`);
  }
  return { doc, next: off + size };
}

/** Parses one complete frame (header included). Returns { opCode, requestID, responseTo, flags, body, ns? }. */
function parseFrame(frame) {
  const requestID = frame.readInt32LE(4);
  const responseTo = frame.readInt32LE(8);
  const opCode = frame.readInt32LE(12);
  const end = frame.length;
  if (opCode === OP_COMPRESSED) throw new DecodeError('OP_COMPRESSED is not decoded (disable driver compression)');
  if (opCode === OP_MSG) {
    if (end < HEADER_BYTES + 5) throw new DecodeError('OP_MSG too short');
    const flags = frame.readUInt32LE(16);
    // Required bits 0-15 other than checksumPresent/moreToCome must be zero (spec: unknown required bits → error).
    if (flags & 0xfffc & 0xffff) throw new DecodeError(`OP_MSG unknown required flag bits 0x${flags.toString(16)}`);
    const sectionsEnd = flags & FLAG_CHECKSUM ? end - 4 : end;
    let off = 20;
    let body = null;
    const sequences = [];
    while (off < sectionsEnd) {
      const kind = frame[off];
      off += 1;
      if (kind === 0) {
        if (body) throw new DecodeError('OP_MSG with two body sections');
        const r = readDocument(frame, off, sectionsEnd);
        body = r.doc;
        off = r.next;
      } else if (kind === 1) {
        if (off + 4 > sectionsEnd) throw new DecodeError('truncated document sequence');
        const size = frame.readInt32LE(off);
        const seqEnd = off + size;
        if (size < 5 || seqEnd > sectionsEnd) throw new DecodeError('bad document sequence size');
        const id = readCString(frame, off + 4, seqEnd);
        let p = id.next;
        const docs = [];
        while (p < seqEnd) {
          const r = readDocument(frame, p, seqEnd);
          docs.push(r.doc);
          p = r.next;
        }
        sequences.push({ identifier: id.value, docs });
        off = seqEnd;
      } else {
        throw new DecodeError(`OP_MSG unknown section kind ${kind}`);
      }
    }
    if (!body) throw new DecodeError('OP_MSG without body section');
    // Document sequences are equivalent to an array field of the body (OP_MSG spec).
    for (const s of sequences) {
      const existing = Array.isArray(body[s.identifier]) ? body[s.identifier] : [];
      body[s.identifier] = existing.concat(s.docs);
    }
    return { opCode, requestID, responseTo, flags, body };
  }
  if (opCode === OP_QUERY) {
    let off = 20; // header + flags
    if (end < off) throw new DecodeError('OP_QUERY too short');
    const ns = readCString(frame, off, end);
    off = ns.next + 8; // numberToSkip, numberToReturn
    let { doc } = readDocument(frame, off, end);
    // Legacy commands may be wrapped: { $query: { ... }, $readPreference }
    if (doc && typeof doc.$query === 'object' && doc.$query) doc = { ...doc.$query, ...omit(doc, ['$query']) };
    return { opCode, requestID, responseTo, flags: 0, body: doc, ns: ns.value };
  }
  if (opCode === OP_REPLY) {
    let off = 36; // header + responseFlags + cursorID + startingFrom + numberReturned
    if (end < off) throw new DecodeError('OP_REPLY too short');
    const count = frame.readInt32LE(32);
    const docs = [];
    while (off < end && docs.length < Math.max(count, 0)) {
      const r = readDocument(frame, off, end);
      docs.push(r.doc);
      off = r.next;
    }
    // A command reply carries exactly one document; anything else is a legacy cursor reply.
    const body = docs.length === 1 ? docs[0] : { ok: 1, documents: docs };
    return { opCode, requestID, responseTo, flags: 0, body };
  }
  throw new DecodeError(`unsupported opcode ${opCode}`);
}

function omit(obj, keys) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (!keys.includes(k)) out[k] = v;
  return out;
}

/** Deserialized BSON → relaxed EJSON; int64 values outside the safe integer range stay exact as { $numberLong }. */
function toRelaxed(doc) {
  const fixLongs = (v, depth) => {
    if (depth > 100 || v === null || typeof v !== 'object') return v;
    if (v._bsontype === 'Long') return Number.isSafeInteger(v.toNumber()) ? v : { $numberLong: v.toString() };
    if (v._bsontype) return v;
    if (Array.isArray(v)) return v.map((x) => fixLongs(x, depth + 1));
    if (Object.getPrototypeOf(v) !== Object.prototype && Object.getPrototypeOf(v) !== null) return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = fixLongs(x, depth + 1);
    return out;
  };
  return EJSON.serialize(fixLongs(doc, 0), { relaxed: true });
}

/** Caps the JSON form of `value` at `maxBytes`: the value itself when it fits, else a truncated JSON preview. */
function capDocument(value, maxBytes) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (json === undefined) return undefined;
  if (Buffer.byteLength(json) <= maxBytes) return value;
  const bytes = Buffer.byteLength(json);
  const full = Buffer.from(json);
  // Escaping makes the preview grow when embedded as a string: shrink until the wrapper itself fits.
  let room = Math.max(0, maxBytes - 64);
  let preview = '';
  for (let i = 0; i < 20; i += 1) {
    preview = full.subarray(0, room).toString('utf8');
    if (preview.endsWith('\uFFFD')) preview = preview.slice(0, -1);
    const over = Buffer.byteLength(JSON.stringify({ $truncated: true, bytes, preview })) - maxBytes;
    if (over <= 0) break;
    room = Math.max(0, room - over - 16);
  }
  return { $truncated: true, bytes, preview };
}

const lc = (s) => String(s).toLowerCase();

function commandNameOf(body) {
  const keys = Object.keys(body || {});
  return keys.length ? keys[0] : 'unknown';
}

function collectionOf(command, body) {
  const v = body?.[command];
  if (typeof v === 'string' && v) return v;
  if (lc(command) === 'getmore' && typeof body.collection === 'string') return body.collection;
  return null;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function num(v) {
  if (v === null || v === undefined) return undefined;
  if (typeof v === 'number') return v;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v?.toNumber === 'function') return v.toNumber();
  return undefined;
}

function replyError(reply) {
  if (!reply) return undefined;
  if (num(reply.ok) === 0 || reply.ok === false) {
    return { code: String(reply.codeName || reply.code || 'command-failed'), message: String(reply.errmsg || reply.$err || 'command failed') };
  }
  if (reply.$err) return { code: String(reply.code || 'query-failure'), message: String(reply.$err) };
  if (Array.isArray(reply.writeErrors) && reply.writeErrors.length) {
    const first = reply.writeErrors[0] || {};
    const extra = reply.writeErrors.length > 1 ? ` (+${reply.writeErrors.length - 1} more)` : '';
    return { code: String(first.codeName || first.code || 'write-error'), message: `${first.errmsg || 'write error'}${extra}` };
  }
  if (reply.writeConcernError) {
    const w = reply.writeConcernError;
    return { code: String(w.codeName || w.code || 'write-concern-error'), message: String(w.errmsg || 'write concern error') };
  }
  return undefined;
}

function clip(s) {
  return s.length > SUMMARY_MAX ? `${s.slice(0, SUMMARY_MAX - 1)}…` : s;
}

/** One-line summary of a request/reply pair (§V: `find products (1 doc)`, `insert products (2 docs) ok`). */
function summarize(command, body, reply, error, opts = {}) {
  const c = lc(command);
  const coll = collectionOf(command, body);
  const target = coll ? `${command} ${coll}` : command;
  const tail = () => {
    if (opts.noReply) return opts.unacknowledged ? ' (unacknowledged)' : ' (no reply)';
    if (error) return ` error: ${error.code}${error.message ? ` ${error.message}` : ''}`;
    return ' ok';
  };
  if (AUTH.has(c)) return clip(`${command} (auth)${opts.noReply ? tail() : error ? tail() : ' ok'}`);
  if (HANDSHAKE.has(c)) {
    if ((c === 'hello' || c === 'ismaster') && reply && !error) {
      const role = reply.isWritablePrimary || reply.ismaster ? 'primary' : reply.secondary ? 'secondary' : reply.isreplicaset ? 'replica set' : 'not primary';
      const wire = num(reply.maxWireVersion);
      return clip(`${command} (handshake, ${role}${wire !== undefined ? `, wire ${wire}` : ''})${opts.more ? ' [streaming]' : ''}`);
    }
    return clip(`${command}${tail()}`);
  }
  const cursorBatch = (r) => r?.cursor?.firstBatch ?? r?.cursor?.nextBatch;
  if (!error && !opts.noReply) {
    if (c === 'find' || c === 'aggregate' || c === 'getmore' || c === 'listcollections' || c === 'listindexes') {
      const batch = cursorBatch(reply);
      if (Array.isArray(batch)) return clip(`${target} (${plural(batch.length, 'doc')})`);
    }
    if (c === 'insert') {
      const n = Array.isArray(body.documents) ? body.documents.length : num(reply?.n) ?? 0;
      return clip(`${target} (${plural(n, 'doc')}) ok`);
    }
    if (c === 'update') {
      const matched = num(reply?.n) ?? 0;
      const modified = num(reply?.nModified) ?? 0;
      const upserted = Array.isArray(reply?.upserted) ? reply.upserted.length : 0;
      return clip(`${target} (${matched} matched, ${modified} modified${upserted ? `, ${upserted} upserted` : ''}) ok`);
    }
    if (c === 'delete') return clip(`${target} (${num(reply?.n) ?? 0} deleted) ok`);
    if (c === 'count') return clip(`${target} (n=${num(reply?.n) ?? 0})`);
    if (c === 'distinct' && Array.isArray(reply?.values)) return clip(`${target} (${plural(reply.values.length, 'value')})`);
    if (c === 'findandmodify') return clip(`${target} (${reply?.value ? '1 doc' : 'no doc'}) ok`);
  }
  if (c === 'insert' && Array.isArray(body.documents)) return clip(`${target} (${plural(body.documents.length, 'doc')})${tail()}`);
  return clip(`${target}${tail()}`);
}

/**
 * @param {{ maxDocumentBytes?: number, maxMessages?: number }} [opts]
 * @returns {{ push(dir: 'in'|'out', buf: Buffer): object[], end(): object[], readonly status: string, readonly error: string|undefined }}
 */
export function createMongoDecoder(opts = {}) {
  const maxDocumentBytes = Number.isFinite(opts?.maxDocumentBytes) && opts.maxDocumentBytes > 0 ? opts.maxDocumentBytes : DEFAULT_MAX_DOCUMENT_BYTES;
  const maxMessages = Number.isFinite(opts?.maxMessages) && opts.maxMessages > 0 ? opts.maxMessages : DEFAULT_MAX_MESSAGES;

  const queues = { in: createQueue(), out: createQueue() };
  // requestID → request info. Exhaust replies (moreToCome) re-register under their own requestID.
  const pending = new Map();
  let status = 'ok';
  let error;
  let emitted = 0;
  let frames = 0;

  const fail = (reason) => {
    if (status !== 'ok') return;
    status = 'fallback';
    error = String(reason || 'undecodable stream');
    queues.in.clear();
    queues.out.clear();
    pending.clear();
  };

  const emit = (out, msg) => {
    if (status !== 'ok') return;
    if (emitted >= maxMessages) {
      status = 'capped';
      queues.in.clear();
      queues.out.clear();
      pending.clear();
      return;
    }
    emitted += 1;
    out.push(msg);
  };

  const buildMessage = (req, reply, extra = {}) => {
    const { command, body } = req;
    const c = lc(command);
    const err = reply ? replyError(reply) : undefined;
    const msg = { dir: req.dir, command: c === 'findandmodify' ? 'findAndModify' : command, summary: summarize(command, body, reply, err, extra) };
    if (!AUTH.has(c)) {
      const document = { request: req.relaxed };
      if (reply) document.reply = toRelaxed(reply);
      const capped = capDocument(document, maxDocumentBytes);
      if (capped !== undefined) msg.document = capped;
    }
    if (err) msg.error = err;
    return msg;
  };

  const onRequest = (frame, dir, out) => {
    const body = frame.body;
    const command = commandNameOf(body);
    const req = { dir, command, body, relaxed: toRelaxed(body) };
    if (frame.opCode === OP_MSG && frame.flags & FLAG_MORE_TO_COME) {
      // Fire-and-forget (w:0 writes, exhaust continuations): no reply will come.
      emit(out, buildMessage(req, null, { noReply: true, unacknowledged: true }));
      return;
    }
    if (pending.size >= MAX_PENDING) {
      // Oldest request never got an answer; report it instead of growing without bound.
      const [oldId, old] = pending.entries().next().value;
      pending.delete(oldId);
      emit(out, buildMessage(old, null, { noReply: true }));
    }
    pending.set(frame.requestID, req);
  };

  const onReply = (frame, out) => {
    const req = pending.get(frame.responseTo);
    if (!req) {
      // A reply we cannot pair (connection captured mid-stream): report it alone.
      emit(out, buildMessage({ dir: 'in', command: 'unknown', body: {}, relaxed: {} }, frame.body));
      return;
    }
    pending.delete(frame.responseTo);
    const more = frame.opCode === OP_MSG && Boolean(frame.flags & FLAG_MORE_TO_COME);
    if (more) pending.set(frame.requestID, { ...req, continuation: true }); // exhaust cursor / streaming hello: next reply answers this one
    emit(out, buildMessage(req, frame.body, { more }));
  };

  const drain = (dir, out) => {
    const q = queues[dir];
    while (status === 'ok') {
      // Validate the header as soon as it is complete, so foreign streams (TLS, HTTP, ...) fall back early.
      const head = q.peek(HEADER_BYTES);
      if (head === null) {
        const lenBytes = q.peek(4);
        if (lenBytes && (lenBytes.readInt32LE(0) < HEADER_BYTES || lenBytes.readInt32LE(0) > MAX_FRAME_BYTES)) {
          throw new DecodeError(`bad message length ${lenBytes.readInt32LE(0)}`);
        }
        return;
      }
      const len = head.readInt32LE(0);
      const opCode = head.readInt32LE(12);
      if (len < HEADER_BYTES || len > MAX_FRAME_BYTES) throw new DecodeError(`bad message length ${len}`);
      if (opCode === OP_COMPRESSED) throw new DecodeError('OP_COMPRESSED is not decoded (disable driver compression)');
      const allowed = dir === 'in' ? opCode === OP_MSG || opCode === OP_QUERY : opCode === OP_MSG || opCode === OP_REPLY;
      if (!allowed) throw new DecodeError(`unsupported opcode ${opCode} (${dir === 'in' ? 'request' : 'reply'})`);
      if (q.length < len) return;
      const frame = parseFrame(q.take(len));
      frames += 1;
      if (dir === 'in') onRequest(frame, dir, out);
      else onReply(frame, out);
    }
  };

  return {
    push(dir, buf) {
      const out = [];
      if (status !== 'ok') return out;
      try {
        if (dir !== 'in' && dir !== 'out') throw new DecodeError(`unknown direction ${dir}`);
        if (buf === null || buf === undefined) return out;
        const chunk = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
        queues[dir].add(chunk);
        drain(dir, out);
      } catch (err) {
        fail(err instanceof DecodeError ? err.message : `decoder error: ${err?.message || err}`);
      }
      return out;
    },
    end() {
      const out = [];
      if (status !== 'ok') return out;
      try {
        for (const req of pending.values()) if (!req.continuation) emit(out, buildMessage(req, null, { noReply: true }));
        pending.clear();
        const leftover = queues.in.length + queues.out.length;
        queues.in.clear();
        queues.out.clear();
        if (leftover && status === 'ok') {
          if (frames === 0) {
            fail(`connection closed before a complete frame (${leftover} undecoded byte(s))`);
          } else {
            // A partial frame after decoded ones is a truncated stream, not an undecodable one: keep status, note it.
            error = `connection closed with ${leftover} undecoded byte(s)`;
          }
        }
      } catch (err) {
        fail(`decoder error: ${err?.message || err}`);
      }
      return out;
    },
    get status() { return status; },
    get error() { return error; },
  };
}

export default createMongoDecoder;
