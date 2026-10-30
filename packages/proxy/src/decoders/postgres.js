// PostgreSQL frontend/backend protocol 3.0 stream decoder (docs/m4-contracts.md §X1/§V).
// Incremental and pure: feed raw chunks per direction ('in' = client→server, 'out' = server→client) and receive one
// Message per completed request (FIFO pairing): simple Query → command 'query', extended Parse → 'parse',
// Execute → 'execute'. Never throws: undecodable input (TLS after an accepted SSLRequest, bad frames) switches the
// decoder to status 'fallback' and it stays silent from then on.

const SUMMARY_MAX = 200;
const DOCUMENT_MAX = 16 * 1024;
const MESSAGE_MAX = 64 * 1024 * 1024;
const STARTUP_MAX = 10240;
const MAX_PENDING = 100000;
const MAX_NAMES = 1000;

const SSL_REQUEST = 80877103;
const GSSENC_REQUEST = 80877104;
const CANCEL_REQUEST = 80877102;

const FRONTEND_TYPES = new Set(['B', 'C', 'd', 'c', 'f', 'D', 'E', 'H', 'F', 'P', 'p', 'Q', 'S', 'X']);
const BACKEND_TYPES = new Set([
  'R', 'K', '1', '2', '3', 'C', 'd', 'c', 'G', 'H', 'W', 'D', 'I', 'E', 'V', 'v', 'n', 'N', 'A', 't', 'S', 's', 'Z', 'T',
]);
// Message bodies the decoder never needs: skipped without buffering (row data, COPY data).
const SKIP_IN = new Set(['d']);
const SKIP_OUT = new Set(['D', 'd']);
// Pending kinds that are reported as messages.
const REPORTED = new Set(['query', 'parse', 'execute']);
// Commands whose CommandComplete tag ends with a row count.
const ROW_TAGS = new Set(['INSERT', 'SELECT', 'UPDATE', 'DELETE', 'MERGE', 'FETCH', 'MOVE', 'COPY']);

/** Append-only byte queue that concatenates lazily. */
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

  view() {
    if (this.chunks.length === 0) return Buffer.alloc(0);
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks, this.length)];
    return this.chunks[0];
  }

  consume(n) {
    if (n >= this.length) {
      this.chunks = [];
      this.length = 0;
      return;
    }
    const rest = this.view().subarray(n);
    this.chunks = [rest];
    this.length = rest.length;
  }

  clear() {
    this.chunks = [];
    this.length = 0;
  }
}

class BadMessage extends Error {}

/** Sequential reader over a message body. */
class Reader {
  constructor(buf) {
    this.buf = buf;
    this.pos = 0;
  }

  cstring() {
    const i = this.buf.indexOf(0, this.pos);
    if (i < 0) throw new BadMessage('unterminated string');
    const s = this.buf.toString('utf8', this.pos, i);
    this.pos = i + 1;
    return s;
  }

  byte() {
    if (this.pos >= this.buf.length) throw new BadMessage('short message');
    return String.fromCharCode(this.buf[this.pos++]);
  }

  int32() {
    if (this.pos + 4 > this.buf.length) throw new BadMessage('short message');
    const v = this.buf.readInt32BE(this.pos);
    this.pos += 4;
    return v;
  }
}

const truncate = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s) => s.replace(/\s+/g, ' ').trim();

function capText(s) {
  return s.length > DOCUMENT_MAX ? `${s.slice(0, DOCUMENT_MAX - 1)}…` : s;
}

/** ErrorResponse / NoticeResponse fields → { severity, code, message }. */
function parseErrorFields(body) {
  const fields = {};
  const r = new Reader(body);
  while (r.pos < body.length) {
    const t = r.byte();
    if (t === '\0') break;
    fields[t] = r.cstring();
  }
  return {
    severity: fields.V || fields.S || 'ERROR',
    code: fields.C || 'XX000',
    message: fields.M || '',
  };
}

function rowsOfTag(tag) {
  const parts = tag.split(' ');
  if (!ROW_TAGS.has(parts[0]) || parts.length < 2) return undefined;
  const n = Number(parts[parts.length - 1]);
  return Number.isInteger(n) ? n : undefined;
}

const errorText = (e) => truncate(`${e.severity} ${e.code}: ${e.message}`, SUMMARY_MAX);

/**
 * Create a PostgreSQL decoder.
 * @param {object} [opts] reserved (no options yet).
 * @returns {{ push(dir: 'in'|'out', buf: Buffer): object[], end(): object[], status: string, error: string|null }}
 */
export function createPostgresDecoder(opts = {}) {
  void opts;
  const inQ = new ByteQueue();
  const outQ = new ByteQueue();
  let inSkip = 0;
  let outSkip = 0;
  let startup = true; // client messages carry no type byte until the StartupMessage
  const answers = []; // SSLRequest / GSSENCRequest awaiting their 1-byte answer ('ssl'|'gss')
  let status = 'ok';
  let error = null;
  let skipUntilSync = false;
  const statements = new Map(); // prepared statement name → query text
  const portals = new Map(); // portal name → query text
  const pending = []; // requests awaiting responses, in send order

  function fail(msg) {
    status = 'fallback';
    error = msg;
    inQ.clear();
    outQ.clear();
    pending.length = 0;
    statements.clear();
    portals.clear();
  }

  function remember(map, key, value) {
    map.delete(key);
    map.set(key, value);
    if (map.size > MAX_NAMES) map.delete(map.keys().next().value);
  }

  function enqueue(item) {
    if (skipUntilSync && item.kind !== 'sync') return; // the server ignores these until Sync
    if (pending.length >= MAX_PENDING) pending.shift();
    pending.push(item);
  }

  function report(item, out, { noResponse = false } = {}) {
    if (!REPORTED.has(item.kind)) return;
    const msg = { dir: 'in', command: item.kind };
    let summary;
    if (item.kind === 'query') {
      const parts = [...item.tags];
      if (item.error) parts.push(errorText(item.error));
      summary = parts.length ? parts.join('; ') : noResponse ? '(no response)' : '(no result)';
      const counts = item.tags.map(rowsOfTag).filter((n) => n !== undefined);
      if (counts.length) msg.rows = counts.reduce((a, b) => a + b, 0);
    } else if (item.kind === 'parse') {
      const label = `PARSE ${item.name || '(unnamed)'}`;
      if (item.error) summary = `${label}: ${errorText(item.error)}`;
      else if (noResponse) summary = `${label} (no response)`;
      else summary = `${label}: ${oneLine(item.text)}`;
    } else {
      if (item.error) summary = errorText(item.error);
      else if (noResponse) summary = '(no response)';
      else if (item.suspended) summary = `SUSPENDED (${item.rowsSeen} ${item.rowsSeen === 1 ? 'row' : 'rows'})`;
      else summary = item.tag;
      const n = item.tag ? rowsOfTag(item.tag) : item.suspended ? item.rowsSeen : undefined;
      if (n !== undefined) msg.rows = n;
    }
    msg.summary = truncate(summary, SUMMARY_MAX);
    if (typeof item.text === 'string') msg.document = capText(item.text);
    if (item.error) msg.error = { ...item.error };
    out.push(msg);
  }

  // ---- client → server ----

  function onStartup(code, body) {
    if (code === SSL_REQUEST) {
      answers.push('ssl');
      return;
    }
    if (code === GSSENC_REQUEST) {
      answers.push('gss');
      return;
    }
    if (code === CANCEL_REQUEST) return;
    if (code >>> 16 === 3) {
      // StartupMessage: key/value pairs, then typed messages follow.
      const r = new Reader(body);
      while (r.pos < body.length) {
        if (r.cstring() === '') break;
        r.cstring();
      }
      startup = false;
      return;
    }
    throw new BadMessage(`unknown startup code ${code}`);
  }

  function onFrontend(type, body) {
    const r = body ? new Reader(body) : null;
    switch (type) {
      case 'Q':
        enqueue({ kind: 'query', text: r.cstring(), tags: [], rowsSeen: 0, error: null });
        break;
      case 'P': {
        const name = r.cstring();
        const text = r.cstring();
        if (!skipUntilSync) remember(statements, name, text);
        enqueue({ kind: 'parse', name, text, error: null });
        break;
      }
      case 'B': {
        const portal = r.cstring();
        const stmt = r.cstring();
        if (!skipUntilSync) remember(portals, portal, statements.get(stmt) ?? null);
        enqueue({ kind: 'bind' });
        break;
      }
      case 'D':
        enqueue({ kind: 'describe' });
        break;
      case 'E': {
        const portal = r.cstring();
        const text = portals.get(portal);
        enqueue({ kind: 'execute', portal, text: text ?? undefined, rowsSeen: 0, tag: null, error: null });
        break;
      }
      case 'C': {
        const what = r.byte();
        const name = r.cstring();
        if (!skipUntilSync) (what === 'S' ? statements : portals).delete(name);
        enqueue({ kind: 'close' });
        break;
      }
      case 'S':
        enqueue({ kind: 'sync' });
        break;
      case 'F':
        enqueue({ kind: 'function' });
        break;
      default:
        // H (Flush), X (Terminate), p (password/SASL: never inspected), d/c/f (COPY from client)
        break;
    }
  }

  // ---- server → client ----

  function onBackend(type, body, out) {
    const head = pending[0];
    switch (type) {
      case 'Z': {
        skipUntilSync = false;
        while (pending.length) {
          const item = pending.shift();
          if (item.kind === 'query' || item.kind === 'function') {
            report(item, out);
            break;
          }
          if (item.kind === 'sync') break;
          report(item, out, { noResponse: true });
        }
        if (pending.length === 0) {
          // Unnamed portals live until the end of the transaction block; keep it simple and drop them at Sync.
          portals.delete('');
        }
        break;
      }
      case '1':
        if (head && head.kind === 'parse') report(pending.shift(), out);
        break;
      case '2':
        if (head && head.kind === 'bind') pending.shift();
        break;
      case '3':
        if (head && head.kind === 'close') pending.shift();
        break;
      case 'T':
      case 'n':
        if (head && head.kind === 'describe') pending.shift();
        break;
      case 'D':
        if (head && (head.kind === 'query' || head.kind === 'execute')) head.rowsSeen++;
        break;
      case 'C': {
        const tag = new Reader(body).cstring();
        if (head && head.kind === 'query') head.tags.push(tag);
        else if (head && head.kind === 'execute') {
          head.tag = tag;
          report(pending.shift(), out);
        }
        break;
      }
      case 'I':
        if (head && head.kind === 'query') head.tags.push('EMPTY QUERY');
        else if (head && head.kind === 'execute') {
          head.tag = 'EMPTY QUERY';
          report(pending.shift(), out);
        }
        break;
      case 's':
        if (head && head.kind === 'execute') {
          head.suspended = true;
          report(pending.shift(), out);
        }
        break;
      case 'E': {
        const err = parseErrorFields(body);
        if (!head) break;
        if (head.kind === 'query' || head.kind === 'function' || head.kind === 'sync') {
          if (head.kind === 'query') head.error = err;
          break;
        }
        // Extended protocol: the failing message gets the error, the server skips everything until Sync.
        // A failing Bind/Describe/Close is not reported itself: the error goes to the next Parse/Execute of the batch.
        let failed = pending.shift();
        while (!REPORTED.has(failed.kind) && pending.length && pending[0].kind !== 'sync') failed = pending.shift();
        if (REPORTED.has(failed.kind)) {
          failed.error = err;
          report(failed, out);
        }
        while (pending.length && pending[0].kind !== 'sync') pending.shift();
        if (pending.length === 0) skipUntilSync = true;
        break;
      }
      default:
        // R, K, S (ParameterStatus), N, A, v, t, G/H/W, c, V: no pairing effect.
        break;
    }
  }

  // ---- framing ----

  function drainIn() {
    for (;;) {
      if (inSkip > 0) {
        const n = Math.min(inSkip, inQ.length);
        inQ.consume(n);
        inSkip -= n;
        if (inSkip > 0) return;
      }
      if (startup) {
        if (inQ.length < 4) return;
        const buf = inQ.view();
        if (buf[0] === 0x16) throw new BadMessage('TLS handshake bytes');
        const len = buf.readInt32BE(0);
        if (len < 8 || len > STARTUP_MAX) throw new BadMessage(`bad startup length ${len}`);
        if (inQ.length < len) return;
        const code = buf.readInt32BE(4);
        const body = Buffer.from(buf.subarray(8, len));
        inQ.consume(len);
        onStartup(code, body);
        continue;
      }
      if (inQ.length < 5) return;
      const buf = inQ.view();
      const type = String.fromCharCode(buf[0]);
      const len = buf.readInt32BE(1);
      if (!FRONTEND_TYPES.has(type)) throw new BadMessage(`unknown frontend message 0x${buf[0].toString(16)}`);
      if (len < 4 || len > MESSAGE_MAX) throw new BadMessage(`bad message length ${len}`);
      if (SKIP_IN.has(type)) {
        inQ.consume(5);
        inSkip = len - 4;
        onFrontend(type, null);
        continue;
      }
      if (inQ.length < 1 + len) return;
      const body = Buffer.from(buf.subarray(5, 1 + len));
      inQ.consume(1 + len);
      onFrontend(type, body);
    }
  }

  function drainOut(out) {
    for (;;) {
      if (outSkip > 0) {
        const n = Math.min(outSkip, outQ.length);
        outQ.consume(n);
        outSkip -= n;
        if (outSkip > 0) return;
      }
      if (outQ.length === 0) return;
      if (answers.length) {
        const c = String.fromCharCode(outQ.view()[0]);
        if (c === 'N') {
          answers.shift();
          outQ.consume(1);
          continue;
        }
        if (c === 'S' || c === 'G') {
          const what = answers.shift();
          outQ.consume(1);
          throw new BadMessage(`${what === 'gss' ? 'GSSAPI' : 'TLS'} encryption accepted: stream is encrypted`);
        }
        // Servers without SSL support answer with an ErrorResponse: treat it as a normal message.
        answers.length = 0;
      }
      if (outQ.length < 5) return;
      const buf = outQ.view();
      const type = String.fromCharCode(buf[0]);
      const len = buf.readInt32BE(1);
      if (!BACKEND_TYPES.has(type)) throw new BadMessage(`unknown backend message 0x${buf[0].toString(16)}`);
      if (len < 4 || len > MESSAGE_MAX) throw new BadMessage(`bad message length ${len}`);
      if (SKIP_OUT.has(type)) {
        outQ.consume(5);
        outSkip = len - 4;
        onBackend(type, null, out);
        continue;
      }
      if (outQ.length < 1 + len) return;
      const body = Buffer.from(buf.subarray(5, 1 + len));
      outQ.consume(1 + len);
      onBackend(type, body, out);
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
      if (dir !== 'in' && dir !== 'out') return [];
      if (!buf || buf.length === 0) return [];
      const out = [];
      try {
        const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
        if (dir === 'in') {
          inQ.push(b);
          drainIn();
        } else {
          outQ.push(b);
          drainOut(out);
        }
      } catch (e) {
        fail(`${dir === 'in' ? 'request' : 'response'}: ${e instanceof BadMessage ? e.message : `decode error ${e?.message || e}`}`);
        return out; // messages completed before the bad bytes are still valid
      }
      return out;
    },
    end() {
      if (status === 'fallback') return [];
      const out = [];
      try {
        for (const item of pending.splice(0)) {
          const answered = item.kind === 'query' && (item.tags.length || item.error);
          report(item, out, { noResponse: !answered });
        }
      } catch {
        // never throw
      }
      return out;
    },
  };
}

export default createPostgresDecoder;
