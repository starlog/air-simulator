// Traffic event capture: masking, truncation, trace ids, peers.
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { uuidv7 } from '@airsim/shared/events';

const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'set-cookie', 'x-api-key', 'proxy-authorization']);
const DEFAULT_MAX_BODY = 65536;
const VALIDATION_WAIT_MS = 2000;
const DEFAULT_FULL_BODY_MAX = 10485760;
const FULL_BODY_LIMIT = 104857600;
/** Default directory of full-body spill files (§X10). */
export const DEFAULT_BODY_DIR = '/tmp/airsim-bodies';
/**
 * Non-enumerable property of a finished event listing its full-body spill files
 * (`[{ part, file, size, sha256, contentType }]`). The ingest client uploads them after the event is
 * enqueued (§X10); JSON.stringify ignores it, so it never reaches the event batch.
 */
const DEFAULT_TCP_PAYLOAD = 65536;
const TCP_PAYLOAD_LIMIT = 10 * 1024 * 1024;
export const FULL_BODIES = Symbol.for('airsim.fullBodies');

function maskValue(v) {
  const s = String(v);
  const m = /^([A-Za-z][\w-]*)\s+(\S.*)$/.exec(s);
  const scheme = m ? m[1] : '';
  const secret = m ? m[2] : s;
  const tail = secret.length > 4 ? secret.slice(-4) : '';
  return `${scheme ? `${scheme} ` : ''}****${tail}`;
}

function lowerHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

/** Request header that marks a replayed request (§X3); stripped from recorded headers. */
export const REPLAY_HEADER = 'x-air-replay-of';

/**
 * Event id a recorded request replays (§X3), from `info.replayOf` (set by ingress only for replay requests it
 * trusts, see ingress.js trustedReplayOf). The x-air-replay-of header itself is never trusted here: it is
 * stripped from the recorded headers by maskHeaders.
 * @param {object} info startHttp / startEvent / openConnection info.
 * @returns {string|null}
 */
function replayOfInfo(info) {
  const v = info ? info.replayOf : undefined;
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s || null;
}

/** TLS modes of a listener (M4 §V/§X7). */
const TLS_MODES = new Set(['terminate', 'passthrough']);

/** error.code of a failed TLS handshake on a proxy TLS listener (M4 §V, §K2 D). */
export const TLS_HANDSHAKE_FAILED = 'tls-handshake-failed';

/**
 * Event `tls` field (M4 §V/§X7): `{ sni, version, mode: 'terminate'|'passthrough' }` (sni/version null when unknown),
 * or null when `t` is not TLS info (plain listeners keep M3 event shapes).
 * @param {{ sni?: string|null, version?: string|null, mode?: string }|null|undefined} t
 * @returns {{ sni: string|null, version: string|null, mode: 'terminate'|'passthrough' }|null}
 */
export function tlsField(t) {
  if (!t || typeof t !== 'object' || !TLS_MODES.has(t.mode)) return null;
  const str = (v) => (typeof v === 'string' && v ? v : null);
  return { sni: str(t.sni), version: str(t.version), mode: t.mode };
}

/**
 * error.message of a `tls-handshake-failed` event (§K2 D): the Node error code (e.g. ERR_SSL_HTTP_REQUEST); a client
 * that rejects the certificate only shows ECONNRESET on the proxy, so that case gets an explanatory text.
 * @param {Error|object|null|undefined} err `tlsClientError` error.
 * @returns {string}
 */
export function tlsHandshakeErrorMessage(err) {
  const code = err && typeof err === 'object' ? err.code : null;
  if (code === 'ECONNRESET') return 'client aborted handshake (certificate not trusted or name mismatch?)';
  if (typeof code === 'string' && code) return code;
  const msg = err && typeof err === 'object' ? err.message : err;
  return String(msg || 'tls handshake failed');
}

/**
 * Event `http` field (M4 §V/§X6): `{ version: '2' }` for HTTP/2 requests (Node reports httpVersion '2.0'), null for
 * HTTP/1.x so M3 event shapes stay unchanged.
 * @param {string|undefined|null} httpVersion `req.httpVersion` of the request.
 * @returns {{ version: '2' }|null}
 */
export function httpField(httpVersion) {
  if (httpVersion === undefined || httpVersion === null) return null;
  return String(httpVersion).split('.')[0] === '2' ? { version: '2' } : null;
}

/**
 * Event `listener` field (M4 follow-up, §X3 replay): `{ port }` of the ingress listener that accepted the request, or
 * null (no / invalid port, or not an ingress event). Replay sends the request back to that port.
 * @param {{ port?: number }|number|null|undefined} l Listener info (`{ port }`) or a port number.
 * @param {string} [direction] Event direction (only 'ingress' events carry the field).
 * @returns {{ port: number }|null}
 */
export function listenerField(l, direction = 'ingress') {
  if (direction !== 'ingress' || l === undefined || l === null) return null;
  const port = Number(typeof l === 'object' ? l.port : l);
  return Number.isInteger(port) && port > 0 && port < 65536 ? { port } : null;
}

/**
 * Request headers as recorded: an HTTP/2 request has no `host` header but `:authority` (§K2 C); the recorded
 * headers show it as `host` (pseudo-headers themselves are dropped by maskHeaders).
 * @param {object|undefined} headers
 * @returns {object|undefined}
 */
function requestHeadersOf(headers) {
  if (!headers || typeof headers !== 'object') return headers;
  const authority = headers[':authority'];
  if (authority === undefined || authority === null || authority === '') return headers;
  const hasHost = Object.keys(headers).some((k) => k.toLowerCase() === 'host' && headers[k] !== undefined);
  return hasHost ? headers : { ...headers, host: authority };
}

/** Request header the load driver sets on every load-mode request (§X4): `x-air-load: <reportId>`. */
export const LOAD_HEADER = 'x-air-load';
/** Default share of load-mode events kept when the plan has no `capture.loadSampleRate` (§C). */
export const DEFAULT_LOAD_SAMPLE_RATE = 0.01;
/**
 * Non-enumerable property set to true on a finished load-mode event that the load sampling dropped (§X4).
 * The event is still returned by finish() (metrics count every request); `withLoadSampling` skips it.
 */
export const LOAD_DROPPED = Symbol.for('airsim.loadDropped');

/**
 * Load report id of a request (§X4 header x-air-load), or null.
 * @param {object} headers Raw request headers (any case).
 * @returns {string|null}
 */
export function loadReportIdOf(headers) {
  const v = lowerHeaders(headers)[LOAD_HEADER];
  if (v === undefined || v === null) return null;
  const s = String(v).split(',')[0].trim();
  return s || null;
}

/**
 * Whether a finished load-mode event must always be kept (§X4): status >= 400, decision reject, validation
 * violations (entries that are not `skipped`), errors (proxy error or JSON-RPC error).
 * @param {object} event
 * @returns {boolean}
 */
export function loadEventAlwaysKept(event) {
  if (!event || typeof event !== 'object') return true;
  const status = Number(event.response?.status);
  if (Number.isFinite(status) && status >= 400) return true;
  if (event.decision === 'reject') return true;
  if (event.error) return true;
  if (event.response?.rpcError) return true;
  if (Array.isArray(event.validation) && event.validation.some((v) => v && typeof v === 'object' && !v.skipped)) return true;
  return false;
}

/** Whether the load sampling dropped this event (it must not be enqueued). */
export function isLoadDropped(event) {
  return !!(event && typeof event === 'object' && event[LOAD_DROPPED] === true);
}

/**
 * Wraps an ingest client so that `enqueue`/`emit` skip events dropped by the load sampling (§X4); every other
 * member is delegated unchanged. Dropped events resolve to `false` like a refused enqueue.
 * @param {object} ingest Ingest client (createIngestClient) or a test double with `enqueue`.
 * @returns {object}
 */
export function withLoadSampling(ingest) {
  if (!ingest || typeof ingest !== 'object') return ingest;
  const filter = (fn) => (event, ...rest) => {
    if (isLoadDropped(event)) return false;
    return fn.call(ingest, event, ...rest);
  };
  return new Proxy(ingest, {
    get(target, prop, receiver) {
      const v = Reflect.get(target, prop, receiver);
      if ((prop === 'enqueue' || prop === 'emit') && typeof v === 'function') return filter(v);
      return v;
    },
  });
}

function parsePath(expr) {
  if (typeof expr !== 'string' || !expr.startsWith('$')) return null;
  const tokens = [];
  const re = /\.\.([\w-]+)|\.([\w-]+)|\[\*\]|\[(\d+)\]|\['([^']+)'\]/g;
  let pos = 1;
  let m;
  while (pos < expr.length) {
    re.lastIndex = pos;
    m = re.exec(expr);
    if (!m || m.index !== pos) return null;
    if (m[1]) tokens.push({ t: 'deep', k: m[1] });
    else if (m[2]) tokens.push({ t: 'key', k: m[2] });
    else if (m[3] !== undefined) tokens.push({ t: 'idx', k: Number(m[3]) });
    else if (m[4]) tokens.push({ t: 'key', k: m[4] });
    else tokens.push({ t: 'all' });
    pos = re.lastIndex;
  }
  return tokens;
}

function applyTokens(node, tokens, i) {
  if (node === null || typeof node !== 'object' || i >= tokens.length) return;
  const tok = tokens[i];
  const last = i === tokens.length - 1;
  if (tok.t === 'key') {
    if (Array.isArray(node)) return;
    if (!Object.prototype.hasOwnProperty.call(node, tok.k)) return;
    if (last) node[tok.k] = '****';
    else applyTokens(node[tok.k], tokens, i + 1);
  } else if (tok.t === 'idx') {
    if (!Array.isArray(node) || tok.k >= node.length) return;
    if (last) node[tok.k] = '****';
    else applyTokens(node[tok.k], tokens, i + 1);
  } else if (tok.t === 'all') {
    const keys = Array.isArray(node) ? node.keys() : Object.keys(node);
    for (const k of keys) {
      if (last) node[k] = '****';
      else applyTokens(node[k], tokens, i + 1);
    }
  } else if (tok.t === 'deep') {
    const walk = (n) => {
      if (n === null || typeof n !== 'object') return;
      if (!Array.isArray(n) && Object.prototype.hasOwnProperty.call(n, tok.k)) {
        if (last) n[tok.k] = '****';
        else applyTokens(n[tok.k], tokens, i + 1);
      }
      for (const c of Array.isArray(n) ? n : Object.values(n)) walk(c);
    };
    walk(node);
  }
}

/** True when a concrete path (keys/indexes) is selected by parsed JSONPath tokens. */
function pathMatches(tokens, i, path, j) {
  if (i === tokens.length) return j === path.length;
  const tok = tokens[i];
  if (tok.t === 'deep') {
    for (let m = j; m < path.length; m++) {
      if (path[m] === tok.k && pathMatches(tokens, i + 1, path, m + 1)) return true;
    }
    return false;
  }
  if (j >= path.length) return false;
  const seg = path[j];
  if (tok.t === 'key' && seg !== tok.k) return false;
  if (tok.t === 'idx' && seg !== tok.k) return false;
  return pathMatches(tokens, i + 1, path, j + 1);
}

/**
 * Redacts JSON text that may be cut off at any byte (a truncated capture). Values at a
 * redacted path are replaced by "****" even when the value itself is incomplete.
 * Throws when the text is not a JSON prefix, so the caller can drop the body instead.
 */
function redactJsonPrefix(text, paths) {
  const n = text.length;
  let i = 0;
  let out = '';
  const skipWs = (emit) => {
    const s = i;
    while (i < n && (text[i] === ' ' || text[i] === '\n' || text[i] === '\r' || text[i] === '\t')) i++;
    if (emit) out += text.slice(s, i);
  };
  const readString = () => {
    const s = i++;
    while (i < n && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    const done = i < n;
    if (done) i++;
    const raw = text.slice(s, Math.min(i, n));
    return { raw, value: done ? JSON.parse(raw) : null, done };
  };
  const fail = () => { throw new Error('not a JSON prefix'); };
  function value(path, emit) {
    skipWs(emit);
    if (i >= n) return;
    const masked = emit && paths.some((t) => pathMatches(t, 0, path, 0));
    if (masked) out += '"****"';
    const e = emit && !masked;
    const c = text[i];
    if (c === '{' || c === '[') {
      const isArr = c === '[';
      const close = isArr ? ']' : '}';
      if (e) out += c;
      i++;
      for (let idx = 0; ; idx++) {
        skipWs(e);
        if (i >= n) return;
        if (text[i] === close) { if (e) out += close; i++; return; }
        let seg = idx;
        if (!isArr) {
          if (text[i] !== '"') fail();
          const k = readString();
          if (e) out += k.raw;
          if (!k.done) return;
          seg = k.value;
          skipWs(e);
          if (i >= n) return;
          if (text[i] !== ':') fail();
          if (e) out += ':';
          i++;
        }
        value([...path, seg], e);
        skipWs(e);
        if (i >= n) return;
        if (text[i] === ',') { if (e) out += ','; i++; continue; }
        if (text[i] === close) { if (e) out += close; i++; return; }
        fail();
      }
    }
    if (c === '"') {
      const s = readString();
      if (e) out += s.raw;
      return;
    }
    const s = i;
    while (i < n && /[-+.\w]/.test(text[i])) i++;
    if (i === s) fail();
    if (e) out += text.slice(s, i);
  }
  value([], true);
  skipWs(true);
  if (i < n) fail();
  return out;
}

const BODY_OMITTED = '[body omitted: redaction could not be applied]';
const PREVIEW_OMITTED = '[preview omitted: redaction could not be applied]';

/** Parses one `capture.redact` JSONPath expression (`$.a.b`, `$..k`, `$.a[*]`, `$.a[0]`, `$['k']`); null when invalid. */
export const parseRedactPath = parsePath;

/** Redacts the JSON text prefix of a truncated document preview; a placeholder when that is impossible. */
function redactPreview(text, tokenLists) {
  try {
    return redactJsonPrefix(text, tokenLists);
  } catch {
    return PREVIEW_OMITTED;
  }
}

/** Deep copy of a JSON value with every redacted path replaced by "****". */
function redactValue(value, tokenLists) {
  if (value === null || typeof value !== 'object') return value;
  const copy = structuredClone(value);
  for (const tokens of tokenLists) applyTokens(copy, tokens, 0);
  return copy;
}

/**
 * Redacts the `document` of a decoded tcp message (M4 §V) with parsed `capture.redact` paths. Never mutates `doc`.
 * - mongodb (`decoder === 'mongodb'`): the document is `{ request, reply }`; the paths apply to `request` and to
 *   `reply` separately. A truncated document `{ $truncated: true, bytes, preview }` gets its JSON preview masked.
 * - other decoders: the paths apply to the document itself; a truncated wrapper `{ truncated: true, preview }`
 *   (redis) gets its JSON preview masked. Strings (postgres query text, redis status replies) stay unchanged.
 * A preview that cannot be masked is replaced by a placeholder, so redaction always holds.
 * @param {*} doc Decoded document (JSON value).
 * @param {Array<object[]>} tokenLists Parsed paths (parseRedactPath results).
 * @param {string|null} [decoder] Decoder name.
 * @returns {*} The redacted document.
 */
export function redactDecodedDocument(doc, tokenLists, decoder = null) {
  const lists = Array.isArray(tokenLists) ? tokenLists.filter(Array.isArray) : [];
  if (!lists.length || doc === null || typeof doc !== 'object') return doc;
  if (decoder === 'mongodb' && !Array.isArray(doc)) {
    if (doc.$truncated === true && typeof doc.preview === 'string') {
      const prefixed = [];
      for (const tokens of lists) {
        for (const part of ['request', 'reply']) prefixed.push([{ t: 'key', k: part }, ...tokens]);
      }
      return { ...doc, preview: redactPreview(doc.preview, prefixed) };
    }
    const out = { ...doc };
    if (Object.prototype.hasOwnProperty.call(out, 'request')) out.request = redactValue(out.request, lists);
    if (Object.prototype.hasOwnProperty.call(out, 'reply')) out.reply = redactValue(out.reply, lists);
    return out;
  }
  if (
    !Array.isArray(doc)
    && doc.truncated === true
    && typeof doc.preview === 'string'
    && Object.keys(doc).length === 2
  ) {
    return { ...doc, preview: redactPreview(doc.preview, lists) };
  }
  return redactValue(doc, lists);
}

const TCP_SUMMARY_MAX = 200;

const REASON_CAUSES = 3;
const REASON_MAX_CHARS = 300;

/**
 * Short summary of a plan operation's diff causes ("section › location: detail; …"), or null.
 * Stored on every event, so it is capped; the full list stays on the plan operation.
 * The most consequential causes come first (breaking, then server impact, cosmetic last).
 */
function causesSummary(causes) {
  if (!Array.isArray(causes) || !causes.length) return null;
  const rank = (c) => (c.breaking ? 4 : 0) + (c.serverImpact ? 2 : 0) + (c.cosmetic ? 0 : 1);
  let text = causes
    .map((c, i) => ({ c, i, r: rank(c) }))
    .sort((a, b) => b.r - a.r || a.i - b.i)
    .slice(0, REASON_CAUSES)
    .map(({ c }) => c)
    .map((c) => [c.section, c.location].filter(Boolean).join(' › ') + (c.detail ? `: ${c.detail}` : ''))
    .join('; ');
  if (text.length > REASON_MAX_CHARS) text = `${text.slice(0, REASON_MAX_CHARS - 1)}…`;
  return causes.length > REASON_CAUSES ? `${text} (+${causes.length - REASON_CAUSES} more)` : text;
}

/** Copies a matcher decision (operation, protocol, decision, ...) onto an event. */
function applyDecision(event, match = {}) {
  const op = match.operation || {};
  const proto = match.protocol || {};
  event.decision = match.decision || event.decision;
  event.classification = match.classification || event.classification;
  event.decidedBy = match.decidedBy || event.decidedBy;
  event.decisionReason = match.reason ?? match.decisionReason ?? causesSummary(op.causes);
  event.declared = match.declared !== undefined ? !!match.declared : !!match.operation;
  event.operationKey = match.operationKey ?? op.key ?? event.operationKey;
  event.routeKey = match.routeKey ?? op.routeKey ?? op.key ?? event.routeKey;
  event.protocolId = match.protocolId ?? proto.protocolId ?? proto.id ?? event.protocolId;
  event.protocolType = match.protocolType ?? proto.type ?? proto.protocolType ?? event.protocolType;
  if (match.system !== undefined) event.system = !!match.system;
  if (match.rewritePath) {
    event.rewrite = { from: event.request.path, to: match.rewritePath };
  }
  if (match.legacyPath) event.legacyPath = true;
  if (match.kind) event.kind = match.kind;
}

/** Waits for an asynchronous validation result (bounded), mapping failures to skipped entries. */
async function settleValidation(promise) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve('__timeout__'), VALIDATION_WAIT_MS);
  });
  try {
    const r = await Promise.race([promise, timeout]);
    return r === '__timeout__' ? [{ skipped: true, reason: 'timeout' }] : r;
  } catch (err) {
    return [{ skipped: true, reason: 'error', message: String(err && err.message) }];
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Event `target` field (M4 §V/§X5): `{ replica, host }` of the Target replica that served the request, or null.
 * @param {{ replica?: number, host?: string }|null|undefined} t
 */
function targetField(t) {
  if (!t || typeof t !== 'object' || !Number.isInteger(t.replica) || typeof t.host !== 'string') return null;
  return { replica: t.replica, host: t.host };
}

function isTextual(ct) {
  const c = String(ct || '').toLowerCase();
  return c.startsWith('text/') || c.includes('json') || c.includes('+json');
}
function isJson(ct) {
  return String(ct || '').toLowerCase().includes('json');
}

/**
 * Body capture and redaction for traffic events.
 * @param {object} plan Compiled service plan (capture settings, peers).
 * @param {object} [options] { serviceId, runId }
 */
export function createCapture(plan, options = {}) {
  const cap = (plan && plan.capture) || {};
  const maxBody = Number.isInteger(cap.maxBodyBytes) && cap.maxBodyBytes >= 0 ? cap.maxBodyBytes : DEFAULT_MAX_BODY;
  const redactDefaults = cap.redactDefaults !== false;
  const redactPaths = (Array.isArray(cap.redact) ? cap.redact : []).map(parsePath).filter(Boolean);
  const { serviceId, runId } = options;
  // §X10: full bodies beyond maxBodyBytes spill to files; bodySampleRate keeps metadata only.
  const fullBody = cap.fullBody === true;
  const fullBodyMax =
    Number.isInteger(cap.fullBodyMaxBytes) && cap.fullBodyMaxBytes > 0
      ? Math.min(cap.fullBodyMaxBytes, FULL_BODY_LIMIT)
      : DEFAULT_FULL_BODY_MAX;
  const sampleRate =
    typeof cap.bodySampleRate === 'number' && Number.isFinite(cap.bodySampleRate)
      ? Math.min(1, Math.max(0, cap.bodySampleRate))
      : 1;
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const bodyDir = options.bodyDir || DEFAULT_BODY_DIR;
  // §X4: share of load-mode events kept (absent in hand-built plans: default 0.01).
  const loadSampleRate =
    typeof cap.loadSampleRate === 'number' && Number.isFinite(cap.loadSampleRate)
      ? Math.min(1, Math.max(0, cap.loadSampleRate))
      : DEFAULT_LOAD_SAMPLE_RATE;

  /**
   * Load sampling of a finished event (§X4): events without `load` are always kept; load-mode events are kept
   * when loadEventAlwaysKept() holds, otherwise with probability loadSampleRate. Returns whether it is kept.
   */
  function sampleLoad(event) {
    if (!event.load) return true;
    if (loadEventAlwaysKept(event)) return true;
    if (loadSampleRate >= 1) return true;
    if (loadSampleRate <= 0) return false;
    return random() < loadSampleRate;
  }

  /** Marks an event as dropped by the load sampling (non-enumerable, never serialized). */
  function markLoadDropped(event) {
    Object.defineProperty(event, LOAD_DROPPED, { value: true, enumerable: false, configurable: true, writable: true });
  }

  /** Decides per event whether bodies are captured (probability bodySampleRate). */
  function sampleBodies() {
    if (sampleRate >= 1) return true;
    if (sampleRate <= 0) return false;
    return random() < sampleRate;
  }

  function maskHeaders(headers) {
    const h = lowerHeaders(headers);
    // §X6/§K2: HTTP/2 pseudo-headers (:method, :path, :authority, :status, ...) are never recorded.
    for (const k of Object.keys(h)) if (k.startsWith(':')) delete h[k];
    // §X3/§V: the replay marker never reaches recorded headers (it becomes event.replayOf).
    delete h[REPLAY_HEADER];
    if (redactDefaults) {
      for (const k of Object.keys(h)) if (SENSITIVE_HEADERS.has(k)) h[k] = maskValue(h[k]);
    }
    return h;
  }

  function peerOf(remoteAddress) {
    let a = String(remoteAddress || '');
    if (a.toLowerCase().startsWith('::ffff:')) a = a.slice(7);
    if (!a) return 'unknown';
    if (plan && plan.ctlGateway && a === plan.ctlGateway) return 'host';
    const peers = (plan && plan.peers) || {};
    if (Object.prototype.hasOwnProperty.call(peers, a)) return peers[a];
    return 'unknown';
  }

  function traceId(headers) {
    const h = lowerHeaders(headers);
    return h['x-air-trace-id'] || uuidv7();
  }

  function bodyOf(buffers, size, headers) {
    const buf = buffers.length ? Buffer.concat(buffers) : Buffer.alloc(0);
    const ct = (headers && headers['content-type']) || '';
    const truncated = size > buf.length;
    if (buf.length === 0) return { body: size > 0 ? '' : null, bodySize: size, truncated, encoding: 'utf-8' };
    if (!isTextual(ct)) {
      return { body: buf.toString('base64'), bodySize: size, truncated, encoding: 'base64' };
    }
    let text = buf.toString('utf8');
    if (isJson(ct) && redactPaths.length) {
      // Redaction must hold before anything leaves the process, including truncated or
      // malformed bodies: mask the JSON prefix, or drop the body when that is impossible.
      let doc;
      let parsed = false;
      if (!truncated) {
        try {
          doc = JSON.parse(text);
          parsed = true;
        } catch {
          /* fall through to the prefix redactor */
        }
      }
      if (parsed) {
        for (const tokens of redactPaths) applyTokens(doc, tokens, 0);
        text = JSON.stringify(doc);
      } else {
        try {
          text = redactJsonPrefix(text, redactPaths);
        } catch {
          text = BODY_OMITTED;
        }
      }
    }
    return { body: text, bodySize: size, truncated, encoding: 'utf-8' };
  }

  /** Opens a spill file `<bodyDir>/<eventId>.<part>`; write failures mark it failed (never throw). */
  function openSpill(eventId, part) {
    const spill = { file: path.join(bodyDir, `${eventId}.${part}`), size: 0, hash: createHash('sha256'), stream: null, failed: null, done: null };
    try {
      fs.mkdirSync(bodyDir, { recursive: true });
      spill.stream = fs.createWriteStream(spill.file);
    } catch {
      spill.failed = 'write-failed';
      return spill;
    }
    spill.done = new Promise((resolve) => {
      spill.stream.on('error', () => {
        if (!spill.failed) spill.failed = 'write-failed';
        resolve();
      });
      spill.stream.on('close', resolve);
    });
    return spill;
  }
  function spillWrite(spill, buf) {
    if (spill.failed) return;
    spill.size += buf.length;
    spill.hash.update(buf);
    spill.stream.write(buf);
  }
  function spillAbort(spill, reason) {
    if (!spill.failed) spill.failed = reason;
    spill.stream?.destroy();
  }
  /** Ends a spill file: { size, sha256 }, or null (file removed) when it failed or was dropped. */
  async function spillClose(spill) {
    if (spill.stream && !spill.failed) spill.stream.end();
    else spill.stream?.destroy();
    if (spill.done) await spill.done;
    if (spill.failed) {
      await fs.promises.rm(spill.file, { force: true }).catch(() => {});
      return null;
    }
    return { size: spill.size, sha256: spill.hash.digest('hex') };
  }

  /**
   * Masks a spilled JSON body in place (§E capture redact). Resolves { size, sha256 } of the masked
   * file, or null when the body cannot be masked (encoded or not JSON).
   */
  async function maskSpillFile(file, headers) {
    const enc = String(headers['content-encoding'] || 'identity').trim().toLowerCase();
    if (enc && enc !== 'identity') return null;
    try {
      const doc = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      for (const tokens of redactPaths) applyTokens(doc, tokens, 0);
      const out = Buffer.from(JSON.stringify(doc));
      await fs.promises.writeFile(file, out);
      return { size: out.length, sha256: createHash('sha256').update(out).digest('hex') };
    } catch {
      return null;
    }
  }

  /**
   * Completes the full-body spill of one part: sets `target.bodyRef = { pending: true, size }` and
   * returns the upload descriptor, or sets `target.fullBodyDropped` (reason) and returns null.
   */
  async function finishSpill(acc, target, headers) {
    const spill = acc.spill;
    if (!spill) return null;
    let result = await spillClose(spill);
    if (!result) {
      target.fullBodyDropped = spill.failed || 'write-failed';
      return null;
    }
    const ct = headers['content-type'] || '';
    if (isJson(ct) && redactPaths.length) {
      result = await maskSpillFile(spill.file, headers);
      if (!result) {
        await fs.promises.rm(spill.file, { force: true }).catch(() => {});
        target.fullBodyDropped = 'unmaskable';
        return null;
      }
    }
    target.bodyRef = { pending: true, size: result.size };
    return { part: acc.full.part, file: spill.file, size: result.size, sha256: result.sha256, contentType: ct || null };
  }

  /**
   * @param {object} [o] { keep: false = count bytes only (body not sampled), full: { eventId, part } =
   *   spill bodies beyond maxBodyBytes to a file (fullBody) }
   */
  function newAccumulator(o = {}) {
    return { chunks: [], kept: 0, size: 0, keep: o.keep !== false, full: o.full || null, spill: null };
  }
  function accumulate(acc, chunk) {
    if (chunk === undefined || chunk === null) return;
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (!acc.keep) {
      acc.size += b.length;
      return;
    }
    if (acc.full && !acc.spill && acc.size + b.length > maxBody && acc.size + b.length <= fullBodyMax) {
      // The body outgrows the inline capture: everything so far is still in `chunks`.
      acc.spill = openSpill(acc.full.eventId, acc.full.part);
      for (const c of acc.chunks) spillWrite(acc.spill, c);
    } else if (acc.full && !acc.spill && acc.size + b.length > fullBodyMax) {
      acc.full = null; // larger than fullBodyMaxBytes from the first overflowing chunk on
      acc.fullDropped = 'too-large';
    }
    acc.size += b.length;
    if (acc.spill && !acc.spill.failed) {
      if (acc.size > fullBodyMax) spillAbort(acc.spill, 'too-large');
      else spillWrite(acc.spill, b);
    }
    const room = maxBody - acc.kept;
    if (room > 0) {
      const part = b.length > room ? b.subarray(0, room) : b;
      acc.chunks.push(part);
      acc.kept += part.length;
    }
  }

  /** Metadata-only event (body not sampled): bodies omitted, sizes kept, `bodySampled: false`. */
  function omitBodies(event, reqSize, resSize) {
    delete event.request.body;
    delete event.response.body;
    event.request.bodySize = reqSize;
    event.request.truncated = false;
    event.response.bodySize = resSize;
    event.response.truncated = false;
    event.bodySampled = false;
  }

  function startHttp(reqInfo = {}) {
    const startedAt = reqInfo.ts ? new Date(reqInfo.ts).getTime() : Date.now();
    const reqHeadersRaw = lowerHeaders(reqInfo.headers);
    const event = {
      _id: uuidv7(),
      phase: 'complete',
      runId,
      serviceId,
      ts: new Date(startedAt),
      endTs: null,
      kind: reqInfo.kind || 'http',
      system: !!reqInfo.system,
      direction: reqInfo.direction || 'ingress',
      peer: reqInfo.peer || { from: 'unknown', to: serviceId },
      traceId: reqInfo.traceId || traceId(reqInfo.headers),
      spanId: uuidv7(),
      protocolId: null,
      protocolType: null,
      operationKey: null,
      routeKey: null,
      classification: 'unknown',
      decision: 'passthrough',
      decidedBy: 'policy',
      declared: false,
      decisionReason: null,
      planRevision: plan && plan.revision !== undefined ? plan.revision : (plan && plan.planRevision) ?? null,
      request: {
        method: reqInfo.method || null,
        path: reqInfo.path || null,
        query: reqInfo.query || '',
        headers: maskHeaders(requestHeadersOf(reqInfo.headers)),
        body: null,
        bodySize: 0,
        truncated: false,
        encoding: 'utf-8',
      },
      response: { status: null, headers: {}, body: null, bodySize: 0, truncated: false, encoding: 'utf-8' },
      timing: { totalMs: 0, upstreamMs: 0, simulatedDelayMs: 0 },
    };
    const parent = reqHeadersRaw['x-air-span-id'];
    if (parent) event.parentSpanId = parent;
    const replayOf = replayOfInfo(reqInfo);
    if (replayOf) event.replayOf = replayOf;
    const loadReportId = loadReportIdOf(reqInfo.headers);
    if (loadReportId) event.load = { reportId: loadReportId };
    const httpInfo = httpField(reqInfo.httpVersion);
    if (httpInfo) event.http = httpInfo;
    const tlsInfo = tlsField(reqInfo.tls);
    if (tlsInfo) event.tls = tlsInfo;
    const listenerInfo = listenerField(reqInfo.listener, event.direction);
    if (listenerInfo) event.listener = listenerInfo;

    const sampled = sampleBodies();
    const reqAcc = newAccumulator({ keep: sampled, full: fullBody ? { eventId: event._id, part: 'request' } : null });
    const resAcc = newAccumulator({ keep: sampled, full: fullBody ? { eventId: event._id, part: 'response' } : null });
    let resHeadersRaw = {};
    let validation;
    let validationPromise = null;

    const rec = {
      event,
      traceId: event.traceId,
      spanId: event.spanId,
      setDecision(match = {}) {
        applyDecision(event, match);
      },
      setRequestBody(chunk) {
        accumulate(reqAcc, chunk);
      },
      setResponse(status, headers) {
        event.response.status = status;
        resHeadersRaw = lowerHeaders(headers);
        event.response.headers = maskHeaders(headers);
      },
      addResponseChunk(chunk) {
        accumulate(resAcc, chunk);
      },
      setTiming(t) {
        Object.assign(event.timing, t);
      },
      setRpcError(err) {
        event.response.rpcError = err;
      },
      setError(code, message) {
        event.error = { code, message };
      },
      /** Records the Target replica that served the request (§X5; callers only set it when replicas > 1). */
      setTarget(t) {
        const v = targetField(t);
        if (v) event.target = v;
        else delete event.target;
      },
      setTransform(list) {
        if (Array.isArray(list) && list.length) event.transform = list;
        else delete event.transform;
      },
      setValidation(v) {
        if (v && typeof v.then === 'function') validationPromise = v;
        else validation = v;
      },
      async finish() {
        if (validationPromise) validation = await settleValidation(validationPromise);
        if (validation !== undefined && validation !== null) {
          event.validation = Array.isArray(validation) ? validation : [validation];
        }
        if (!sampleLoad(event)) {
          // §X4: dropped load-mode event: no bodies, spill files removed; metrics still see the event.
          for (const acc of [reqAcc, resAcc]) {
            if (!acc.spill) continue;
            spillAbort(acc.spill, 'load-sampled');
            await spillClose(acc.spill);
          }
          omitBodies(event, reqAcc.size, resAcc.size);
          markLoadDropped(event);
          const end = Date.now();
          event.endTs = new Date(end);
          if (!event.timing.totalMs) event.timing.totalMs = Math.max(0, end - startedAt);
          return event;
        }
        if (sampled) {
          Object.assign(event.request, bodyOf(reqAcc.chunks, reqAcc.size, reqHeadersRaw));
          Object.assign(event.response, bodyOf(resAcc.chunks, resAcc.size, resHeadersRaw));
          const uploads = [];
          for (const [acc, target, headers] of [
            [reqAcc, event.request, reqHeadersRaw],
            [resAcc, event.response, resHeadersRaw],
          ]) {
            if (acc.fullDropped) target.fullBodyDropped = acc.fullDropped;
            const d = await finishSpill(acc, target, headers);
            if (d) uploads.push(d);
          }
          if (uploads.length) {
            Object.defineProperty(event, FULL_BODIES, { value: uploads, enumerable: false, configurable: true, writable: true });
          }
        } else {
          omitBodies(event, reqAcc.size, resAcc.size);
        }
        const end = Date.now();
        event.endTs = new Date(end);
        if (!event.timing.totalMs) event.timing.totalMs = Math.max(0, end - startedAt);
        return event;
      },
    };
    return rec;
  }

  function tcpOpen(info = {}) {
    const startedAt = Date.now();
    const base = {
      _id: uuidv7(),
      phase: 'open',
      runId,
      serviceId,
      ts: new Date(startedAt),
      endTs: null,
      kind: 'tcp',
      system: false,
      direction: info.direction || 'ingress',
      peer: info.peer || { from: 'unknown', to: serviceId },
      traceId: uuidv7(),
      spanId: uuidv7(),
      protocolId: info.protocolId ?? null,
      protocolType: info.protocolType ?? 'tcp',
      operationKey: info.operationKey ?? null,
      routeKey: info.routeKey ?? null,
      classification: info.classification || 'unchanged',
      decision: info.decision || 'passthrough',
      decidedBy: info.decidedBy || 'policy',
      declared: !!info.declared,
      decisionReason: info.reason ?? null,
      planRevision: plan && plan.revision !== undefined ? plan.revision : (plan && plan.planRevision) ?? null,
      request: { method: null, path: null, query: '', headers: {}, body: null, bodySize: 0, truncated: false, encoding: 'utf-8' },
      response: { status: null, headers: {}, body: null, bodySize: 0, truncated: false, encoding: 'utf-8' },
      tcp: { bytesIn: 0, bytesOut: 0, durationMs: 0, closeReason: null },
      timing: { totalMs: 0, upstreamMs: 0, simulatedDelayMs: 0 },
    };
    // M4 §V/§X7: connections of TLS listeners (passthrough relay, failed handshakes) carry `tls`.
    const tlsInit = tlsField(info.tls);
    if (tlsInit) base.tls = tlsInit;
    const decoderName = typeof info.decoder === 'string' && info.decoder ? info.decoder : null;
    // §X11: raw payload capture per direction (first `max` bytes + chunk timestamps), spilled to files.
    const pay = info.payload && info.payload.enabled
      ? {
          max: Number.isInteger(info.payload.max) && info.payload.max > 0
            ? Math.min(info.payload.max, TCP_PAYLOAD_LIMIT)
            : DEFAULT_TCP_PAYLOAD,
          dirs: { in: null, out: null },
          truncated: false,
        }
      : null;
    return {
      event: base,
      /** Decoder name of the listener (M4 §X2), or null. */
      decoder: decoderName,
      /** Number of tcp-message events built for this connection (capture.tcpMessage). */
      messages: 0,
      /** True when payload capture is on for this connection. */
      payloadEnabled: !!pay,
      /** Records bytes of one direction ('in' = client to server, 'out' = server to client). */
      payloadAdd(dir, buf) {
        if (!pay || !buf || !buf.length || (dir !== 'in' && dir !== 'out')) return;
        let d = pay.dirs[dir];
        if (!d) {
          d = pay.dirs[dir] = { spill: openSpill(base._id, dir === 'in' ? 'tcp-in' : 'tcp-out'), chunks: [], size: 0 };
        }
        const room = pay.max - d.size;
        if (buf.length > room) pay.truncated = true;
        if (room <= 0) return;
        const part = buf.length > room ? buf.subarray(0, room) : buf;
        d.chunks.push({ offset: d.size, length: part.length, ts: new Date().toISOString() });
        d.size += part.length;
        spillWrite(d.spill, part);
      },
      /** Closes the payload spill files; sets event.tcp.payload and the full-body upload descriptors. */
      async finishPayload() {
        if (!pay) return;
        const uploads = [];
        const out = { truncated: pay.truncated };
        for (const dir of ['in', 'out']) {
          const d = pay.dirs[dir];
          if (!d) continue;
          const r = await spillClose(d.spill);
          if (!r || r.size === 0) {
            if (!r) out[`${dir}Dropped`] = d.spill.failed || 'write-failed';
            continue;
          }
          out[dir] = { pending: true, size: r.size };
          uploads.push({ part: dir === 'in' ? 'tcp-in' : 'tcp-out', file: d.spill.file, size: r.size, sha256: r.sha256, chunks: d.chunks });
        }
        base.tcp.payload = out;
        if (uploads.length) {
          Object.defineProperty(base, FULL_BODIES, { value: uploads, enumerable: false, configurable: true, writable: true });
        }
      },
      /** Event to enqueue when the connection opens (phase 'open'). */
      opened() {
        return { ...base, tcp: { ...base.tcp }, ...(base.tls ? { tls: { ...base.tls } } : {}) };
      },
      /** Sets / updates the `tls` field (M4 §V; e.g. the version once the ServerHello was seen). Null removes it. */
      setTls(t) {
        const v = tlsField(t);
        if (v) base.tls = v;
        else delete base.tls;
      },
      addBytes(bytesIn = 0, bytesOut = 0) {
        base.tcp.bytesIn += bytesIn;
        base.tcp.bytesOut += bytesOut;
      },
      setError(code, message) {
        base.error = { code, message };
      },
      /** Records the Target replica of the connection (§X5; callers only set it when replicas > 1). */
      setTarget(t) {
        const v = targetField(t);
        if (v) base.target = v;
        else delete base.target;
      },
      /**
       * Records the decoder outcome on the connection event (M4 §V):
       * `tcp.decoder = { name, status: 'ok'|'fallback'|'capped', messages, error? }`.
       */
      setDecoder(d = {}) {
        const out = {
          name: d.name ?? decoderName,
          status: d.status === 'fallback' || d.status === 'capped' ? d.status : 'ok',
          messages: Number.isInteger(d.messages) ? d.messages : this.messages,
        };
        if (d.error) out.error = String(d.error);
        base.tcp.decoder = out;
      },
      /** Final event (phase 'closed', same _id so the store can upsert). */
      close(closeReason = 'end', totals = {}) {
        const end = Date.now();
        if (totals.bytesIn !== undefined) base.tcp.bytesIn = totals.bytesIn;
        if (totals.bytesOut !== undefined) base.tcp.bytesOut = totals.bytesOut;
        base.phase = 'closed';
        base.endTs = new Date(end);
        base.tcp.durationMs = Math.max(0, end - startedAt);
        base.tcp.closeReason = closeReason;
        base.timing.totalMs = base.tcp.durationMs;
        return base;
      },
    };
  }

  /**
   * Builds one `tcp-message` event (M4 §V) for a decoded message of a tcp connection: common fields of the
   * connection (direction, peer, traceId), `tcpMessage { connectionEventId, seq, direction, command, summary,
   * document?, rows?, error? }`; the document is redacted with the `capture.redact` paths.
   * @param {object} rec Connection record returned by tcpOpen.
   * @param {object} msg Decoder message `{ dir, command, summary, document?, rows?, error? }`.
   * @param {{ ts?: Date|number|string, endTs?: Date|number|string }} [timing] Request start / completion time.
   * @returns {object} The event (phase 'complete').
   */
  function tcpMessage(rec, msg = {}, timing = {}) {
    const conn = rec.event;
    rec.messages = (rec.messages || 0) + 1;
    const now = Date.now();
    const endMs = timing.endTs !== undefined && timing.endTs !== null ? new Date(timing.endTs).getTime() : now;
    let startMs = timing.ts !== undefined && timing.ts !== null ? new Date(timing.ts).getTime() : endMs;
    if (!Number.isFinite(startMs) || startMs > endMs) startMs = endMs;
    let summary = String(msg.summary ?? '');
    if (summary.length > TCP_SUMMARY_MAX) summary = `${summary.slice(0, TCP_SUMMARY_MAX - 1)}…`;
    const tm = {
      connectionEventId: conn._id,
      seq: rec.messages,
      direction: msg.dir === 'out' ? 'out' : 'in',
      command: String(msg.command ?? 'unknown'),
      summary,
    };
    if (msg.document !== undefined) tm.document = redactDecodedDocument(msg.document, redactPaths, rec.decoder ?? null);
    if (msg.rows !== undefined && msg.rows !== null) tm.rows = msg.rows;
    if (msg.error !== undefined && msg.error !== null) tm.error = msg.error;
    return {
      _id: uuidv7(),
      phase: 'complete',
      runId,
      serviceId,
      ts: new Date(startMs),
      endTs: new Date(endMs),
      kind: 'tcp-message',
      system: false,
      direction: conn.direction,
      peer: { ...conn.peer },
      traceId: conn.traceId,
      spanId: uuidv7(),
      parentSpanId: conn.spanId,
      protocolId: conn.protocolId ?? null,
      protocolType: conn.protocolType ?? 'tcp',
      operationKey: null,
      routeKey: null,
      classification: conn.classification || 'unchanged',
      decision: 'passthrough',
      decidedBy: conn.decidedBy || 'policy',
      declared: !!conn.declared,
      decisionReason: null,
      planRevision: conn.planRevision ?? null,
      request: { method: null, path: null, query: '', headers: {}, body: null, bodySize: 0, truncated: false, encoding: 'utf-8' },
      response: { status: null, headers: {}, body: null, bodySize: 0, truncated: false, encoding: 'utf-8' },
      tcpMessage: tm,
      timing: { totalMs: Math.max(0, endMs - startMs), upstreamMs: 0, simulatedDelayMs: 0 },
      ...(conn.target ? { target: { ...conn.target } } : {}),
    };
  }

  const planRevision = () => (plan && plan.revision !== undefined ? plan.revision : (plan && plan.planRevision) ?? null);

  /** Common skeleton of a non-HTTP traffic event (jsonrpc, jsonrpc-batch, ws-message, ws-connection). */
  function newEvent(kind, phase, info, startedAt) {
    const req = info.request || {};
    const event = {
      _id: info._id || uuidv7(),
      phase,
      runId,
      serviceId,
      ts: new Date(startedAt),
      endTs: null,
      kind,
      system: false,
      direction: info.direction || 'ingress',
      peer: info.peer || { from: 'unknown', to: serviceId },
      traceId: info.traceId || traceId(req.headers),
      spanId: uuidv7(),
      protocolId: null,
      protocolType: null,
      operationKey: null,
      routeKey: null,
      classification: 'unknown',
      decision: 'passthrough',
      decidedBy: 'policy',
      declared: false,
      decisionReason: null,
      planRevision: planRevision(),
      request: {
        method: req.method || null,
        path: req.path || null,
        query: req.query || '',
        headers: maskHeaders(requestHeadersOf(req.headers)),
        body: null,
        bodySize: 0,
        truncated: false,
        encoding: 'utf-8',
      },
      response: { status: null, headers: {}, body: null, bodySize: 0, truncated: false, encoding: 'utf-8' },
      timing: { totalMs: 0, upstreamMs: 0, simulatedDelayMs: 0 },
    };
    const parent = lowerHeaders(req.headers)['x-air-span-id'];
    if (parent) event.parentSpanId = parent;
    const replayOf = replayOfInfo(info);
    if (replayOf) event.replayOf = replayOf;
    const loadReportId = loadReportIdOf(req.headers);
    if (loadReportId) event.load = { reportId: loadReportId };
    const httpInfo = httpField(info.httpVersion);
    if (httpInfo) event.http = httpInfo;
    const tlsInfo = tlsField(info.tls);
    if (tlsInfo) event.tls = tlsInfo;
    const listenerInfo = listenerField(info.listener, event.direction);
    if (listenerInfo) event.listener = listenerInfo;
    return event;
  }

  /**
   * Converts a body given as Buffer, string or JSON value to bytes plus the content type used
   * for redaction: JSON values and JSON text are 'application/json', other UTF-8 text
   * 'text/plain', anything else binary (base64).
   */
  function valueBody(v) {
    if (v === undefined) return null;
    let buf;
    let text = null;
    if (Buffer.isBuffer(v) || v instanceof Uint8Array) {
      buf = Buffer.isBuffer(v) ? v : Buffer.from(v);
      if (!isUtf8(buf)) return { buf, ct: 'application/octet-stream' };
      text = buf.toString('utf8');
    } else if (typeof v === 'string') {
      text = v;
      buf = Buffer.from(v);
    } else {
      const json = JSON.stringify(v);
      return { buf: Buffer.from(json === undefined ? 'null' : json), ct: 'application/json' };
    }
    let ct = 'text/plain';
    try {
      JSON.parse(text);
      ct = 'application/json';
    } catch {
      // Unparsable text that looks like JSON is redacted as a JSON prefix (or dropped).
      const t = text.trimStart();
      if (t.startsWith('{') || t.startsWith('[')) ct = 'application/json';
    }
    return { buf, ct };
  }

  function bodyHolder() {
    let acc = newAccumulator();
    let ct = '';
    return {
      set(v) {
        acc = newAccumulator();
        const b = valueBody(v);
        ct = b ? b.ct : '';
        if (b) accumulate(acc, b.buf);
      },
      fields() {
        return bodyOf(acc.chunks, acc.size, { 'content-type': ct });
      },
    };
  }

  /**
   * Starts a message-level event: kind 'jsonrpc' | 'jsonrpc-batch' | 'ws-message' (phase 'complete').
   * Bodies are masked and truncated like startHttp bodies.
   * @param {object} info { kind, direction, peer, traceId?, batchId?, connectionId?, replayOf? (§X3),
   *   httpVersion? (§X6), tls? (§X7), listener? ({ port }, ingress only),
   *   target? ({ replica, host }, §X5), request: { method?, path?, query?, headers?, body?, rpcId?, wsDirection?,
   *   wsMessage? } }
   * @returns {object} { event, traceId, spanId, setDecision, setValidation, setError, setTarget, setTiming, setTransform,
   *   setRequestBody, setResponse, finish } - finish() returns the event (a Promise of it while an
   *   asynchronous validation set through setValidation is pending).
   */
  function startEvent(info = {}) {
    const startedAt = info.ts ? new Date(info.ts).getTime() : Date.now();
    const req = info.request || {};
    const event = newEvent(info.kind || 'jsonrpc', 'complete', info, startedAt);
    if (info.batchId !== undefined && info.batchId !== null) event.batchId = info.batchId;
    if (info.connectionId !== undefined && info.connectionId !== null) event.connectionId = info.connectionId;
    if (req.rpcId !== undefined) event.request.rpcId = req.rpcId;
    if (req.wsDirection !== undefined) event.request.wsDirection = req.wsDirection;
    if (req.wsMessage !== undefined) event.request.wsMessage = req.wsMessage;
    const target = targetField(info.target);
    if (target) event.target = target;

    const sampled = sampleBodies();
    const reqBody = bodyHolder();
    const resBody = bodyHolder();
    if (req.body !== undefined) reqBody.set(req.body);
    let validation;
    let validationPromise = null;

    const complete = () => {
      if (validation !== undefined && validation !== null) {
        event.validation = Array.isArray(validation) ? validation : [validation];
      }
      const reqFields = reqBody.fields();
      const resFields = resBody.fields();
      Object.assign(event.request, reqFields);
      Object.assign(event.response, resFields);
      if (!sampled) omitBodies(event, reqFields.bodySize, resFields.bodySize);
      // §X4: load-mode message events are sampled like HTTP events.
      if (!sampleLoad(event)) {
        omitBodies(event, reqFields.bodySize, resFields.bodySize);
        markLoadDropped(event);
      }
      const end = Date.now();
      event.endTs = new Date(end);
      if (!event.timing.totalMs) event.timing.totalMs = Math.max(0, end - startedAt);
      return event;
    };

    return {
      event,
      traceId: event.traceId,
      spanId: event.spanId,
      setDecision(match = {}) {
        applyDecision(event, match);
      },
      setValidation(v) {
        if (v && typeof v.then === 'function') validationPromise = v;
        else validation = v;
      },
      setError(code, message) {
        event.error = { code, message };
      },
      setTarget(t) {
        const v = targetField(t);
        if (v) event.target = v;
        else delete event.target;
      },
      setTiming(t) {
        Object.assign(event.timing, t);
      },
      setTransform(list) {
        if (Array.isArray(list) && list.length) event.transform = list;
        else delete event.transform;
      },
      setRequestBody(v) {
        reqBody.set(v);
      },
      setResponse(res = {}) {
        if (res.status !== undefined) event.response.status = res.status;
        if (res.headers !== undefined) event.response.headers = maskHeaders(res.headers);
        if (res.body !== undefined) resBody.set(res.body);
        if (res.rpcError !== undefined) event.response.rpcError = res.rpcError;
      },
      finish() {
        if (!validationPromise) return complete();
        const pending = validationPromise;
        validationPromise = null;
        return settleValidation(pending).then((v) => {
          validation = v;
          return complete();
        });
      },
    };
  }

  /**
   * Starts a WebSocket connection event (kind 'ws-connection'). The 'open' and 'closed' events
   * share _id = connectionId so the store upserts them (like tcpOpen).
   * @param {object} info { direction, peer, traceId?, connectionId?, subprotocol?, tls? (§X7), listener? ({ port }),
   *   request: { method?, path, query?, headers } }
   * @returns {object} { connectionId, traceId, event, setDecision, setSubprotocol, setResponse, setError,
   *   openEvent(), closedEvent({ closeCode, closeReason, messagesIn, messagesOut, error? }) }
   */
  function openConnection(info = {}) {
    const startedAt = info.ts ? new Date(info.ts).getTime() : Date.now();
    const connectionId = info.connectionId || uuidv7();
    const req = info.request || {};
    const event = newEvent('ws-connection', 'open', { ...info, _id: connectionId, request: { method: 'GET', ...req } }, startedAt);
    event.decision = 'bypass';
    event.connectionId = connectionId;
    event.ws = { subprotocol: info.subprotocol ?? null, closeCode: null, closeReason: null, messagesIn: 0, messagesOut: 0 };

    const snapshot = () => ({
      ...event,
      request: { ...event.request, headers: { ...event.request.headers } },
      response: { ...event.response, headers: { ...event.response.headers } },
      timing: { ...event.timing },
      ws: { ...event.ws },
    });

    return {
      connectionId,
      traceId: event.traceId,
      spanId: event.spanId,
      event,
      setDecision(match = {}) {
        applyDecision(event, match);
      },
      setSubprotocol(p) {
        event.ws.subprotocol = p ?? null;
      },
      /** Handshake response (101, or the reject status). */
      setResponse(status, headers) {
        event.response.status = status ?? null;
        if (headers !== undefined) event.response.headers = maskHeaders(headers);
      },
      setError(code, message) {
        event.error = { code, message };
      },
      /** Records the Target replica of the connection (§X5; callers only set it when replicas > 1). */
      setTarget(t) {
        const v = targetField(t);
        if (v) event.target = v;
        else delete event.target;
      },
      /** Event to enqueue when the connection opens (phase 'open'). */
      openEvent() {
        event.phase = 'open';
        return snapshot();
      },
      /** Final event (phase 'closed', same _id). */
      closedEvent(c = {}) {
        const end = Date.now();
        event.phase = 'closed';
        event.endTs = new Date(end);
        event.timing.totalMs = Math.max(0, end - startedAt);
        if (c.closeCode !== undefined) event.ws.closeCode = c.closeCode;
        if (c.closeReason !== undefined) event.ws.closeReason = c.closeReason;
        if (c.messagesIn !== undefined) event.ws.messagesIn = c.messagesIn;
        if (c.messagesOut !== undefined) event.ws.messagesOut = c.messagesOut;
        if (c.error) {
          event.error = typeof c.error === 'object' ? { code: c.error.code ?? 'ws-error', message: c.error.message ?? '' } : { code: 'ws-error', message: String(c.error) };
        }
        return snapshot();
      },
    };
  }

  /**
   * Closed `kind: 'tcp'` event of a failed TLS handshake on a proxy TLS listener (M4 §V/§X7, §K2 D):
   * `error.code 'tls-handshake-failed'`, `error.message` from tlsHandshakeErrorMessage(), `tls { sni, version: null,
   * mode }`, `tcp.closeReason 'tls-handshake-failed'`.
   * @param {{ direction?: string, peer?: object, tls?: object, error?: Error|object, bytesIn?: number }} info
   * @returns {object} The event (phase 'closed').
   */
  function tlsHandshakeFailed(info = {}) {
    const rec = tcpOpen({ direction: info.direction, peer: info.peer, tls: { mode: 'terminate', ...(info.tls || {}) } });
    rec.setError(TLS_HANDSHAKE_FAILED, tlsHandshakeErrorMessage(info.error));
    return rec.close(TLS_HANDSHAKE_FAILED, { bytesIn: info.bytesIn ?? 0, bytesOut: 0 });
  }

  return { startHttp, tcpOpen, tcpMessage, startEvent, openConnection, peerOf, traceId, maskHeaders, tlsHandshakeFailed };
}
