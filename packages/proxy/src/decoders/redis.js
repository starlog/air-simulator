// Redis RESP2/RESP3 stream decoder (docs/m4-contracts.md §X1/§V).
// Incremental and pure: feed raw chunks per direction ('in' = client→server, 'out' = server→client) and receive one
// Message per completed command/reply pair (FIFO). Never throws: undecodable input switches the decoder to
// status 'fallback' and it stays silent from then on.
import { isUtf8 } from 'node:buffer';

const SUMMARY_MAX = 200;
const DOCUMENT_MAX = 16 * 1024;
const INLINE_MAX = 64 * 1024;
const FRAME_MAX = 64 * 1024 * 1024;
const MAX_DEPTH = 64;
const MAX_PENDING = 100000;
const ARG_PREVIEW = 64;

const SUBSCRIBE_COMMANDS = new Set(['SUBSCRIBE', 'PSUBSCRIBE', 'SSUBSCRIBE']);
const UNSUBSCRIBE_COMMANDS = new Set(['UNSUBSCRIBE', 'PUNSUBSCRIBE', 'SUNSUBSCRIBE']);
const CONFIRM_KINDS = new Set(['subscribe', 'psubscribe', 'ssubscribe', 'unsubscribe', 'punsubscribe', 'sunsubscribe']);
const MESSAGE_KINDS = new Set(['message', 'pmessage', 'smessage']);
// Commands whose arguments are secrets: the summary never shows them.
const SECRET_ARGS = new Set(['AUTH']);

class Incomplete extends Error {
  constructor(need) {
    super('incomplete');
    this.need = need;
  }
}

class BadFrame extends Error {}

/** Append-only byte queue that concatenates lazily (1-byte chunks stay linear in practice). */
class ByteQueue {
  constructor() {
    this.chunks = [];
    this.length = 0;
  }

  push(buf) {
    if (buf.length === 0) return;
    this.chunks.push(buf);
    this.length += buf.length;
  }

  /** The whole queue as one Buffer (merged in place). */
  view() {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks, this.length)];
    return this.chunks[0];
  }

  consume(n) {
    const b = this.view();
    const rest = b.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.length = rest.length;
  }
}

function findCrlf(buf, from) {
  const i = buf.indexOf('\r\n', from, 'latin1');
  return i;
}

function readLine(buf, pos) {
  const i = findCrlf(buf, pos);
  if (i < 0) {
    if (buf.length - pos > INLINE_MAX) throw new BadFrame('line too long');
    throw new Incomplete(buf.length + 1);
  }
  return { line: buf.toString('latin1', pos, i), next: i + 2 };
}

function parseIntStrict(s) {
  if (!/^-?\d{1,19}$/.test(s)) throw new BadFrame(`bad length ${JSON.stringify(s.slice(0, 20))}`);
  return Number(s);
}

/**
 * Parse one RESP value from `buf` at `pos`.
 * @returns {{ value: object, next: number }} value = { type, ... } (see describe/toJson).
 * Throws Incomplete (more bytes needed) or BadFrame (not RESP).
 */
function parseValue(buf, pos, depth = 0) {
  if (depth > MAX_DEPTH) throw new BadFrame('nesting too deep');
  if (pos >= buf.length) throw new Incomplete(pos + 1);
  const t = String.fromCharCode(buf[pos]);
  switch (t) {
    case '+':
    case '-':
    case ':':
    case '_':
    case ',':
    case '#':
    case '(': {
      const { line, next } = readLine(buf, pos + 1);
      if (t === '+') return { value: { type: 'simple', value: line }, next };
      if (t === '-') return { value: { type: 'error', value: line }, next };
      if (t === ':') return { value: { type: 'integer', value: parseIntStrict(line) }, next };
      if (t === '_') return { value: { type: 'null' }, next };
      if (t === '#') {
        if (line !== 't' && line !== 'f') throw new BadFrame('bad boolean');
        return { value: { type: 'boolean', value: line === 't' }, next };
      }
      if (t === '(') {
        if (!/^-?\d+$/.test(line)) throw new BadFrame('bad big number');
        return { value: { type: 'bignum', value: line }, next };
      }
      return { value: { type: 'double', value: line }, next };
    }
    case '$':
    case '!':
    case '=': {
      const { line, next } = readLine(buf, pos + 1);
      const n = parseIntStrict(line);
      if (n === -1 && t === '$') return { value: { type: 'null' }, next };
      if (n < 0) throw new BadFrame('bad bulk length');
      if (n > FRAME_MAX) throw new BadFrame('bulk too large');
      const end = next + n;
      if (buf.length < end + 2) throw new Incomplete(end + 2);
      if (buf[end] !== 0x0d || buf[end + 1] !== 0x0a) throw new BadFrame('missing bulk terminator');
      const data = buf.subarray(next, end);
      if (t === '!') return { value: { type: 'error', value: data.toString('utf8') }, next: end + 2 };
      if (t === '=') {
        // Verbatim string: 3-char format + ':' + text.
        const body = data.length >= 4 && data[3] === 0x3a ? data.subarray(4) : data;
        return { value: { type: 'bulk', value: body, verbatim: true }, next: end + 2 };
      }
      return { value: { type: 'bulk', value: data }, next: end + 2 };
    }
    case '*':
    case '~':
    case '>':
    case '%':
    case '|': {
      const { line, next } = readLine(buf, pos + 1);
      const n = parseIntStrict(line);
      if (n === -1 && t === '*') return { value: { type: 'null' }, next };
      if (n < 0) throw new BadFrame('bad aggregate length');
      const count = t === '%' || t === '|' ? n * 2 : n;
      if (count > FRAME_MAX) throw new BadFrame('aggregate too large');
      const items = [];
      let p = next;
      for (let i = 0; i < count; i++) {
        const r = parseValue(buf, p, depth + 1);
        items.push(r.value);
        p = r.next;
      }
      const type = { '*': 'array', '~': 'set', '>': 'push', '%': 'map', '|': 'attribute' }[t];
      return { value: { type, items }, next: p };
    }
    default:
      throw new BadFrame(`unexpected byte 0x${buf[pos].toString(16).padStart(2, '0')}`);
  }
}

/** Parse one client command: RESP array of bulk strings or an inline command line. */
function parseCommand(buf, pos) {
  if (pos >= buf.length) throw new Incomplete(pos + 1);
  if (buf[pos] === 0x2a /* '*' */) {
    const { line, next } = readLine(buf, pos + 1);
    const n = parseIntStrict(line);
    if (n < 0) return { args: null, next };
    if (n > 1024 * 1024) throw new BadFrame('too many arguments');
    const args = [];
    let p = next;
    for (let i = 0; i < n; i++) {
      if (p >= buf.length) throw new Incomplete(p + 1);
      if (buf[p] !== 0x24 /* '$' */) throw new BadFrame('expected bulk string argument');
      const r = parseValue(buf, p, 1);
      if (r.value.type !== 'bulk') throw new BadFrame('bad argument');
      args.push(r.value.value);
      p = r.next;
    }
    return { args, next: p };
  }
  // Inline command: a printable text line terminated by \n (\r optional).
  const nl = buf.indexOf(0x0a, pos);
  const end = nl < 0 ? buf.length : nl;
  for (let i = pos; i < end; i++) {
    const c = buf[i];
    if ((c < 0x20 && c !== 0x09 && c !== 0x0d) || c === 0x7f) throw new BadFrame('binary data in inline command');
  }
  if (nl < 0) {
    if (buf.length - pos > INLINE_MAX) throw new BadFrame('inline command too long');
    throw new Incomplete(buf.length + 1);
  }
  let text = buf.toString('latin1', pos, nl);
  if (text.endsWith('\r')) text = text.slice(0, -1);
  return { args: splitInline(text).map((s) => Buffer.from(s, 'latin1')), next: nl + 1 };
}

/** Split an inline command like redis sdssplitargs (double/single quotes, simple escapes). */
function splitInline(text) {
  const out = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
    if (i >= text.length) break;
    let cur = '';
    const q = text[i] === '"' || text[i] === "'" ? text[i] : null;
    if (q) i++;
    while (i < text.length) {
      const c = text[i];
      if (q) {
        if (c === '\\' && q === '"' && i + 1 < text.length) {
          const e = text[i + 1];
          cur += { n: '\n', r: '\r', t: '\t', b: '\b', a: '\x07' }[e] ?? e;
          i += 2;
          continue;
        }
        if (c === q) {
          i++;
          break;
        }
        cur += c;
        i++;
      } else {
        if (c === ' ' || c === '\t') break;
        cur += c;
        i++;
      }
    }
    out.push(cur);
  }
  return out;
}

const truncate = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function bufText(b) {
  return isUtf8(b) ? b.toString('utf8') : null;
}

/** RESP value → JSON-compatible value (the message document). */
function toJson(v) {
  switch (v.type) {
    case 'simple':
      return v.value;
    case 'error':
      return { error: v.value };
    case 'integer':
      return v.value;
    case 'null':
      return null;
    case 'boolean':
      return v.value;
    case 'bignum':
      return v.value;
    case 'double': {
      const n = Number(v.value);
      return Number.isFinite(n) ? n : v.value;
    }
    case 'bulk': {
      const s = bufText(v.value);
      return s === null ? { base64: v.value.toString('base64') } : s;
    }
    case 'map':
    case 'attribute': {
      const allStringKeys = v.items.every((it, i) => i % 2 === 1 || it.type === 'bulk' || it.type === 'simple');
      if (allStringKeys) {
        const obj = {};
        for (let i = 0; i < v.items.length; i += 2) {
          const k = v.items[i].type === 'bulk' ? v.items[i].value.toString('utf8') : v.items[i].value;
          obj[k] = toJson(v.items[i + 1]);
        }
        return obj;
      }
      const pairs = [];
      for (let i = 0; i < v.items.length; i += 2) pairs.push([toJson(v.items[i]), toJson(v.items[i + 1])]);
      return pairs;
    }
    default:
      return v.items.map(toJson);
  }
}

function capDocument(doc) {
  let json;
  try {
    json = JSON.stringify(doc);
  } catch {
    return undefined;
  }
  if (json === undefined) return undefined;
  if (json.length <= DOCUMENT_MAX) return doc;
  return { truncated: true, preview: json.slice(0, DOCUMENT_MAX - 64) };
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

/** Short reply description used in the summary parentheses. */
function describe(v) {
  switch (v.type) {
    case 'simple':
      return truncate(v.value, 60);
    case 'error':
      return truncate(v.value, 120);
    case 'integer':
      return `integer ${v.value}`;
    case 'null':
      return 'nil';
    case 'boolean':
      return v.value ? 'true' : 'false';
    case 'bignum':
    case 'double':
      return truncate(String(v.value), 40);
    case 'bulk':
      return plural(v.value.length, 'byte', 'bytes');
    case 'map':
    case 'attribute':
      return plural(v.items.length / 2, 'field', 'fields');
    case 'set':
      return plural(v.items.length, 'member', 'members');
    default:
      return plural(v.items.length, 'item', 'items');
  }
}

function argText(b) {
  const s = bufText(b);
  return s === null ? `<${b.length} bytes>` : truncate(s.replace(/[\r\n\t]/g, ' '), ARG_PREVIEW);
}

function commandHead(args) {
  const command = args.length ? argText(args[0]).toUpperCase() : '';
  let head = command;
  if (args.length > 1 && !SECRET_ARGS.has(command)) head += ` ${argText(args[1])}`;
  return { command, head };
}

function errorOf(v) {
  if (v.type !== 'error') return undefined;
  const sp = v.value.indexOf(' ');
  const code = sp > 0 ? v.value.slice(0, sp) : v.value;
  return { code: /^[A-Z][A-Z0-9_-]*$/.test(code) ? code : 'ERR', message: v.value };
}

/** Kind of a pub/sub frame ('message', 'subscribe', ...) or null. */
function pubsubKind(v) {
  if (v.type !== 'push' && v.type !== 'array') return null;
  const first = v.items[0];
  if (!first || (first.type !== 'bulk' && first.type !== 'simple')) return null;
  const s = (first.type === 'bulk' ? first.value.toString('latin1') : first.value).toLowerCase();
  return s;
}

/**
 * Create a Redis decoder.
 * @param {object} [opts] reserved (no options yet).
 * @returns {{ push(dir: 'in'|'out', buf: Buffer): object[], end(): object[], status: string, error: string|null }}
 */
export function createRedisDecoder(opts = {}) {
  void opts;
  const inQ = new ByteQueue();
  const outQ = new ByteQueue();
  let inNeed = 0;
  let outNeed = 0;
  let status = 'ok';
  let error = null;
  let subscribed = false;
  let resp3 = false;
  // Pending requests in send order: { command, head, args, expect, replies }.
  const pending = [];

  function fail(msg) {
    status = 'fallback';
    error = msg;
    inQ.chunks = [];
    inQ.length = 0;
    outQ.chunks = [];
    outQ.length = 0;
    pending.length = 0;
  }

  function finishRequest(req, reply) {
    const msg = { dir: 'in', command: req.command };
    const err = errorOf(reply);
    let summary;
    if (req.replies && req.replies.length > 1) summary = `${req.head} (${plural(req.replies.length, 'reply', 'replies')})`;
    else summary = `${req.head} (${describe(reply)})`;
    msg.summary = truncate(summary, SUMMARY_MAX);
    const doc = capDocument(req.replies && req.replies.length > 1 ? req.replies.map(toJson) : toJson(reply));
    if (doc !== undefined) msg.document = doc;
    if (err) msg.error = err;
    return msg;
  }

  function unsolicited(reply) {
    const kind = pubsubKind(reply);
    const msg = { dir: 'out', command: kind ? kind.toUpperCase() : 'PUSH' };
    if (kind && MESSAGE_KINDS.has(kind)) {
      const channel = reply.items[kind === 'pmessage' ? 2 : 1];
      const payload = reply.items[reply.items.length - 1];
      const ch = channel && channel.type === 'bulk' ? argText(channel.value) : '';
      msg.summary = truncate(`${msg.command} ${ch} (${payload ? describe(payload) : 'empty'})`, SUMMARY_MAX);
    } else {
      msg.summary = truncate(`${msg.command} (${describe(reply)})`, SUMMARY_MAX);
    }
    const doc = capDocument(toJson(reply));
    if (doc !== undefined) msg.document = doc;
    const err = errorOf(reply);
    if (err) msg.error = err;
    return msg;
  }

  function onRequest(args) {
    if (!args || args.length === 0) return;
    const { command, head } = commandHead(args);
    const req = { command, head, args: args.length - 1, replies: null };
    if (SUBSCRIBE_COMMANDS.has(command) || UNSUBSCRIBE_COMMANDS.has(command)) {
      req.pubsub = true;
      req.replies = [];
      if (SUBSCRIBE_COMMANDS.has(command)) subscribed = true;
    }
    if (pending.length >= MAX_PENDING) pending.shift();
    pending.push(req);
  }

  function onReply(reply, out) {
    if (reply.type === 'attribute') return; // metadata preceding the real reply
    const kind = pubsubKind(reply);
    // RESP3 delivers pub/sub frames as pushes; RESP2 uses plain arrays while the connection is subscribed.
    const isPushFrame = reply.type === 'push' || (!resp3 && subscribed && reply.type === 'array' && kind !== null);
    if (isPushFrame && kind && MESSAGE_KINDS.has(kind) && (reply.type === 'push' || reply.items.length >= 3)) {
      out.push(unsolicited(reply));
      return;
    }
    if (isPushFrame && kind && CONFIRM_KINDS.has(kind)) {
      const req = pending[0];
      if (req && req.pubsub) {
        req.replies.push(reply);
        const remaining = reply.items[2] && reply.items[2].type === 'integer' ? reply.items[2].value : null;
        if (remaining === 0) subscribed = false;
        const done = req.args > 0 ? req.replies.length >= req.args : remaining === 0 || remaining === null;
        if (done) {
          pending.shift();
          out.push(finishRequest(req, reply));
        }
        return;
      }
      out.push(unsolicited(reply));
      return;
    }
    if (reply.type === 'push') {
      out.push(unsolicited(reply));
      return;
    }
    const req = pending.shift();
    if (!req) {
      out.push(unsolicited(reply));
      return;
    }
    if (req.pubsub && req.replies.length > 0) req.replies.push(reply);
    // HELLO answers with a map in RESP3 and a flat array in RESP2.
    if (req.command === 'HELLO' && reply.type !== 'error') resp3 = reply.type === 'map';
    out.push(finishRequest(req, reply));
  }

  function drain(dir, out) {
    const q = dir === 'in' ? inQ : outQ;
    for (;;) {
      if (q.length === 0) return;
      const need = dir === 'in' ? inNeed : outNeed;
      if (q.length < need) return;
      const buf = q.view();
      let r;
      try {
        r = dir === 'in' ? parseCommand(buf, 0) : parseValue(buf, 0);
      } catch (e) {
        if (e instanceof Incomplete) {
          if (e.need > FRAME_MAX + 1024) {
            fail('frame too large');
            return;
          }
          if (dir === 'in') inNeed = e.need;
          else outNeed = e.need;
          return;
        }
        fail(`${dir === 'in' ? 'request' : 'reply'}: ${e instanceof BadFrame ? e.message : 'decode error'}`);
        return;
      }
      if (dir === 'in') inNeed = 0;
      else outNeed = 0;
      q.consume(r.next);
      if (dir === 'in') onRequest(r.args);
      else onReply(r.value, out);
    }
  }

  return {
    get status() {
      return status;
    },
    get error() {
      return error;
    },
    push(dir, buf) {
      if (status === 'fallback') return [];
      try {
        if (dir !== 'in' && dir !== 'out') return [];
        if (!buf || buf.length === 0) return [];
        const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
        if (dir === 'in' && inQ.length === 0 && b[0] === 0x16 && b.length > 1 && b[1] === 0x03) {
          fail('request: TLS handshake bytes');
          return [];
        }
        (dir === 'in' ? inQ : outQ).push(b);
        const out = [];
        drain(dir, out);
        return out; // messages completed before bad bytes (if any) are still valid
      } catch (e) {
        fail(`decoder error: ${e?.message || e}`);
        return [];
      }
    },
    end() {
      if (status === 'fallback') return [];
      const out = [];
      for (const req of pending.splice(0)) {
        out.push({ dir: 'in', command: req.command, summary: truncate(`${req.head} (no reply)`, SUMMARY_MAX) });
      }
      return out;
    },
  };
}

export default createRedisDecoder;
