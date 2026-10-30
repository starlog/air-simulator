// Ingress listener: receives traffic addressed to the module and applies plan decisions.
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { Writable } from 'node:stream';
import { createCapture, REPLAY_HEADER } from './capture.js';
import { createMatcher } from './matcher.js';
import { synthesize, synthesizeRpc, rejectResponse, delayFor, faultFor } from './synth.js';
import { createStatefulStore } from './stateful.js';
import { transformValue, fillFailed } from './transform.js';
import { sampleValue } from '@airsim/shared/sample';
import { handleJsonRpc } from './jsonrpc.js';
import { handleWsUpgrade } from './ws.js';
import { isConnectError, targetPoolOf, withTargetFailover } from './targets.js';
import { startTlsPassthrough } from './tcp.js';
import { createTlsTerminator, emitTlsHandshakeFailure, tlsInfoOfRequest, tlsStoreOf } from './tls.js';

const DEFAULT_UPSTREAM_TIMEOUT_MS = 30000;
const DEFAULT_MAX_BODY = 65536;
const MAX_SIMULATE_BODY = 10 * 1024 * 1024;
const MAX_UPGRADE_HEAD = 64 * 1024;
/** Largest Target response an 'adapt' exchange buffers for conversion (§X4). */
const MAX_ADAPT_BODY = 10 * 1024 * 1024;
const SWAP_RETRY_AFTER_S = 2;
const NO_BODY_STATUS = new Set([204, 304]);
const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'DELETE', 'TRACE']);

/** Hop-by-hop headers never forwarded between connections. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade']);

// ── Shared helpers (also used by egress.js) ──────────────────────────────────

/** Resolves a dependency that may be a getter (or a liveRef) or a plain value. */
export function current(ref) {
  return typeof ref === 'function' ? ref() : ref;
}

/** Splits a request URL into its path and query string (without '?'). */
export function splitUrl(url) {
  const s = String(url || '/');
  const hash = s.indexOf('#');
  const noHash = hash >= 0 ? s.slice(0, hash) : s;
  const q = noHash.indexOf('?');
  if (q < 0) return { path: noHash || '/', query: '' };
  return { path: noHash.slice(0, q) || '/', query: noHash.slice(q + 1) };
}

/** Parses a query string into an object (repeated keys become arrays). */
export function parseQuery(query) {
  const out = {};
  if (!query) return out;
  for (const [k, v] of new URLSearchParams(query)) {
    if (Object.prototype.hasOwnProperty.call(out, k)) {
      out[k] = Array.isArray(out[k]) ? [...out[k], v] : [out[k], v];
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** Bounded copy of a body stream (validation tee). */
export function createTee(limit) {
  const max = Math.max(0, Number(limit) || 0);
  return {
    chunks: [],
    kept: 0,
    size: 0,
    add(chunk) {
      if (chunk === undefined || chunk === null) return;
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      this.size += b.length;
      const room = max - this.kept;
      if (room > 0) {
        const part = b.length > room ? b.subarray(0, room) : b;
        this.chunks.push(part);
        this.kept += part.length;
      }
    },
    buffer() {
      return this.chunks.length ? Buffer.concat(this.chunks) : Buffer.alloc(0);
    },
    get truncated() {
      return this.size > this.kept;
    },
  };
}

/** Header names listed in a Connection header (also hop-by-hop). */
function connectionTokens(headers) {
  const v = headers && headers.connection;
  if (!v) return [];
  return String(Array.isArray(v) ? v.join(',') : v)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Headers to send upstream: request headers without hop-by-hop headers, x-air-decision and the
 * replay marker x-air-replay-of (§X3), plus `extra` (e.g. x-air-trace-id).
 */
export function upstreamRequestHeaders(headers, extra = {}) {
  const drop = new Set(connectionTokens(headers));
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const l = k.toLowerCase();
    if (HOP_BY_HOP.has(l) || drop.has(l) || l === 'x-air-decision' || l === REPLAY_HEADER || v === undefined) continue;
    // §X6: HTTP/2 pseudo-headers never travel as headers; :authority becomes host below.
    if (l.startsWith(':') || l === 'http2-settings') continue;
    if (Object.prototype.hasOwnProperty.call(extra, l)) continue;
    out[l] = v;
  }
  const authority = headers?.[':authority'];
  if (out.host === undefined && authority !== undefined && authority !== null && authority !== '') out.host = authority;
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null) out[k.toLowerCase()] = v;
  return out;
}

/** Headers to send back to the client: upstream headers without hop-by-hop and framing headers. */
export function downstreamResponseHeaders(headers) {
  const drop = new Set(connectionTokens(headers));
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const l = k.toLowerCase();
    // transfer-encoding is re-applied by node's ServerResponse when needed; HTTP/2 pseudo-headers (:status)
    // of an h2c upstream response are not response headers (§K2 C).
    if (HOP_BY_HOP.has(l) || drop.has(l) || l === 'transfer-encoding' || l.startsWith(':') || v === undefined) continue;
    out[l] = v;
  }
  return out;
}

// ── HTTP/2 (h2c) — docs/m4-contracts.md §X6, spike results §K2 ─────────────────

/** HTTP/2 connection preface a prior-knowledge h2c client sends first. */
export const H2_PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'latin1');
/** A connection that sends nothing decidable within this time is closed. */
const SNIFF_TIMEOUT_MS = 10000;
/** Idle h2c upstream sessions are closed after this time. */
const H2_SESSION_IDLE_MS = 60000;
/** Request headers never sent on an HTTP/2 upstream request (connection-specific, §K2 C). */
const H2_REQUEST_DROP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'host',
  'http2-settings',
]);

/**
 * Header block of an h2c upstream request (§K2 C): hop-by-hop / connection-specific headers and pseudo-headers
 * removed, `:method`, `:path`, `:scheme` and `:authority` (`:authority` → `host` → `fallbackAuthority`) set.
 * @param {object} headers Upstream request headers (e.g. upstreamRequestHeaders() output).
 * @param {{ method: string, path: string, fallbackAuthority?: string }} o
 * @returns {object}
 */
export function h2RequestHeaders(headers, o) {
  const drop = new Set(connectionTokens(headers));
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const l = k.toLowerCase();
    if (v === undefined || v === null || l.startsWith(':') || H2_REQUEST_DROP.has(l) || drop.has(l)) continue;
    out[l] = v;
  }
  const authority = headers?.[':authority'] ?? headers?.host ?? o.fallbackAuthority;
  out[':method'] = o.method;
  out[':path'] = o.path || '/';
  out[':scheme'] = 'http';
  if (authority !== undefined && authority !== null && authority !== '') out[':authority'] = String(authority);
  return out;
}

const hostPort = (host, port) => `${String(host).includes(':') ? `[${host}]` : host}:${port}`;

/**
 * h2c upstream sessions: one `http2.connect` session per Target host:port, reused by every request (§K2 C).
 * @returns {{ get: (host: string, port: number) => import('node:http2').ClientHttp2Session, close: () => void,
 *   readonly size: number }}
 */
export function createH2SessionPool() {
  const sessions = new Map();
  return {
    get(host, port) {
      const key = hostPort(host, port);
      const existing = sessions.get(key);
      if (existing && !existing.closed && !existing.destroyed) return existing;
      const session = http2.connect(`http://${key}`);
      const drop = () => {
        if (sessions.get(key) === session) sessions.delete(key);
      };
      // Connection errors reach the streams of the session (h2UpstreamError); the session itself is dropped.
      session.on('error', drop);
      session.on('close', drop);
      session.on('goaway', drop);
      session.setTimeout(H2_SESSION_IDLE_MS, () => session.close());
      sessions.set(key, session);
      return session;
    },
    close() {
      for (const s of sessions.values()) s.destroy();
      sessions.clear();
    },
    get size() {
      return sessions.size;
    },
  };
}

/** Error of an h2c upstream stream: a stream cancelled because its session failed carries the session error. */
function h2UpstreamError(err) {
  if (err && err.code === 'ERR_HTTP2_STREAM_CANCEL' && err.cause) return err.cause;
  return err;
}

/**
 * An h2c upstream request shaped like http.ClientRequest for forwardHttp/requestUpstream: a Writable (request
 * body), events 'response' (a response object with statusCode, headers without pseudo-headers and the readable
 * body), 'error' and 'socket' (`{ connecting: false }` once the session is connected), `destroy(err)`.
 */
class H2UpstreamRequest extends Writable {
  constructor(pool, o) {
    super({ autoDestroy: false });
    this.reusedSocket = false;
    this.stream = null;
    let session;
    try {
      session = pool.get(o.host, o.port);
      this.stream = session.request(
        h2RequestHeaders(o.headers, { method: o.method, path: o.path, fallbackAuthority: hostPort(o.host, o.port) }),
      );
    } catch (err) {
      process.nextTick(() => this.destroy(err));
      return;
    }
    const stream = this.stream;
    let responded = false;
    stream.on('response', (h) => {
      responded = true;
      const headers = {};
      for (const [k, v] of Object.entries(h)) if (!k.startsWith(':')) headers[k] = v;
      // The stream itself is the response body (data / end / error / aborted / pipe).
      stream.statusCode = Number(h[':status']);
      stream.statusMessage = undefined;
      stream.httpVersion = '2.0';
      stream.headers = headers;
      this.emit('response', stream);
    });
    stream.on('error', (err) => {
      if (!this.destroyed) this.destroy(h2UpstreamError(err));
    });
    stream.on('close', () => {
      if (!responded && !this.destroyed) {
        this.destroy(Object.assign(new Error(`upstream closed the HTTP/2 stream (code ${stream.rstCode})`), { code: 'ECONNRESET' }));
      }
    });
    const connected = () => {
      if (!this.destroyed) this.emit('socket', { connecting: false });
    };
    if (session.connecting) session.once('connect', connected);
    else process.nextTick(connected);
  }

  _write(chunk, encoding, cb) {
    if (!this.stream || this.stream.destroyed) {
      cb();
      return;
    }
    this.stream.write(chunk, encoding, () => cb());
  }

  _final(cb) {
    if (this.stream && !this.stream.destroyed) this.stream.end();
    cb();
  }

  _destroy(err, cb) {
    if (this.stream && !this.stream.destroyed) this.stream.destroy();
    cb(err);
  }
}

/**
 * Starts one upstream request: h2c through `h2` (a createH2SessionPool) when set, else node:http.
 * The result behaves like http.ClientRequest ('response', 'error', write/end, destroy).
 * @param {object|null} h2 h2c session pool or null.
 * @param {{ host: string, port: number, method: string, path: string, headers: object, agent?: http.Agent }} o
 */
export function startUpstreamRequest(h2, o) {
  if (h2) return new H2UpstreamRequest(h2, o);
  return http.request({ host: o.host, port: o.port, method: o.method, path: o.path, headers: o.headers, agent: o.agent, setHost: false });
}

/**
 * Port of the ingress listener that accepted a connection (event `listener`, §X3 replay): the plan port, else the
 * bound port (plan port 0 in tests), else the socket's local port.
 * @param {{ port?: number, boundPort?: number }} listener
 * @param {object} [socket] Request socket (HTTP/2 compat sockets proxy localPort too).
 * @returns {number|null}
 */
export function listenerPortOf(listener, socket) {
  const valid = (p) => Number.isInteger(p) && p > 0 && p < 65536;
  if (valid(listener?.port)) return listener.port;
  if (valid(listener?.boundPort)) return listener.boundPort;
  try {
    const p = socket?.localPort;
    return valid(p) ? p : null;
  } catch {
    return null;
  }
}

/** Event `listener` info of a request on an ingress listener (capture.listenerField input), or undefined. */
function listenerInfoOf(listener, socket) {
  const port = listenerPortOf(listener, socket);
  return port ? { port } : undefined;
}

/** Whether a response object answers an HTTP/2 request (compat API). */
function isHttp2Response(res) {
  return res instanceof http2.Http2ServerResponse;
}

/** res.writeHead with a status message only for HTTP/1.x clients (HTTP/2 has none). */
function writeHeadTo(res, status, message, headers) {
  if (typeof message === 'string' && !isHttp2Response(res)) res.writeHead(status, message, headers);
  else res.writeHead(status, headers);
}

/**
 * A listener that accepts HTTP/1.1 and HTTP/2 prior knowledge on the same port (§X6, §K2 B): bytes are buffered while
 * they match the 24-byte preface; on a mismatch or the full preface the socket goes to `h1` (with resume(), see
 * RESULTS H13) or `h2` through emit('connection').
 * @param {{ h1: http.Server, h2: import('node:http2').Http2Server, sockets?: Set<net.Socket>, timeoutMs?: number }} o
 *   sockets: every accepted raw socket is kept here while open (closed by the listener's close()).
 * @returns {net.Server}
 */
export function createSniffingServer(o) {
  const timeoutMs = o.timeoutMs ?? SNIFF_TIMEOUT_MS;
  // Same socket options as http.Server (half-open handled by node:http, keep-alive, no Nagle).
  return net.createServer({ allowHalfOpen: true, noDelay: true, keepAlive: true }, (sock) => {
    if (o.sockets) {
      o.sockets.add(sock);
      sock.once('close', () => o.sockets.delete(sock));
    }
    let buf = Buffer.alloc(0);
    let decided = false;
    const timer = setTimeout(() => sock.destroy(), timeoutMs);
    timer.unref?.();
    const undecided = () => {
      if (!decided) sock.destroy();
    };
    const onError = () => {};
    const onData = (chunk) => {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const n = Math.min(buf.length, H2_PREFACE.length);
      const prefix = buf.subarray(0, n).equals(H2_PREFACE.subarray(0, n));
      if (prefix && buf.length < H2_PREFACE.length) return; // still undecided
      decided = true;
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('end', undecided);
      sock.removeListener('error', onError);
      sock.pause();
      sock.unshift(buf);
      if (prefix) {
        sock.allowHalfOpen = false;
        o.h2.emit('connection', sock);
      } else {
        o.h1.emit('connection', sock);
        // node:http reads the handle directly (parser.consume): the unshifted bytes only reach the parser once the
        // stream flows again.
        sock.resume();
      }
    };
    sock.on('data', onData);
    sock.on('end', undecided);
    sock.on('error', onError);
  });
}

/** Upstream timeout (ms) from the plan: policies.upstreamTimeout or proxy.upstreamTimeout. */
export function upstreamTimeoutOf(plan) {
  const candidates = [plan?.policies?.upstreamTimeout, plan?.proxy?.upstreamTimeout];
  for (const c of candidates) {
    const n = Number(c);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return DEFAULT_UPSTREAM_TIMEOUT_MS;
}

/** Capture body limit of the plan. */
export function maxBodyOf(plan) {
  const n = plan?.capture?.maxBodyBytes;
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_MAX_BODY;
}

/** Response header carrying the id of the event recorded for a replayed request (§X3). */
export const EVENT_ID_HEADER = 'x-air-event-id';

const plainAddress = (a) => {
  const s = String(a || '');
  return s.toLowerCase().startsWith('::ffff:') ? s.slice(7) : s;
};

/**
 * The event id a request replays (§X3 header x-air-replay-of), or null. The marker is trusted only on
 * connections the proxy opened to itself (remote address = local address: replay.js binds the replay
 * request to the listener address), so clients cannot tag their own traffic as replays.
 * @param {import('node:http').IncomingMessage} req
 * @returns {string|null}
 */
export function trustedReplayOf(req) {
  const raw = req?.headers?.[REPLAY_HEADER];
  if (raw === undefined || raw === null) return null;
  const v = (Array.isArray(raw) ? String(raw[0] ?? '') : String(raw)).trim();
  if (!v) return null;
  const sock = req.socket;
  if (!sock || !sock.remoteAddress || plainAddress(sock.remoteAddress) !== plainAddress(sock.localAddress)) return null;
  return v;
}

/** Whether responses carry the x-air-decision header. */
export function decisionHeaderEnabled(plan) {
  return plan?.policies?.decisionHeader !== false && plan?.proxy?.decisionHeader !== false;
}

/** Hands the finished event to the ingest queue and metrics. Never throws. */
export async function completeExchange(deps, rec) {
  try {
    const event = await rec.finish();
    try {
      deps.ingest?.enqueue?.(event);
    } catch {
      // ingest must never break traffic
    }
    try {
      deps.metrics?.record?.(event);
    } catch {
      // ignore
    }
    return event;
  } catch {
    return null;
  }
}

/** Sends a JSON error produced by the proxy itself. */
export function sendProxyError(req, res, rec, status, code, message, extraHeaders = {}) {
  rec.setError(code, message);
  const body = Buffer.from(JSON.stringify({ error: code, message }));
  const headers = { 'content-type': 'application/json', 'content-length': body.length, ...extraHeaders };
  rec.setResponse(status, headers);
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (req.method !== 'HEAD') rec.addResponseChunk(body);
  try {
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch {
    res.destroy();
  }
}

/** Sends a locally produced response ({ status, headers, body: Buffer|undefined }). */
/** 400 body for a simulated request that fails T request validation. */
export function requestInvalidResponse(violations) {
  const body = Buffer.from(JSON.stringify({
    code: 'request-invalid',
    message: 'request does not match the target protocol version',
    violations: violations.map(({ path, message }) => ({ path, message })),
  }));
  return { status: 400, headers: { 'content-type': 'application/json' }, body };
}

export function sendLocal(req, res, rec, out, extraHeaders = {}) {
  const status = out.status;
  const headers = { ...(out.headers || {}), ...extraHeaders };
  const body = NO_BODY_STATUS.has(status) ? undefined : out.body;
  if (body !== undefined) headers['content-length'] = body.length;
  rec.setResponse(status, headers);
  const head = req.method === 'HEAD';
  if (body !== undefined && !head) rec.addResponseChunk(body);
  res.writeHead(status, headers);
  res.end(head ? undefined : body);
}

/**
 * Reads a request body completely (for local responses), keeping at most `limit` bytes.
 * Every chunk is also handed to the capture recorder.
 * @returns {Promise<{ body: Buffer, size: number, overflow: boolean, aborted: boolean }>}
 */
export function readBody(req, rec, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let kept = 0;
    let settled = false;
    const done = (aborted) => {
      if (settled) return;
      settled = true;
      resolve({ body: Buffer.concat(chunks), size, overflow: size > kept, aborted });
    };
    req.on('data', (chunk) => {
      rec.setRequestBody(chunk);
      size += chunk.length;
      if (kept + chunk.length <= limit) {
        chunks.push(chunk);
        kept += chunk.length;
      }
    });
    req.on('end', () => done(false));
    req.on('error', () => done(true));
    req.on('close', () => done(!req.complete));
  });
}

/**
 * Forwards one HTTP exchange upstream, streaming both bodies.
 * @param {object} o
 * @param {http.IncomingMessage} o.req
 * @param {http.ServerResponse} o.res
 * @param {object} o.rec Capture recorder.
 * @param {string} o.host Upstream host.
 * @param {number} o.port Upstream port.
 * @param {string} o.path Upstream request path (with query).
 * @param {object} o.headers Upstream request headers.
 * @param {http.Agent} o.agent
 * @param {number} o.timeoutMs Time allowed until upstream response headers.
 * @param {(chunk: Buffer) => void} [o.onRequestChunk] Request body tee.
 * @param {Buffer} [o.body] Request body already read from `req` (and already captured): sent
 *   upstream instead of piping `req`.
 * @param {(headers: object, upRes: http.IncomingMessage) => object} [o.mapResponseHeaders]
 * @param {(chunk: Buffer) => void} [o.onResponseChunk] Response body tee.
 * @param {object} [o.targets] Target pool (§X5, targets.js). With more than one replica each attempt picks a
 *   replica (an entry port overrides `o.port`), records `rec.setTarget`, sends the request only once the
 *   connection is up, and a connect error marks the replica down and retries once on the next replica.
 * @param {object} [o.h2] h2c session pool (createH2SessionPool, §X6): the request goes upstream over HTTP/2.
 * @returns {Promise<{ status: number|null, headers: object|null, error: object|null, complete: boolean }>}
 */
export function forwardHttp(o) {
  const { req, res, rec } = o;
  const pool = o.targets && o.targets.size > 1 && typeof o.targets.pick === 'function' ? o.targets : null;
  const method = req.method;
  const preread = o.body !== undefined && o.body !== null ? (Buffer.isBuffer(o.body) ? o.body : Buffer.from(o.body)) : null;
  const bodyless =
    BODYLESS_METHODS.has(method) &&
    !req.headers['transfer-encoding'] &&
    (req.headers['content-length'] === undefined || Number(req.headers['content-length']) === 0);

  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false;
    let upReq = null;
    let responded = false;
    let clientGone = false;

    const settle = (info) => {
      if (settled) return;
      settled = true;
      rec.setTiming({ upstreamMs: Date.now() - started });
      resolve({ status: null, headers: null, error: null, complete: false, ...info });
    };

    let teed = false;
    const teeRequest = () => {
      if (teed) return;
      teed = true;
      req.on('data', (chunk) => {
        rec.setRequestBody(chunk);
        o.onRequestChunk?.(chunk);
      });
      if (bodyless) req.resume();
    };
    if (preread) {
      if (preread.length) o.onRequestChunk?.(preread);
    } else if (!pool) {
      teeRequest();
    }
    // §X5: with replicas the request body stays unread until a replica accepted the connection.
    let failedOver = false;

    res.on('close', () => {
      if (!res.writableFinished) {
        clientGone = true;
        if (upReq) upReq.destroy();
        if (!settled) {
          rec.setError('client-aborted', 'client closed the connection before the response completed');
          settle({ status: responded ? res.statusCode : null, error: { code: 'client-aborted' } });
        }
      }
    });

    const attempt = (retry) => {
      let timedOut = false;
      let host = o.host;
      let port = o.port;
      let replica = null;
      if (pool) {
        const t = pool.pick();
        host = t.host;
        port = t.port ?? o.port;
        replica = t.replica;
        rec.setTarget?.({ replica, host });
      }
      let sent = false;
      upReq = startUpstreamRequest(o.h2, {
        host,
        port,
        method,
        path: o.path,
        headers: o.headers,
        agent: o.agent,
      });
      const timer = setTimeout(() => {
        timedOut = true;
        upReq.destroy(new Error(`upstream did not respond within ${o.timeoutMs} ms`));
      }, o.timeoutMs);
      timer.unref?.();

      upReq.on('response', (upRes) => {
        clearTimeout(timer);
        responded = true;
        if (clientGone) {
          upRes.resume();
          return;
        }
        let headers = downstreamResponseHeaders(upRes.headers);
        if (o.mapResponseHeaders) headers = o.mapResponseHeaders(headers, upRes) || headers;
        rec.setResponse(upRes.statusCode, headers);
        try {
          writeHeadTo(res, upRes.statusCode, upRes.statusMessage, headers);
        } catch (err) {
          upRes.destroy();
          sendProxyError(req, res, rec, 502, 'upstream-refused', `invalid upstream response: ${err.message}`, o.errorHeaders);
          settle({ status: 502, error: { code: 'upstream-refused' } });
          return;
        }
        upRes.on('data', (chunk) => {
          rec.addResponseChunk(chunk);
          o.onResponseChunk?.(chunk);
        });
        upRes.on('end', () => settle({ status: upRes.statusCode, headers: upRes.headers, complete: true }));
        upRes.on('error', (err) => {
          rec.setError('upstream-reset', String(err?.message || err));
          res.destroy();
          settle({ status: upRes.statusCode, headers: upRes.headers, error: { code: 'upstream-reset' } });
        });
        upRes.on('aborted', () => {
          rec.setError('upstream-reset', 'upstream aborted the response');
          res.destroy();
          settle({ status: upRes.statusCode, headers: upRes.headers, error: { code: 'upstream-reset' } });
        });
        upRes.pipe(res);
      });

      upReq.on('error', (err) => {
        clearTimeout(timer);
        if (settled || clientGone) return;
        if (responded) {
          // Failure after the response head: nothing sensible to send any more.
          rec.setError('upstream-reset', String(err?.message || err));
          res.destroy();
          settle({ status: res.statusCode, error: { code: 'upstream-reset' } });
          return;
        }
        // A keep-alive socket closed by the upstream while idle: retry body-less requests once.
        if (!retry && !timedOut && bodyless && upReq.reusedSocket && err?.code === 'ECONNRESET') {
          attempt(true);
          return;
        }
        // §X5: the replica refused the connection before any byte was sent: skip it and try the next one once.
        if (pool && !failedOver && !timedOut && !sent && isConnectError(err)) {
          failedOver = true;
          pool.markDown(replica);
          attempt(retry);
          return;
        }
        if (timedOut) {
          sendProxyError(req, res, o.rec, 504, 'upstream-timeout', String(err.message), o.errorHeaders);
          settle({ status: 504, error: { code: 'upstream-timeout' } });
        } else {
          const why = err?.code ? `${err.code} ${host}:${port}` : String(err?.message || err);
          sendProxyError(req, res, o.rec, 502, 'upstream-refused', why, o.errorHeaders);
          settle({ status: 502, error: { code: 'upstream-refused' } });
        }
      });

      const send = () => {
        if (sent) return;
        sent = true;
        if (!preread) teeRequest();
        if (preread) upReq.end(preread);
        else if (bodyless) upReq.end();
        else req.pipe(upReq);
      };
      if (!pool) send();
      else {
        const thisReq = upReq;
        thisReq.once('socket', (sock) => {
          if (thisReq.destroyed) return;
          if (sock.connecting) sock.once('connect', send);
          else send();
        });
      }
    };

    attempt(false);
  });
}

/** Serializes a request head (request line + headers) for a raw upgrade connection. */
function requestHead(req, setHeaders) {
  const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
  const drop = new Set(['x-air-decision', ...Object.keys(setHeaders).map((k) => k.toLowerCase())]);
  const raw = req.rawHeaders || [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (drop.has(raw[i].toLowerCase())) continue;
    lines.push(`${raw[i]}: ${raw[i + 1]}`);
  }
  for (const [k, v] of Object.entries(setHeaders)) if (v !== undefined && v !== null) lines.push(`${k}: ${v}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

function parseResponseHead(text) {
  const lines = text.split('\r\n');
  const m = /^HTTP\/\d(?:\.\d)?\s+(\d{3})/.exec(lines[0] || '');
  const headers = {};
  for (const line of lines.slice(1)) {
    const i = line.indexOf(':');
    if (i <= 0) continue;
    const k = line.slice(0, i).trim().toLowerCase();
    const v = line.slice(i + 1).trim();
    headers[k] = headers[k] === undefined ? v : `${headers[k]}, ${v}`;
  }
  return { status: m ? Number(m[1]) : null, headers };
}

function rawErrorResponse(socket, status, code, message, extraHeaders) {
  const reason = http.STATUS_CODES[status] || 'Error';
  const body = JSON.stringify({ error: code, message });
  const lines = [`HTTP/1.1 ${status} ${reason}`, 'content-type: application/json', `content-length: ${Buffer.byteLength(body)}`, 'connection: close'];
  for (const [k, v] of Object.entries(extraHeaders || {})) lines.push(`${k}: ${v}`);
  try {
    socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`);
  } catch {
    socket.destroy();
  }
  return body;
}

/**
 * Pipes an HTTP upgrade (WebSocket) raw to an upstream: writes the original request head
 * (with `setHeaders` applied and x-air-decision removed), adds `responseHeaders` to the
 * upstream response head (replacing same-named headers when `overrideResponseHeaders`,
 * otherwise only when absent), then pipes both directions. The whole connection is one event.
 * @param {object} o { req, socket, head, host, port, rec, setHeaders, responseHeaders,
 *   overrideResponseHeaders, timeoutMs, sockets, metrics, onDone, targets? }
 *   targets: Target pool (§X5); with more than one replica the upstream is picked from it (`rec.setTarget`) and a
 *   connect error marks the replica down and connects once to the next replica.
 */
export function pipeUpgrade(o) {
  const { req, socket, head, rec } = o;
  const pool = o.targets && o.targets.size > 1 && typeof o.targets.pick === 'function' ? o.targets : null;
  const started = Date.now();
  let finished = false;
  let failing = false;
  let opened = false;
  let headParsed = false;
  let closeReason = 'end';
  let failedOver = false;
  let target = { host: o.host, port: o.port, replica: null };
  let upstream = null;
  if (o.sockets) o.sockets.add(socket);
  socket.setNoDelay?.(true);

  const lateDestroy = () => {
    const t = setTimeout(() => socket.destroy(), 2000);
    t.unref?.();
  };

  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    if (o.sockets) o.sockets.delete(socket);
    if (opened) o.metrics?.adjust?.('wsConnections', -1);
    const durationMs = Date.now() - started;
    rec.event.ws = {
      raw: true,
      bytesIn: socket.bytesRead || 0,
      bytesOut: socket.bytesWritten || 0,
      durationMs,
      closeReason,
    };
    rec.setTiming({ totalMs: durationMs });
    upstream.destroy();
    if (!socket.destroyed) socket.destroy();
    o.onDone?.(rec);
  };

  const fail = (status, code, message) => {
    if (failing || finished) return;
    failing = true;
    closeReason = 'error';
    clearTimeout(timer);
    rec.setError(code, message);
    const headers = { 'content-type': 'application/json', ...(o.responseHeaders || {}) };
    rec.setResponse(status, headers);
    const body = rawErrorResponse(socket, status, code, message, o.responseHeaders);
    rec.addResponseChunk(Buffer.from(body));
    upstream.destroy();
    lateDestroy();
  };

  const timer = setTimeout(() => {
    fail(504, 'upstream-timeout', `upstream did not answer the upgrade within ${o.timeoutMs} ms`);
  }, o.timeoutMs);
  timer.unref?.();

  let headBuf = Buffer.alloc(0);
  const onHead = (chunk) => {
    headBuf = Buffer.concat([headBuf, chunk]);
    const end = headBuf.indexOf('\r\n\r\n');
    if (end < 0) {
      if (headBuf.length > MAX_UPGRADE_HEAD) {
        upstream.removeListener('data', onHead);
        fail(502, 'upstream-refused', 'upstream response head too large');
      }
      return;
    }
    clearTimeout(timer);
    headParsed = true;
    upstream.removeListener('data', onHead);
    const headText = headBuf.subarray(0, end).toString('latin1');
    const rest = headBuf.subarray(end + 4);
    const parsed = parseResponseHead(headText);
    const add = Object.entries(o.responseHeaders || {}).filter(
      ([k]) => o.overrideResponseHeaders || parsed.headers[k.toLowerCase()] === undefined,
    );
    const replaced = new Set(add.map(([k]) => k.toLowerCase()));
    const lines = headText.split('\r\n').filter((line, i) => {
      if (i === 0) return true;
      const k = line.slice(0, line.indexOf(':')).trim().toLowerCase();
      return !replaced.has(k);
    });
    for (const [k, v] of add) lines.push(`${k}: ${v}`);
    const headers = { ...parsed.headers };
    for (const [k, v] of add) headers[k.toLowerCase()] = String(v);
    rec.setResponse(parsed.status, headers);
    if (parsed.status === 101) {
      opened = true;
      o.metrics?.adjust?.('wsConnections', 1);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (rest.length) socket.write(rest);
    upstream.pipe(socket);
    socket.pipe(upstream);
  };

  const connectUpstream = () => {
    if (pool) {
      const t = pool.pick();
      target = { host: t.host, port: t.port ?? o.port, replica: t.replica };
      rec.setTarget?.({ replica: t.replica, host: t.host });
    }
    const sock = net.connect({ host: target.host, port: target.port });
    upstream = sock;
    let connected = false;
    sock.setNoDelay(true);
    sock.once('connect', () => {
      connected = true;
      sock.write(requestHead(req, o.setHeaders || {}));
      if (head && head.length) sock.write(head);
    });
    sock.on('data', onHead);
    sock.on('error', (err) => {
      if (sock !== upstream || finished || failing) return;
      // §X5: the replica refused the connection (nothing sent yet): skip it and connect once to the next one.
      if (pool && !failedOver && !connected && isConnectError(err)) {
        failedOver = true;
        pool.markDown(target.replica);
        sock.destroy();
        connectUpstream();
        return;
      }
      if (!headParsed) {
        fail(502, 'upstream-refused', err?.code ? `${err.code} ${target.host}:${target.port}` : String(err?.message || err));
      } else {
        closeReason = 'error';
        rec.setError('upstream-reset', String(err?.message || err));
      }
    });
    sock.on('close', () => {
      if (sock !== upstream || finished || failing) return;
      if (!headParsed) {
        fail(502, 'upstream-refused', 'upstream closed the connection before answering the upgrade');
        return;
      }
      if (!socket.destroyed) {
        socket.end();
        lateDestroy();
      }
    });
  };
  connectUpstream();
  socket.on('error', () => {
    closeReason = 'error';
  });
  socket.on('close', finish);
}

/**
 * Listens one server per address on the same port (port 0: the first bound port is reused).
 * @returns {Promise<number>} The bound port.
 */
export async function listenAll(servers, makeServer, port, addresses) {
  let bound = port;
  const addrs = addresses.length ? addresses : [undefined];
  for (const addr of addrs) {
    const server = makeServer();
    await new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      server.once('error', onError);
      server.listen({ port: bound, host: addr }, () => {
        server.removeListener('error', onError);
        resolve();
      });
    });
    servers.push(server);
    if (!bound) bound = server.address().port;
  }
  return bound;
}

/** Closes servers, open connections and upgraded sockets. */
export async function closeAll(servers, sockets, agent) {
  for (const s of sockets) s.destroy();
  sockets.clear();
  await Promise.all(
    servers.map(
      (s) =>
        new Promise((resolve) => {
          s.close(() => resolve());
          s.closeAllConnections?.();
        }),
    ),
  );
  agent?.destroy();
}

function uniq(list) {
  return [...new Set(list.filter(Boolean))];
}

function normBase(b) {
  if (!b || b === '/') return '';
  let s = String(b).startsWith('/') ? String(b) : `/${b}`;
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/** Rewrites a Location value from the S base path to the T base path. */
export function rewriteLocation(location, sBase, tBase) {
  const loc = String(location);
  if (sBase === tBase) return loc;
  const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(loc);
  if (!absolute && !(loc.startsWith('/') && !loc.startsWith('//'))) return loc;
  let u;
  try {
    u = new URL(loc, 'http://placeholder');
  } catch {
    return loc;
  }
  const p = u.pathname;
  let np = null;
  if (sBase === '') np = tBase + (p === '/' ? '' : p) || '/';
  else if (p === sBase || p.startsWith(`${sBase}/`)) np = tBase + p.slice(sBase.length) || '/';
  if (np === null) return loc;
  if (absolute) {
    u.pathname = np;
    return u.toString();
  }
  return np + u.search + u.hash;
}

// ── M3 REST behaviours (docs/m3-contracts.md §X2-§X7) ─────────────────────────

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * JSON error body shaped like the T `Error` model (its sample) with `extra` merged over it;
 * just `extra` when the protocol has no Error model.
 * @param {object} protocol Plan protocol ({ targetModels }).
 * @param {object} extra e.g. { code: 'request-invalid', message, violations }.
 * @returns {Buffer}
 */
export function errorModelBody(protocol, extra) {
  const models = Array.isArray(protocol?.targetModels) ? protocol.targetModels : [];
  let base = {};
  if (models.some((m) => m && m.name === 'Error')) {
    try {
      const sample = sampleValue({ type: 'ref', ref: 'Error' }, models);
      if (isPlainObject(sample)) base = sample;
    } catch {
      base = {};
    }
  }
  return Buffer.from(JSON.stringify({ ...base, ...extra }));
}

/** A JSON answer produced by the proxy for an M3 rule ({ status, headers, body }). */
function jsonAnswer(protocol, status, extra, headers = {}) {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body: errorModelBody(protocol, extra) };
}

/**
 * Whether the matched REST operation requires authentication (§X6): the Designer endpoint `auth`
 * flag of the version the request addresses (T, or S for legacy paths); without a flag, a
 * protocol-level auth scheme (other than 'none') applies.
 */
export function requiresAuth(match) {
  const op = match?.operation;
  if (!op) return false;
  const spec = match.legacyPath ? op.supported || op.target : op.target || op.supported;
  if (spec && typeof spec.auth === 'boolean') return spec.auth;
  const proto = match.protocol || {};
  const scheme = proto.auth ?? proto.target?.auth ?? null;
  if (!scheme) return false;
  if (typeof scheme === 'string') return scheme !== 'none';
  return isPlainObject(scheme) && !!scheme.type && scheme.type !== 'none';
}

function hasAuthorization(headers) {
  const v = headers?.authorization;
  return (Array.isArray(v) ? v.join('') : String(v ?? '')).trim() !== '';
}

/**
 * The response entry of a Designer endpoint for an HTTP status: the first exact match, then the
 * first class match ('2XX'), then 'default'.
 */
export function responseForStatus(responses, status) {
  const list = Array.isArray(responses) ? responses : [];
  const s = String(status);
  return (
    list.find((r) => String(r?.status) === s) ||
    list.find((r) => String(r?.status).toUpperCase() === `${s[0]}XX`) ||
    list.find((r) => String(r?.status).toLowerCase() === 'default') ||
    null
  );
}

function isJsonType(contentType) {
  const ct = String(contentType || '').toLowerCase().split(';')[0].trim();
  return ct === 'application/json' || ct.endsWith('+json') || ct === 'text/json';
}

function identityEncoding(headers) {
  const enc = String(headers?.['content-encoding'] || 'identity').toLowerCase().trim();
  return enc === '' || enc === 'identity';
}

function templateNames(path) {
  return [...String(path || '').matchAll(/\{([^{}/]+)\}/g)].map((m) => m[1]);
}

/**
 * Upstream URL of an adapted request (§X4): the T base path is replaced by the S base path; when
 * the S endpoint path template differs from the T one it is filled with the request's path
 * parameters (by name, else by position).
 */
export function adaptUpstreamPath(match, url) {
  const { path, query } = splitUrl(url);
  const proto = match?.protocol || {};
  const op = match?.operation || {};
  const tBase = normBase(proto.target?.basePath);
  const sBase = proto.supported ? normBase(proto.supported.basePath) : tBase;
  let rest = path;
  if (tBase && (path === tBase || path.startsWith(`${tBase}/`))) rest = path.slice(tBase.length) || '/';
  const tPath = op.target?.path;
  const sPath = op.supported?.path;
  if (tPath && sPath && tPath !== sPath) {
    const params = match.params || {};
    const tNames = templateNames(tPath);
    let i = 0;
    rest = sPath.replace(/\{([^{}/]+)\}/g, (whole, name) => {
      const v = params[name] !== undefined ? params[name] : params[tNames[i]];
      i += 1;
      return v === undefined || v === null ? whole : encodeURIComponent(String(v));
    });
  }
  return (sBase + (rest === '/' ? '' : rest) || '/') + (query ? `?${query}` : '');
}

/**
 * Sends one request upstream and resolves at the response head (the body is left unread).
 * @returns {Promise<{ upRes?: http.IncomingMessage, error?: { status, code, message }, upReq }>}
 */
function requestUpstream(o) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve({ ...v, upReq });
    };
    const upReq = startUpstreamRequest(o.h2, o);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      upReq.destroy(new Error(`upstream did not respond within ${o.timeoutMs} ms`));
    }, o.timeoutMs);
    timer.unref?.();
    upReq.on('response', (upRes) => {
      clearTimeout(timer);
      done({ upRes });
    });
    upReq.on('error', (err) => {
      clearTimeout(timer);
      if (timedOut) done({ error: { status: 504, code: 'upstream-timeout', message: String(err?.message || err) } });
      else {
        const why = err?.code ? `${err.code} ${o.host}:${o.port}` : String(err?.message || err);
        // connectError: the connection was never established (§X5 failover; the buffered body can be resent).
        done({ error: { status: 502, code: 'upstream-refused', message: why }, connectError: isConnectError(err) });
      }
    });
    upReq.end(o.body && o.body.length ? o.body : undefined);
  });
}

// ── Ingress ──────────────────────────────────────────────────────────────────

/**
 * Ingress listener: receives traffic addressed to the module and applies plan decisions.
 * One server per ingress listener port ('protocol' and 'http' modes) bound to the sim and ctl IPs.
 * Listener entries may carry `targetPort` (defaults to `port`) for the upstream port.
 * @param {object} deps { cfg, ips, plan, matcher, validator, capture, ingest, metrics, targetHost,
 *   swapping?, random?, stateful? }
 *   plan/matcher/validator/capture are getters (or liveRefs) returning the current objects.
 *   swapping: liveRef/getter → boolean (§X7; absent = not swapping). random: () => [0, 1) source for
 *   latency/fault draws (§X2; default Math.random). stateful: a createStatefulStore() store (§X3;
 *   default one store per ingress = per proxy process).
 *   M4 §X7: a listener with `tls: 'terminate'` speaks TLS on the ctl (expose) address (certificates from
 *   deps.tls / cfg.tlsDir, see tls.js); `tls: 'passthrough'` listeners are L4 relays with SNI (tcp.js
 *   startTlsPassthrough). Listener reports carry `tls` for both.
 * @returns {Promise<{ close: () => Promise<void>, listeners: object[], helpers: object[] }>}
 */
export async function startIngress(deps) {
  const cfg = deps.cfg || {};
  const ips = deps.ips || {};
  const targetHost = deps.targetHost || cfg.targetHost || 'target';
  // §X5: Target replicas (AIRSIM_TARGET_HOSTS); a pool of one host leaves every path on targetHost (M3).
  const targetPool = targetPoolOf(deps, targetHost);
  const replicaPool = targetPool.size > 1 ? targetPool : null;
  /**
   * Runs `attempt({ host, port })` on a Target replica with connect-error failover (§X5) and records the replica on
   * `rec` when there are replicas. `attempt` resolves `{ connectError: true, ... }` when the connection was refused
   * before any byte was sent.
   */
  const viaTargets = (rec, port, attempt) =>
    withTargetFailover(replicaPool, { host: targetHost, port }, attempt, (t) => rec?.setTarget?.({ replica: t.replica, host: t.host }));
  const statefulStore = deps.stateful && typeof deps.stateful.apply === 'function' ? deps.stateful : createStatefulStore();
  const randomSource = () => (typeof deps.random === 'function' ? deps.random : undefined);
  const isSwapping = () => {
    try {
      return current(deps.swapping) === true;
    } catch {
      return false;
    }
  };
  const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxFreeSockets: 64 });
  // §X6: h2c sessions to the Target, used by listeners whose serve sets http2.
  const h2Pool = createH2SessionPool();
  const h2Of = (listener) => (listener && listener.http2 === true ? h2Pool : null);
  const servers = [];
  const sockets = new Set();
  // Raw sockets accepted by the sniffing listeners and the protocol servers they were handed to.
  const rawSockets = new Set();
  const protocolServers = [];
  const listeners = [];

  const fallbackMatchers = new WeakMap();
  const fallbackCaptures = new WeakMap();

  const planOf = () => current(deps.plan) || {};
  const serviceIdOf = (plan) => cfg.serviceId ?? plan.serviceId ?? null;

  function captureFor(plan) {
    const c = current(deps.capture);
    if (c && typeof c.startHttp === 'function') return c;
    if (!fallbackCaptures.has(plan)) {
      fallbackCaptures.set(plan, createCapture(plan, { serviceId: serviceIdOf(plan), runId: cfg.runId ?? plan.runId }));
    }
    return fallbackCaptures.get(plan);
  }

  function matcherFor(plan) {
    const m = current(deps.matcher);
    if (m && typeof m.matchRest === 'function') return m;
    if (!fallbackMatchers.has(plan)) fallbackMatchers.set(plan, createMatcher(plan));
    return fallbackMatchers.get(plan);
  }

  function responseHeaders(plan, rec, decision) {
    const h = { 'x-air-trace-id': rec.traceId };
    if (decisionHeaderEnabled(plan)) h['x-air-decision'] = decision;
    // §X3: replayed requests answer with the id of their new event (read by replay.js).
    if (rec?.event?.replayOf && rec.event._id) h[EVENT_ID_HEADER] = rec.event._id;
    return h;
  }

  // ── validation ──
  function requestValidation(plan, match, request) {
    if (plan?.policies?.validateRequests === 'off') return null;
    const op = match.operation;
    const validator = current(deps.validator);
    if (!op || !validator) return null;
    const protocolId = match.protocol?.protocolId;
    let against = 'target';
    let errs;
    try {
      if (match.legacyPath) {
        // Legacy (S base path) requests are validated against S.
        if (!op.supported || typeof validator.forProtocol !== 'function') return null;
        against = 'supported';
        const v = validator.forProtocol(protocolId, 'supported');
        if (!v?.validateRequest) return null;
        if (request.truncated) return [{ against, where: 'request', skipped: true, reason: 'truncated' }];
        errs = v.validateRequest({ key: op.key, target: op.supported }, request);
      } else {
        if (!op.target || typeof validator.validateRequest !== 'function') return null;
        if (request.truncated) return [{ against, where: 'request', skipped: true, reason: 'truncated' }];
        errs = validator.validateRequest(op, request, { protocolId });
      }
    } catch (err) {
      return [{ against, where: 'request', skipped: true, reason: 'error', message: String(err?.message || err) }];
    }
    return (errs || []).map((e) => ({ against, where: 'request', ...e }));
  }

  function responseValidation(match, status, headers, tee, method) {
    const op = match.operation;
    const validator = current(deps.validator);
    if (!op || !validator || typeof validator.validateResponse !== 'function' || match.options || method === 'HEAD') return null;
    let against = match.legacyPath ? 'supported' : op.validateAgainst === 'target' ? 'target' : 'supported';
    if (against === 'supported' && !op.supported) against = 'target';
    if (against === 'target' && !op.target) return null;
    const view = against === 'supported' ? { key: op.key, target: op.supported } : op;
    const enc = String(headers?.['content-encoding'] || 'identity').toLowerCase();
    if (enc !== 'identity') return [{ against, where: 'response', skipped: true, reason: 'encoded' }];
    try {
      const errs = validator.validateResponse(view, status, headers?.['content-type'] || '', tee.buffer(), {
        against,
        protocolId: match.protocol?.protocolId,
        truncated: tee.truncated,
      });
      return (errs || []).map((e) => ({ against, where: 'response', ...e }));
    } catch (err) {
      return [{ against, where: 'response', skipped: true, reason: 'error', message: String(err?.message || err) }];
    }
  }

  // ── decisions ──
  async function forward(ctx, path, { validate = false, rewriteLocations = false } = {}) {
    const { req, res, rec, plan, match, listener, decision } = ctx;
    const maxBytes = maxBodyOf(plan);
    const reqTee = createTee(validate ? maxBytes : 0);
    const resTee = createTee(validate ? maxBytes : 0);
    const reqEnded = new Promise((resolve) => {
      if (req.complete) resolve();
      req.on('end', resolve);
      req.on('close', resolve);
    });
    const base = responseHeaders(plan, rec, decision);
    let sBase = null;
    let tBase = null;
    if (rewriteLocations && match.mode === 'target' && match.protocol?.supported) {
      sBase = normBase(match.protocol.supported.basePath);
      tBase = normBase(match.protocol.target?.basePath);
    }
    const result = await forwardHttp({
      req,
      res,
      rec,
      host: targetHost,
      port: listener.targetPort,
      targets: replicaPool,
      h2: h2Of(listener),
      path,
      headers: upstreamRequestHeaders(req.headers, { 'x-air-trace-id': rec.traceId }),
      agent,
      timeoutMs: upstreamTimeoutOf(plan),
      errorHeaders: base,
      body: ctx.body,
      onRequestChunk: validate ? (c) => reqTee.add(c) : undefined,
      onResponseChunk: validate ? (c) => resTee.add(c) : undefined,
      mapResponseHeaders: (h) => {
        if (sBase !== null && sBase !== tBase) {
          for (const k of ['location', 'content-location']) {
            if (h[k] !== undefined) h[k] = rewriteLocation(h[k], sBase, tBase);
          }
        }
        return Object.assign(h, base);
      },
    });
    if (validate) {
      const reqOff = plan?.policies?.validateRequests === 'off';
      rec.setValidation(
        (async () => {
          await reqEnded;
          await new Promise((resolve) => setImmediate(resolve));
          const out = [];
          if (!reqOff) {
            const r = requestValidation(plan, match, {
              pathParams: match.params || {},
              query: parseQuery(ctx.query),
              headers: req.headers,
              body: reqTee.size ? reqTee.buffer() : undefined,
              truncated: reqTee.truncated,
            });
            if (r) out.push(...r);
          }
          if (result.complete && result.status !== null && !result.error) {
            const r = responseValidation(match, result.status, result.headers, resTee, req.method);
            if (r) out.push(...r);
          }
          return out.length ? out : null;
        })(),
      );
    }
  }

  /**
   * Answers locally: reads the body, validates it (rejectInvalid → 400), waits `delayMs`, then
   * sends `fault` (an injected fault, §X2) or the output of `produce(body)`.
   */
  async function local(ctx, produce, { limit = MAX_SIMULATE_BODY, validate = true, rejectInvalid = false, delayMs = 0, fault = null } = {}) {
    const { req, res, rec, plan, match } = ctx;
    const body = ctx.body
      ? { body: ctx.body, size: ctx.body.length, overflow: ctx.body.length > limit, aborted: false }
      : await readBody(req, rec, limit);
    if (body.aborted && res.destroyed) return;
    if (body.overflow) {
      sendProxyError(req, res, rec, 413, 'payload-too-large', `request body exceeds ${limit} bytes`, responseHeaders(plan, rec, ctx.decision));
      return;
    }
    if (validate) {
      const v = requestValidation(plan, match, {
        pathParams: match.params || {},
        query: parseQuery(ctx.query),
        headers: req.headers,
        body: body.size ? body.body : undefined,
      });
      if (v && v.length) rec.setValidation(v);
      // A simulated operation answers like a strict T implementation: invalid requests get 400.
      const violations = (v || []).filter((x) => !x.skipped);
      if (rejectInvalid && violations.length) {
        rec.setTiming({ upstreamMs: 0, simulatedDelayMs: 0 });
        const invalid = enforcing(plan) ? enforceInvalidResponse(match, violations) : requestInvalidResponse(violations);
        sendLocal(req, res, rec, invalid, responseHeaders(plan, rec, ctx.decision));
        return;
      }
    }
    if (delayMs > 0) await sleep(delayMs);
    rec.setTiming({ upstreamMs: 0, simulatedDelayMs: delayMs });
    if (res.destroyed) return;
    if (fault) {
      rec.setError(fault.error.code, fault.error.message);
      sendLocal(req, res, rec, fault, responseHeaders(plan, rec, ctx.decision));
      return;
    }
    const out = produce(body.body);
    sendLocal(req, res, rec, out, responseHeaders(plan, rec, ctx.decision));
  }

  const enforcing = (plan) => plan?.policies?.validateRequests === 'enforce';

  /** 400 of validateRequests 'enforce' (§X5): the T Error sample + { code, message, violations }. */
  function enforceInvalidResponse(match, violations) {
    return jsonAnswer(match.protocol, 400, {
      code: 'request-invalid',
      message: 'request does not match the target protocol version',
      violations: violations.map(({ path, message }) => ({ path, message })),
    });
  }

  function rejectOut(plan, match) {
    const policy = plan?.policies?.rejectResponse;
    if (match.reason === 'method-not-allowed') return rejectResponse('method-not-allowed', policy, { allow: match.allow || [] });
    const proto = match.protocol || (plan.protocols || []).find((p) => p.type === 'rest') || null;
    return rejectResponse('rest', policy, {
      models: proto?.targetModels || [],
      version: proto?.target?.version,
    });
  }

  /** Answers locally without validation (out-of-scope, 401, 503 swapping); drains the request body. */
  function answer(ctx, out, error) {
    if (error) ctx.rec.setError(error.code, error.message);
    return local(ctx, () => out, { validate: false });
  }

  /**
   * Reads the complete request body for 'enforce' and validates it against T (§X5).
   * @returns {Promise<boolean>} false when the request was answered (400 / 413) or aborted.
   */
  async function enforceRequest(ctx) {
    const { req, res, rec, plan, match } = ctx;
    if (!ctx.body) {
      const body = await readBody(req, rec, MAX_SIMULATE_BODY);
      if (body.aborted && res.destroyed) return false;
      if (body.overflow) {
        sendProxyError(req, res, rec, 413, 'payload-too-large', `request body exceeds ${MAX_SIMULATE_BODY} bytes`, responseHeaders(plan, rec, ctx.decision));
        return false;
      }
      ctx.body = body.body;
    }
    const v = requestValidation(plan, match, {
      pathParams: match.params || {},
      query: parseQuery(ctx.query),
      headers: req.headers,
      body: ctx.body.length ? ctx.body : undefined,
    });
    const violations = (v || []).filter((x) => !x.skipped);
    if (!violations.length) return true;
    rec.setValidation(v);
    rec.setTiming({ upstreamMs: 0, simulatedDelayMs: 0 });
    sendLocal(req, res, rec, enforceInvalidResponse(match, violations), responseHeaders(plan, rec, ctx.decision));
    return false;
  }

  async function handleProtocol(ctx) {
    const { req, plan, rec } = ctx;
    let match;
    try {
      match = matcherFor(plan).matchRest(req.method, req.url, req.headers) || {};
    } catch (err) {
      match = { decision: plan?.policies?.unknownPolicy || 'bypass', classification: 'unknown', reason: 'matcher-error', decidedBy: 'policy' };
      rec.setError('matcher-error', String(err?.message || err));
    }
    // Unknown operations can only be bypassed or rejected; other policies fall back to reject.
    if (!match.operation && !match.system && !match.synthesized && match.decision !== 'bypass' && match.decision !== 'passthrough') {
      match = { ...match, decision: 'reject' };
    }
    // 'adapt' needs both versions of the operation (legacy paths are already bypassed by the matcher).
    if (match.decision === 'adapt' && (!match.operation?.supported || match.legacyPath)) match = { ...match, decision: 'bypass' };
    ctx.match = match;
    ctx.decision = match.decision;
    rec.setDecision(match);
    const policies = plan?.policies || {};

    // §P2 / matcher: out-of-scope operations with scopePolicy 'reject' answer 404.
    if (match.outOfScope && (match.scopePolicy || 'reject') === 'reject' && match.decision === 'reject') {
      const message = `${match.key || 'operation'} is out of the scope of this service`;
      return answer(ctx, jsonAnswer(match.protocol, 404, { code: 'out-of-scope', message }));
    }

    const op = match.operation;
    const decision = match.decision;
    const governed = !!op && !match.synthesized && !match.options && (decision === 'simulate' || decision === 'bypass' || decision === 'adapt');

    // §X6 enforceAuth.
    if (governed && policies.enforceAuth === true && requiresAuth(match) && !hasAuthorization(req.headers)) {
      const message = 'authentication required';
      return answer(ctx, jsonAnswer(match.protocol, 401, { code: 'unauthenticated', message }), { code: 'unauthenticated', message });
    }

    // §X7 swapping: requests that would reach the Target wait for the new one.
    if ((decision === 'bypass' || decision === 'adapt') && isSwapping()) {
      const message = 'the target is being swapped; retry later';
      const out = jsonAnswer(match.protocol, 503, { code: 'swapping', message }, { 'retry-after': String(SWAP_RETRY_AFTER_S) });
      return answer(ctx, out, { code: 'swapping', message });
    }

    // §X5 enforce (simulate rejects inside local()).
    if (governed && decision !== 'simulate' && enforcing(plan)) {
      if (!(await enforceRequest(ctx))) return undefined;
    }

    // §X2 latency / faults (simulate, bypass and adapt of a matched operation).
    const random = randomSource();
    const delayMs = governed ? delayFor(op, random) : 0;
    const fault = governed ? faultFor(op, 'rest', random) : null;

    switch (decision) {
      case 'passthrough':
        return forward(ctx, req.url);
      case 'bypass':
      case 'adapt':
        if (!op) return forward(ctx, req.url);
        if (fault) return local(ctx, () => fault, { validate: false, delayMs, fault });
        if (delayMs > 0) {
          await sleep(delayMs);
          if (ctx.res.destroyed) return undefined;
        }
        rec.setTiming({ simulatedDelayMs: delayMs });
        if (decision === 'adapt') return adapt(ctx);
        return forward(ctx, match.rewritePath || req.url, { validate: true, rewriteLocations: true });
      case 'simulate':
        if (match.synthesized && match.options) {
          return local(ctx, () => rejectResponse('options', policies.rejectResponse, { allow: match.allow || [] }), { validate: false });
        }
        return local(ctx, (body) => {
          const proto = match.protocol || {};
          const method = req.method === 'HEAD' ? 'GET' : req.method;
          const pathParams = match.params || {};
          let out = synthesize(
            op,
            { method, pathParams, query: parseQuery(ctx.query), headers: req.headers, body },
            { models: proto.targetModels || [], protocol: proto, policies },
          );
          if (out.stub !== undefined) rec.event.stub = out.stub;
          if (policies.stateful === true) {
            out = statefulStore.apply(op, { method, pathParams, body, protocolId: proto.protocolId }, out, { protocol: proto }) || out;
            if (out.stateful) rec.event.stateful = out.stateful;
          }
          return out;
        }, { rejectInvalid: true, delayMs, fault });
      case 'reject':
      default:
        return local(ctx, () => rejectOut(plan, match));
    }
  }

  /**
   * 'adapt' exchange (§X4): the T request is converted to S and forwarded to the S path, the S
   * response is buffered (≤ 10 MiB, identity encoding) and converted to the T response schema of
   * the matching status. Otherwise the response is passed through unchanged with one failed
   * transform entry.
   */
  async function adapt(ctx) {
    const { req, res, rec, plan, match, listener } = ctx;
    const op = match.operation;
    const proto = match.protocol || {};
    const policies = plan?.policies || {};
    const enumMap = isPlainObject(policies.enumMap) ? policies.enumMap : {};
    const tModels = proto.targetModels || [];
    const sModels = proto.supportedModels || tModels;
    const base = responseHeaders(plan, rec, 'adapt');
    const transform = [];

    // Request: complete body, validation against T (log), T → S conversion of a JSON body.
    let body = ctx.body;
    if (!body) {
      const r = await readBody(req, rec, MAX_SIMULATE_BODY);
      if (r.aborted && res.destroyed) return;
      if (r.overflow) {
        sendProxyError(req, res, rec, 413, 'payload-too-large', `request body exceeds ${MAX_SIMULATE_BODY} bytes`, base);
        return;
      }
      body = r.body;
    }
    const validation = [];
    const reqV = requestValidation(plan, match, {
      pathParams: match.params || {},
      query: parseQuery(ctx.query),
      headers: req.headers,
      body: body.length ? body : undefined,
    });
    if (reqV) validation.push(...reqV);

    const headers = upstreamRequestHeaders(req.headers, { 'x-air-trace-id': rec.traceId });
    let upBody = body;
    const sReqSchema = op.supported?.requestBody?.schema;
    if (body.length && sReqSchema && isJsonType(req.headers['content-type']) && identityEncoding(req.headers)) {
      let parsed;
      let ok = true;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        ok = false;
      }
      if (ok) {
        const out = transformValue(parsed, sReqSchema, { models: sModels, enumMap, sourceSchema: op.target?.requestBody?.schema });
        const value = out.failed ? fillFailed(out.value, out.transform, sReqSchema, sModels) : out.value;
        for (const e of out.transform) transform.push({ where: 'request', ...e });
        upBody = Buffer.from(JSON.stringify(value));
      } else {
        transform.push({ where: 'request', path: '', action: 'failed', reason: 'invalid-json' });
      }
    }
    if (upBody !== body || upBody.length) {
      delete headers['transfer-encoding'];
      headers['content-length'] = String(upBody.length);
    }

    const path = adaptUpstreamPath(match, req.url);
    if (path !== req.url) rec.event.rewrite = { from: rec.event.request.path, to: path };

    const started = Date.now();
    const up = await viaTargets(rec, listener.targetPort, (t) => requestUpstream({
      host: t.host,
      port: t.port,
      method: req.method,
      path,
      headers,
      agent,
      h2: h2Of(listener),
      timeoutMs: upstreamTimeoutOf(plan),
      body: upBody,
    }));
    const finish = () => {
      rec.setTiming({ upstreamMs: Date.now() - started });
      rec.setTransform(transform);
      rec.setValidation(validation.length ? validation : null);
    };
    if (up.error) {
      finish();
      sendProxyError(req, res, rec, up.error.status, up.error.code, up.error.message, base);
      return;
    }
    const { upRes } = up;
    let clientGone = false;
    res.on('close', () => {
      if (!res.writableFinished) {
        clientGone = true;
        up.upReq.destroy();
      }
    });

    // Response head: Location rewrite (S → T base) and proxy headers.
    const sBase = normBase(proto.supported?.basePath);
    const tBase = normBase(proto.target?.basePath);
    const outHeaders = downstreamResponseHeaders(upRes.headers);
    if (sBase !== tBase) {
      for (const k of ['location', 'content-location']) {
        if (outHeaders[k] !== undefined) outHeaders[k] = rewriteLocation(outHeaders[k], sBase, tBase);
      }
    }
    Object.assign(outHeaders, base);

    const passThrough = (reason, prefix) => {
      transform.push({ where: 'response', path: '', action: 'failed', reason });
      return new Promise((resolve) => {
        rec.setResponse(upRes.statusCode, outHeaders);
        try {
          writeHeadTo(res, upRes.statusCode, upRes.statusMessage, outHeaders);
        } catch (err) {
          upRes.destroy();
          finish();
          sendProxyError(req, res, rec, 502, 'upstream-refused', `invalid upstream response: ${err.message}`, base);
          resolve();
          return;
        }
        for (const c of prefix || []) {
          rec.addResponseChunk(c);
          res.write(c);
        }
        upRes.on('data', (c) => rec.addResponseChunk(c));
        upRes.on('end', () => {
          finish();
          resolve();
        });
        const broken = (msg) => {
          rec.setError('upstream-reset', msg);
          res.destroy();
          finish();
          resolve();
        };
        upRes.on('error', (err) => broken(String(err?.message || err)));
        upRes.on('aborted', () => broken('upstream aborted the response'));
        res.on('close', () => {
          if (!res.writableFinished) {
            finish();
            resolve();
          }
        });
        upRes.pipe(res);
      });
    };

    if (!identityEncoding(upRes.headers)) return passThrough('encoded');
    const declared = Number(upRes.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_ADAPT_BODY) return passThrough('too-large');

    // Buffer the S response.
    const buffered = await new Promise((resolve) => {
      const chunks = [];
      let size = 0;
      let settled = false;
      const done = (v) => {
        if (settled) return;
        settled = true;
        upRes.removeListener('data', onData);
        resolve(v);
      };
      const onData = (c) => {
        chunks.push(c);
        size += c.length;
        if (size > MAX_ADAPT_BODY) {
          upRes.pause();
          done({ overflow: true, chunks });
        }
      };
      upRes.on('data', onData);
      upRes.on('end', () => done({ body: Buffer.concat(chunks) }));
      upRes.on('error', (err) => done({ error: String(err?.message || err) }));
      upRes.on('aborted', () => done({ error: 'upstream aborted the response' }));
      res.on('close', () => {
        if (clientGone) done({ gone: true });
      });
    });
    if (buffered.gone) {
      rec.setError('client-aborted', 'client closed the connection before the response completed');
      finish();
      return;
    }
    if (buffered.error) {
      finish();
      rec.setError('upstream-reset', buffered.error);
      sendProxyError(req, res, rec, 502, 'upstream-reset', buffered.error, base);
      return;
    }
    if (buffered.overflow) return passThrough('too-large', buffered.chunks);

    // Convert the S response to the T response schema of its status.
    const status = upRes.statusCode;
    let outBody = buffered.body;
    const head = req.method === 'HEAD';
    const tResp = responseForStatus(op.target?.responses, status);
    const sResp = responseForStatus(op.supported?.responses, status);
    if (!head && !NO_BODY_STATUS.has(status) && outBody.length && tResp?.schema) {
      let parsed;
      let ok = isJsonType(upRes.headers['content-type']) || !upRes.headers['content-type'];
      if (ok) {
        try {
          parsed = JSON.parse(outBody.toString('utf8'));
        } catch {
          ok = false;
        }
      }
      if (!ok) {
        transform.push({ where: 'response', path: '', action: 'failed', reason: 'not-json' });
      } else {
        const out = transformValue(parsed, tResp.schema, { models: tModels, enumMap, sourceSchema: sResp?.schema });
        for (const e of out.transform) transform.push({ where: 'response', ...e });
        if (out.failed && policies.strictTransform === true) {
          finish();
          rec.setError('adapt-failed', 'the target response could not be converted to the T schema');
          const failed = jsonAnswer(proto, 502, { code: 'adapt-failed', message: 'the target response could not be converted to the T schema' });
          sendLocal(req, res, rec, failed, base);
          return;
        }
        const value = out.failed ? fillFailed(out.value, out.transform, tResp.schema, tModels) : out.value;
        outBody = Buffer.from(JSON.stringify(value));
        if (!outHeaders['content-type']) outHeaders['content-type'] = tResp.contentType || 'application/json';
      }
    }
    if (NO_BODY_STATUS.has(status)) {
      delete outHeaders['content-length'];
      outBody = Buffer.alloc(0);
    } else if (!head) {
      outHeaders['content-length'] = String(outBody.length);
    }

    // Response validation of the converted answer (against T for adapted operations).
    const tee = createTee(maxBodyOf(plan));
    tee.add(outBody);
    const resV = responseValidation(match, status, outHeaders, tee, req.method);
    if (resV) validation.push(...resV);

    finish();
    rec.setResponse(status, outHeaders);
    if (!head && outBody.length) rec.addResponseChunk(outBody);
    try {
      writeHeadTo(res, status, upRes.statusMessage, outHeaders);
      res.end(head || !outBody.length ? undefined : outBody);
    } catch (err) {
      rec.setError('proxy-error', String(err?.message || err));
      res.destroy();
    }
  }

  function handleHttp(ctx) {
    ctx.match = { decision: 'passthrough', decidedBy: 'policy' };
    ctx.decision = 'passthrough';
    ctx.rec.setDecision(ctx.match);
    return forward(ctx, ctx.req.url);
  }

  /** Matcher used for protocol selection (a live matcher without selectProtocol falls back to the plan's). */
  function selectorFor(plan) {
    const m = matcherFor(plan);
    if (m && typeof m.selectProtocol === 'function') return m;
    if (!fallbackMatchers.has(plan)) fallbackMatchers.set(plan, createMatcher(plan));
    return fallbackMatchers.get(plan);
  }

  const dispatchPlans = new WeakMap();
  /** Whether the plan has JSON-RPC or WebSocket protocols (otherwise every request takes the REST path). */
  function needsDispatch(plan) {
    if (!plan || typeof plan !== 'object') return false;
    let v = dispatchPlans.get(plan);
    if (v === undefined) {
      v = (plan.protocols || []).some((p) => p && (p.type === 'jsonrpc' || p.type === 'websocket'));
      dispatchPlans.set(plan, v);
    }
    return v;
  }

  /**
   * Listener helpers handed to the JSON-RPC and WebSocket handlers (built once per listener).
   * capture / matcher / validator are getters returning the objects of the current plan.
   */
  function makeHelpers(listener) {
    return {
      listener,
      targetHost,
      agent,
      sockets,
      get capture() {
        return captureFor(planOf());
      },
      get matcher() {
        return selectorFor(planOf());
      },
      get validator() {
        return current(deps.validator);
      },
      metrics: deps.metrics,
      ingest: deps.ingest,
      /** §X7: whether the Target is being swapped (deps.swapping; absent = false). */
      swapping: () => isSwapping(),
      /** §X2: random source for latency / fault draws (undefined = Math.random). */
      get random() {
        return randomSource();
      },
      completeExchange: (rec) => completeExchange(deps, rec),
      /** §X5 Target pool (null with a single Target) and the failover runner (see viaTargets). */
      targets: replicaPool,
      viaTargets,
      /** §X6: h2c session pool when the listener's serve sets http2 (null otherwise). */
      h2: h2Of(listener),
      /**
       * Starts one upstream request (http.ClientRequest-like): h2c when `h2` (default: the listener's h2c pool) is
       * set, else node:http with `o.agent`. Used by the JSON-RPC handler (§X6).
       */
      startUpstreamRequest: (o, h2 = h2Of(listener)) => startUpstreamRequest(h2, o),
      /** Event `listener` info ({ port }) of a request on this listener (§X3 replay). */
      listenerInfo: (socket) => listenerInfoOf(listener, socket),
      // Calls aimed at the Target (host === targetHost) go through the replica pool (§X5) and, on an http2 listener,
      // over h2c (§X6).
      forwardHttp: (o) =>
        forwardHttp(
          o && o.host === targetHost
            ? {
                ...o,
                ...(o.targets === undefined ? { targets: replicaPool } : {}),
                ...(o.h2 === undefined ? { h2: h2Of(listener) } : {}),
              }
            : o,
        ),
      pipeUpgrade: (o) => pipeUpgrade(o && o.host === targetHost && o.targets === undefined ? { ...o, targets: replicaPool } : o),
      readBody,
      sendLocal,
      sendProxyError,
      responseHeaders,
      upstreamTimeoutOf,
      maxBodyOf,
      rejectResponse,
      synthesize,
      synthesizeRpc,
      upstreamRequestHeaders,
      downstreamResponseHeaders,
      splitUrl,
      parseQuery,
      planOf,
      serviceIdOf,
      captureFor,
      matcherFor: selectorFor,
    };
  }

  /**
   * Picks the handler of a request on a 'protocol' listener (FR-5.4). Reads the body first when
   * protocols sharing the base path can only be told apart by it (ctx.body then holds it).
   * @returns {Promise<Function|null>} handler(ctx) or null when the request was already answered.
   */
  async function selectHandler(ctx, h) {
    const { req, res, rec, plan, listener } = ctx;
    let sel;
    try {
      sel = selectorFor(plan).selectProtocol({ method: req.method, url: req.url, headers: req.headers, port: listener.port });
    } catch (err) {
      rec.setError('matcher-error', String(err?.message || err));
      return handleProtocol;
    }
    if (sel?.needsBody) {
      const body = await readBody(req, rec, MAX_SIMULATE_BODY);
      if (body.aborted && res.destroyed) return null;
      if (body.overflow) {
        sendProxyError(req, res, rec, 413, 'payload-too-large', `request body exceeds ${MAX_SIMULATE_BODY} bytes`, responseHeaders(plan, rec, ctx.decision));
        return null;
      }
      ctx.body = body.body;
      sel = selectorFor(plan).selectProtocolByBody(body.body, sel.candidates);
    }
    ctx.protocol = sel?.protocol ?? null;
    if (sel?.type === 'jsonrpc') return (c) => handleJsonRpc(c, h);
    return handleProtocol;
  }

  function onRequest(listener, h, req, res) {
    // §X6/§K2: an HTTP/2 request has :authority instead of host; the decision path (matcher, upstream headers,
    // capture) sees it as host.
    if (req.httpVersionMajor === 2 && req.headers.host === undefined && req.headers[':authority']) {
      req.headers.host = req.headers[':authority'];
    }
    const plan = planOf();
    let capture;
    try {
      capture = captureFor(plan);
    } catch {
      capture = createCapture({}, { serviceId: serviceIdOf(plan), runId: cfg.runId });
    }
    const { path, query } = splitUrl(req.url);
    const serviceId = serviceIdOf(plan);
    const peerFrom = capture.peerOf(req.socket.remoteAddress);
    const rec = capture.startHttp({
      method: req.method,
      path,
      query,
      headers: req.headers,
      direction: 'ingress',
      kind: 'http',
      peer: { from: peerFrom, to: serviceId },
      replayOf: trustedReplayOf(req),
      httpVersion: req.httpVersion,
      // §X7: requests of the TLS expose listener carry tls { sni, version, mode: 'terminate' }.
      tls: tlsInfoOfRequest(req),
      // §X3: the listener port, used by replay to send the request back to the same listener.
      listener: listenerInfoOf(listener, req.socket),
    });
    const ctx = {
      req,
      res,
      rec,
      plan,
      listener,
      protocol: null,
      query,
      peerFrom,
      traceId: rec.traceId,
      match: null,
      decision: 'passthrough',
    };
    let run;
    if (listener.mode === 'http') run = handleHttp(ctx);
    else if (!needsDispatch(plan)) run = handleProtocol(ctx);
    else run = selectHandler(ctx, h).then((handler) => (handler ? handler(ctx) : undefined));
    Promise.resolve(run)
      .catch((err) => {
        if (!res.headersSent) {
          sendProxyError(req, res, rec, 500, 'proxy-error', String(err?.message || err), responseHeaders(plan, rec, ctx.decision));
        } else {
          rec.setError('proxy-error', String(err?.message || err));
          res.destroy();
        }
      })
      .then(() => completeExchange(deps, rec));
  }

  /** Today's raw upgrade passthrough (one 'http' event for the whole connection). */
  function passthroughUpgrade(listener, plan, req, socket, head) {
    const capture = captureFor(plan);
    const { path, query } = splitUrl(req.url);
    const rec = capture.startHttp({
      method: req.method,
      path,
      query,
      headers: req.headers,
      direction: 'ingress',
      kind: 'http',
      peer: { from: capture.peerOf(socket.remoteAddress), to: serviceIdOf(plan) },
      replayOf: trustedReplayOf(req),
      tls: tlsInfoOfRequest(req),
      listener: listenerInfoOf(listener, socket),
    });
    rec.setDecision({ decision: 'passthrough', decidedBy: 'policy', reason: 'upgrade' });
    pipeUpgrade({
      req,
      socket,
      head,
      host: targetHost,
      port: listener.targetPort,
      targets: replicaPool,
      rec,
      setHeaders: { 'x-air-trace-id': rec.traceId },
      responseHeaders: responseHeaders(plan, rec, 'passthrough'),
      overrideResponseHeaders: true,
      timeoutMs: upstreamTimeoutOf(plan),
      sockets,
      metrics: deps.metrics,
      onDone: () => completeExchange(deps, rec),
    });
  }

  function onUpgrade(listener, h, req, socket, head) {
    const plan = planOf();
    if (listener.mode === 'protocol' && needsDispatch(plan)) {
      let sel = null;
      try {
        sel = selectorFor(plan).selectProtocol({ method: req.method, url: req.url, headers: req.headers, port: listener.port });
      } catch {
        sel = null;
      }
      if (sel?.type === 'websocket') {
        const capture = captureFor(plan);
        const ctx = {
          req,
          socket,
          head,
          plan,
          listener,
          protocol: sel.protocol,
          query: splitUrl(req.url).query,
          peerFrom: capture.peerOf(socket.remoteAddress),
          traceId: capture.traceId(req.headers),
          // §X7 / §X3: TLS info and listener port of the handshake request (ws-connection / ws-message events).
          tls: tlsInfoOfRequest(req),
          listenerInfo: listenerInfoOf(listener, socket),
        };
        const fail = () => {
          if (!socket.destroyed) socket.destroy();
        };
        try {
          Promise.resolve(handleWsUpgrade(ctx, h)).catch(fail);
        } catch {
          fail();
        }
        return;
      }
    }
    passthroughUpgrade(listener, plan, req, socket, head);
  }

  /** Closes the sniffing listeners, every accepted connection (HTTP/1.1, HTTP/2, upgraded) and the h2c sessions. */
  async function closeListeners() {
    for (const s of rawSockets) s.destroy();
    rawSockets.clear();
    for (const s of protocolServers) {
      s.closeAllConnections?.();
      // Not listening themselves: close() only stops node:http's connection tracking timer.
      s.close(() => {});
    }
    h2Pool.close();
    await passthroughRelay?.close();
    await closeAll(servers, sockets, agent);
  }

  /**
   * §X7: TLS listener of a `tls: terminate` serve on the expose (ctl) address. The certificate is the service's own
   * leaf (SNI of another service with material in the TLS directory is honoured too); after the handshake the socket
   * goes to the same HTTP/1.1 server or, when ALPN chose h2, the HTTP/2 server (same handler and decisions).
   * A failed handshake becomes a `tls-handshake-failed` tcp event.
   */
  function makeTlsListener(h1, h2) {
    const server = createTlsTerminator({
      store: tlsStoreOf(deps),
      candidates: () => [serviceIdOf(planOf())],
      alpn: ['h2', 'http/1.1'],
      onSecure: (ts) => {
        rawSockets.add(ts);
        ts.once('close', () => rawSockets.delete(ts));
        if (ts.alpnProtocol === 'h2') h2.emit('connection', ts);
        else h1.emit('connection', ts);
      },
      onError: (err, info) => {
        const plan = planOf();
        let capture;
        try {
          capture = captureFor(plan);
        } catch {
          capture = null;
        }
        emitTlsHandshakeFailure(deps, capture, {
          direction: 'ingress',
          peer: { from: capture && info.address ? capture.peerOf(info.address) : 'unknown', to: serviceIdOf(plan) },
          sni: info.sni,
          mode: 'terminate',
          error: err,
        });
      },
    });
    server.on('connection', (raw) => {
      rawSockets.add(raw);
      raw.once('close', () => rawSockets.delete(raw));
    });
    return server;
  }

  let passthroughRelay = null;

  const plan = planOf();
  const addresses = uniq([ips.sim, ips.ctl]);
  const helpers = [];
  const passthrough = [];
  try {
    for (const l of plan.ingress || []) {
      if (l.mode !== 'protocol' && l.mode !== 'http') continue;
      // §X7: passthrough serves are relayed L4 (the Target serves its own TLS; no HTTP decisions).
      if (l.tls === 'passthrough') {
        passthrough.push(l);
        continue;
      }
      const listener = { port: l.port, mode: l.mode, targetPort: l.targetPort ?? l.port };
      if (l.http2 === true) listener.http2 = true;
      if (l.tls === 'terminate') listener.tls = 'terminate';
      const h = makeHelpers(listener);
      helpers.push(h);
      // §X7: only the expose (ctl) address of a terminate serve speaks TLS; the sim address stays plain HTTP for the
      // peer proxies (their egress terminated the caller's TLS) and the driver.
      const tlsAddress = listener.tls === 'terminate' && ips.ctl && ips.ctl !== ips.sim ? ips.ctl : null;
      let nextAddress = 0;
      const make = () => {
        const address = addresses[nextAddress++];
        const onReq = (req, res) => onRequest(listener, h, req, res);
        const server = http.createServer({ keepAlive: true }, onReq);
        server.on('upgrade', (req, socket, head) => onUpgrade(listener, h, req, socket, head));
        server.on('clientError', (err, socket) => {
          if (socket.writable && !socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
          else socket.destroy();
        });
        // The sniffing listener owns the port: node:http only starts its request/headers timeout tracking on
        // 'listening', so it is started here (M3 timeouts unchanged).
        server.emit('listening');
        // §X6: HTTP/2 prior knowledge on the same port, same handler (compat API) and decisions.
        const h2server = http2.createServer({}, onReq);
        h2server.on('sessionError', () => {});
        protocolServers.push(server, h2server);
        if (tlsAddress && address === tlsAddress) return makeTlsListener(server, h2server);
        return createSniffingServer({ h1: server, h2: h2server, sockets: rawSockets });
      };
      const bound = await listenAll(servers, make, l.port, addresses);
      listener.boundPort = bound;
      listeners.push({
        direction: 'ingress',
        port: bound,
        mode: l.mode,
        ips: addresses,
        ...(listener.http2 ? { http2: true } : {}),
        ...(tlsAddress ? { tls: 'terminate' } : {}),
      });
    }
    if (passthrough.length) {
      passthroughRelay = await startTlsPassthrough(deps, {
        listeners: passthrough.map((l) => ({ port: l.port, targetPort: l.targetPort ?? l.port, mode: l.mode })),
        hosts: addresses,
      });
      listeners.push(...passthroughRelay.listeners);
    }
  } catch (err) {
    await closeListeners();
    throw err;
  }

  let closing = null;
  return {
    listeners,
    /** Listener helper objects handed to the JSON-RPC / WebSocket handlers (one per listener). */
    helpers,
    close() {
      if (!closing) closing = closeListeners();
      return closing;
    },
  };
}
