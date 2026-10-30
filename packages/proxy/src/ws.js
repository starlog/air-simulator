// WebSocket ingress handler (FR-5.3, FR-5-F, AC-12): handshakes on 'protocol' listeners for WebSocket protocols.
//
// The proxy terminates both connections (PRD FR-5-F "WS 연결 처리"):
// - The handshake path is matched to a channel. Removed channels get the reject handshake status,
//   added channels (and every channel of a virtual service) are accepted and synthesized by the
//   proxy, other channels connect to the Target first and then complete the client upgrade with
//   the subprotocol the Target chose. Unknown paths follow unknownPolicy (bypass = raw passthrough).
// - Every message is decided on its own (envelope typed/flat/none, FR-5-F table): forwarded,
//   transformed between the S and T shapes (FR-5-H), answered with a synthesized reply, or dropped.
// - Added server messages are sent by simulation.triggers (onConnect, interval, after).
// - Ping/pong are answered per side (ws), close codes propagate, fragments are reassembled by ws.
// - Events (M2 contract section 4): 'ws-connection' open/closed and one 'ws-message' per message.
// Each connection keeps the plan it started with (FR-5.5).
import { WebSocketServer, WebSocket } from 'ws';
import { wrapEnvelope, DEFAULT_WIRE } from 'protocol-designer/wire';
import { sampleValue } from '@airsim/shared/sample';
import { createMatcher } from './matcher.js';
import { transformMessage, fillFailed } from './transform.js';
import { validateRpcResult } from './validate.js';
import { isConnectError } from './targets.js';
import { tlsInfoOfRequest } from './tls.js';

const SEP = ' › ';
const KEY_RE = /^[+/0-9A-Za-z]{22}==$/;
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade', 'transfer-encoding']);
const MAX_HANDSHAKE_BODY = 64 * 1024;
const OVERRIDE_SOURCES = new Set(['override', 'declared']);
const STATUS_TEXT = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  410: 'Gone',
  426: 'Upgrade Required',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const noop = () => {};

// ── Client-side server (shared, noServer) ────────────────────────────────────

/** Per-request handshake settings read by the shared server hooks: { subprotocol, headers }. */
const pending = new WeakMap();

const wss = new WebSocketServer({
  noServer: true,
  clientTracking: false,
  handleProtocols(protocols, req) {
    const info = pending.get(req);
    const chosen = info?.subprotocol;
    return chosen && protocols.has(chosen) ? chosen : false;
  },
});
wss.on('headers', (headers, req) => {
  const info = pending.get(req);
  for (const [k, v] of Object.entries(info?.headers || {})) if (v !== undefined && v !== null) headers.push(`${k}: ${v}`);
});

// ── Helpers ──────────────────────────────────────────────────────────────────

const matchers = new WeakMap();
/**
 * Matcher bound to the connection's plan (FR-5.5: a connection keeps the plan it started with,
 * even when the live matcher has already been swapped for a newer plan).
 */
function matcherOf(plan) {
  let m = matchers.get(plan);
  if (!m) {
    m = createMatcher(plan || {});
    matchers.set(plan, m);
  }
  return m;
}

function splitUrl(url) {
  const s = String(url || '/');
  const hash = s.indexOf('#');
  const noHash = hash >= 0 ? s.slice(0, hash) : s;
  const q = noHash.indexOf('?');
  if (q < 0) return { path: noHash || '/', query: '' };
  return { path: noHash.slice(0, q) || '/', query: noHash.slice(q + 1) };
}

function headerValue(headers, name) {
  const v = headers?.[name];
  if (v === undefined) return '';
  return Array.isArray(v) ? v.join(', ') : String(v);
}

/** Sec-WebSocket-Protocol offers in client order. */
function offersOf(headers) {
  return headerValue(headers, 'sec-websocket-protocol')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Request headers forwarded to the Target (end-to-end headers only; ws sets the handshake ones). */
function upstreamHeaders(headers, traceId) {
  const drop = new Set(
    headerValue(headers, 'connection')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const l = k.toLowerCase();
    if (v === undefined || HOP_BY_HOP.has(l) || drop.has(l)) continue;
    if (l === 'host' || l === 'content-length' || l === 'x-air-decision' || l === 'x-air-trace-id' || l.startsWith('sec-websocket-')) continue;
    out[l] = v;
  }
  out['x-air-trace-id'] = traceId;
  // The offers are sent as a plain header so a Target that picks none is accepted (RFC 6455 4.1).
  const offers = offersOf(headers);
  if (offers.length) out['sec-websocket-protocol'] = offers.join(', ');
  return out;
}

/** Writes a complete HTTP response on a raw (not upgraded) socket and closes it. */
function writeRaw(socket, status, headers = {}, body) {
  const buf = body === undefined || body === null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const lines = [`HTTP/1.1 ${status} ${STATUS_TEXT[status] || 'Error'}`];
  const skip = new Set(['content-length', 'connection', 'transfer-encoding']);
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || v === null || skip.has(k.toLowerCase())) continue;
    for (const one of Array.isArray(v) ? v : [v]) lines.push(`${k}: ${one}`);
  }
  lines.push(`content-length: ${buf.length}`, 'connection: close');
  try {
    if (!socket.destroyed && socket.writable) socket.end(Buffer.concat([Buffer.from(`${lines.join('\r\n')}\r\n\r\n`, 'latin1'), buf]));
    else socket.destroy();
  } catch {
    socket.destroy();
  }
  const t = setTimeout(() => socket.destroy(), 2000);
  t.unref?.();
}

/** A close code that may be sent in a close frame (1005/1006/1015 are local-only). */
function sendableCode(code) {
  return Number.isInteger(code) && ((code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999));
}

/** Closes a ws with the code/reason of the other side (or a plain close when the code cannot be sent). */
function propagateClose(ws, code, reason) {
  if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) return;
  try {
    if (sendableCode(code)) ws.close(code, Buffer.byteLength(reason || '') <= 123 ? reason || '' : '');
    else if (code === 1006) ws.terminate();
    else ws.close();
  } catch {
    ws.terminate();
  }
}

function modelsOf(protocol, side) {
  return (side === 'target' ? protocol?.targetModels : protocol?.supportedModels) || [];
}

/**
 * Parses a text frame with the plan's wire settings.
 * @returns {{ ok: true, doc, name, payload } | { ok: false, message }}
 */
function parseEnvelope(text, wire, noneName) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    return { ok: false, message: `invalid JSON: ${err.message}` };
  }
  const w = { ...DEFAULT_WIRE, ...(wire || {}) };
  if (w.envelope === 'none') {
    if (!noneName) return { ok: false, message: 'no message is defined for this channel direction' };
    return { ok: true, doc, name: noneName, payload: doc };
  }
  if (!isObj(doc) || typeof doc[w.typeField] !== 'string' || doc[w.typeField] === '') {
    return { ok: false, message: `missing "${w.typeField}" in the ${w.envelope} envelope` };
  }
  const name = doc[w.typeField];
  if (w.envelope === 'flat') {
    const payload = { ...doc };
    delete payload[w.typeField];
    return { ok: true, doc, name, payload };
  }
  return { ok: true, doc, name, payload: doc[w.dataField] };
}

/** Re-wraps a payload in the envelope of the original frame (typed envelopes keep their other members). */
function rewrap(parsed, name, payload, wire) {
  const w = { ...DEFAULT_WIRE, ...(wire || {}) };
  if (w.envelope === 'typed' && isObj(parsed.doc)) return { ...parsed.doc, [w.typeField]: name, [w.dataField]: payload };
  return wrapEnvelope(name, payload, w);
}

/** Copies same-named top-level scalars of the triggering payload into a synthesized reply. */
function echoPayload(sample, source) {
  if (!isObj(sample) || !isObj(source)) return sample;
  for (const [k, v] of Object.entries(source)) {
    if (!(k in sample)) continue;
    const cur = sample[k];
    if (cur !== null && typeof cur !== 'object' && typeof cur === typeof v) sample[k] = v;
  }
  return sample;
}

const msgValidators = new WeakMap();
/** JSON Schema violations of a payload against a Designer message spec (where: 'request' | 'response'). */
function validateMessage(spec, payload, models, where, against) {
  if (!spec || !spec.payload) return [];
  let method = msgValidators.get(spec);
  if (!method) {
    method = { name: spec.name, params: [], result: { schema: spec.payload } };
    msgValidators.set(spec, method);
  }
  try {
    return validateRpcResult(method, payload, { models }).map((v) => ({
      against,
      where,
      path: String(v.path || '').replace(/^\/result/, '') || '/',
      message: v.message,
    }));
  } catch (err) {
    return [{ against, where, skipped: true, reason: 'error', message: String(err?.message || err) }];
  }
}

// ── Handler ──────────────────────────────────────────────────────────────────

/**
 * Handles an HTTP upgrade (Upgrade: websocket) addressed to a WebSocket protocol.
 * @param {object} ctx { req, socket, head, plan, listener, protocol, query, peerFrom, traceId }
 * @param {object} h Listener helpers built by startIngress (capture, pipeUpgrade, completeExchange, ...).
 * @returns {void}
 */
export function handleWsUpgrade(ctx, h) {
  const { req, socket, head, plan, listener, protocol } = ctx;
  const policies = plan?.policies || {};
  const capture = h.captureFor ? h.captureFor(plan) : h.capture;
  const matcher = matcherOf(plan);
  const { path, query } = splitUrl(req.url);
  const serviceId = h.serviceIdOf ? h.serviceIdOf(plan) : plan?.serviceId ?? null;
  const peer = { from: ctx.peerFrom ?? capture.peerOf(socket.remoteAddress), to: serviceId };
  const traceId = ctx.traceId || capture.traceId(req.headers);
  const emit = (event) => h.completeExchange({ finish: () => event });

  let ch = null;
  try {
    ch = matcher.matchChannel(protocol, path);
  } catch {
    ch = null;
  }

  // Unknown channel path: unknownPolicy (bypass = raw passthrough, reject = handshake reject).
  if (!ch) {
    const decision = policies.unknownPolicy === 'reject' ? 'reject' : 'bypass';
    if (decision === 'bypass') {
      rawPassthrough(ctx, h, capture, peer, traceId);
      return;
    }
  }

  const channel = ch ? ch.channel : { address: path, classification: 'unknown' };
  const conn = capture.openConnection({
    direction: 'ingress',
    peer,
    traceId,
    request: { method: req.method || 'GET', path, query, headers: req.headers },
    replayOf: null,
    ...transportOf(ctx, h),
  });
  const virtual = !protocol?.supported;
  const synthetic = !!ch && (channel.classification === 'added' || virtual);
  let decision;
  let decidedBy = ch?.decidedBy || 'classification';
  let reason = ch?.reason ?? null;
  if (!ch) {
    decision = 'reject';
    decidedBy = 'policy';
    reason = 'unknown-operation';
  } else if (ch.decision === 'reject') {
    decision = 'reject';
  } else if (channel.classification === 'removed') {
    decision = 'reject';
    reason = reason ?? 'channel-removed';
  } else if (synthetic) {
    decision = 'simulate';
    reason = reason ?? (virtual ? 'virtual-service' : 'channel-added');
  } else {
    decision = 'bypass';
  }
  conn.setDecision({
    decision,
    classification: channel.classification,
    decidedBy,
    reason,
    operationKey: channel.address,
    routeKey: channel.address,
    protocol,
    declared: !!ch,
    legacyPath: ch?.legacyPath,
  });
  if (ch && ch.upstreamPath && decision === 'bypass') {
    const to = ch.upstreamPath + (query ? `?${query}` : '');
    if (to !== req.url) conn.event.rewrite = { from: path, to };
  }
  const respHeaders = h.responseHeaders(plan, { traceId: conn.traceId }, decision);

  const fail = (status, headers, body, code, message) => {
    conn.setResponse(status, { ...headers, ...respHeaders });
    if (code) conn.setError(code, message);
    writeRaw(socket, status, { ...headers, ...respHeaders }, body);
    emit(conn.closedEvent({}));
  };

  // Removed channel (or legacy path rejected, or unknown path with unknownPolicy reject).
  if (decision === 'reject') {
    const out = h.rejectResponse('websocket', policies.rejectResponse);
    fail(out.status, out.headers || {}, out.body, null);
    return;
  }

  // The client handshake must be valid before a Target connection is opened.
  const key = headerValue(req.headers, 'sec-websocket-key');
  const version = headerValue(req.headers, 'sec-websocket-version');
  if (String(req.method || 'GET').toUpperCase() !== 'GET' || !KEY_RE.test(key.trim()) || (version !== '13' && version !== '8')) {
    fail(400, { 'content-type': 'application/json' }, JSON.stringify({ error: 'invalid-handshake', message: 'missing or invalid WebSocket handshake headers' }), 'invalid-handshake', 'missing or invalid Sec-WebSocket-Key / Sec-WebSocket-Version');
    return;
  }

  h.sockets?.add(socket);
  let clientGone = false;
  const onEarlyClose = () => {
    clientGone = true;
    h.sockets?.delete(socket);
  };
  socket.on('error', noop);
  socket.once('close', onEarlyClose);

  const offers = offersOf(req.headers);
  const session = { ctx, h, plan, protocol, policies, capture, matcher, channel, ch, conn, peer, emit, synthetic };

  const accept = (subprotocol, upstream) => {
    if (clientGone || socket.destroyed || !socket.readable || !socket.writable) {
      h.sockets?.delete(socket);
      if (upstream) upstream.terminate();
      if (!socket.destroyed) socket.destroy();
      return;
    }
    socket.removeListener('close', onEarlyClose);
    pending.set(req, { subprotocol: subprotocol || null, headers: respHeaders });
    try {
      wss.handleUpgrade(req, socket, head, (client) => {
        pending.delete(req);
        conn.setSubprotocol(client.protocol || null);
        conn.setResponse(101, { upgrade: 'websocket', connection: 'Upgrade', ...(client.protocol && { 'sec-websocket-protocol': client.protocol }), ...respHeaders });
        runConnection(session, client, upstream);
      });
    } catch (err) {
      pending.delete(req);
      h.sockets?.delete(socket);
      if (upstream) upstream.terminate();
      conn.setError('proxy-error', String(err?.message || err));
      if (!socket.destroyed) socket.destroy();
      emit(conn.closedEvent({}));
    }
  };

  if (synthetic) {
    accept(offers[0] || null, null);
    return;
  }

  // Target first (FR-5-F 1-2): connect, then complete the client upgrade with its subprotocol.
  // §X5: with replicas the Target is picked from the pool (conn.target); a refused connect fails over once.
  const pool = h.targets && h.targets.size > 1 && typeof h.targets.pick === 'function' ? h.targets : null;
  let target = { host: h.targetHost, port: listener.targetPort, replica: null };
  let failedOver = false;
  let upstream;
  let chosen = null;
  let settled = false;
  const started = Date.now();
  const handshakeFailed = (status, headers, body, code, message) => {
    if (settled) return;
    settled = true;
    socket.removeListener('close', onEarlyClose);
    h.sockets?.delete(socket);
    conn.event.timing.upstreamMs = Date.now() - started;
    if (clientGone) {
      conn.setError(code, message);
      emit(conn.closedEvent({}));
      return;
    }
    fail(status, headers, body, code, message);
  };
  const connectTarget = () => {
    if (pool) {
      const t = pool.pick();
      target = { host: t.host, port: t.port ?? listener.targetPort, replica: t.replica };
      conn.setTarget?.({ replica: t.replica, host: t.host });
    }
    const hostPart = target.host.includes(':') ? `[${target.host}]` : target.host;
    const url = `ws://${hostPart}:${target.port}${ch.upstreamPath}${query ? `?${query}` : ''}`;
    let ws;
    try {
      ws = new WebSocket(url, {
        headers: upstreamHeaders(req.headers, conn.traceId),
        handshakeTimeout: h.upstreamTimeoutOf(plan),
        followRedirects: false,
      });
    } catch (err) {
      settled = true;
      socket.removeListener('close', onEarlyClose);
      h.sockets?.delete(socket);
      fail(502, { 'content-type': 'application/json' }, JSON.stringify({ error: 'upstream-handshake-failed', message: String(err?.message || err) }), 'upstream-handshake-failed', String(err?.message || err));
      return false;
    }
    upstream = ws;
    ws.on('upgrade', (res) => {
      const p = res.headers['sec-websocket-protocol'];
      chosen = p === undefined ? null : String(p).trim();
      if (chosen && !offers.includes(chosen)) {
        // Not one of the client's offers: fail like a client would.
        ws.terminate();
        handshakeFailed(502, { 'content-type': 'application/json' }, JSON.stringify({ error: 'upstream-handshake-failed', message: `Target chose subprotocol "${chosen}" that was not offered` }), 'upstream-handshake-failed', `Target chose subprotocol "${chosen}" that was not offered`);
        return;
      }
      // ws was not told about the offers (they travel as a plain header): hide the choice from its check.
      delete res.headers['sec-websocket-protocol'];
    });
    ws.on('unexpected-response', (upReq, res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size <= MAX_HANDSHAKE_BODY) chunks.push(c);
      });
      const done = () => {
        upReq.destroy();
        const headers = {};
        for (const [k, v] of Object.entries(res.headers)) {
          const l = k.toLowerCase();
          if (HOP_BY_HOP.has(l) || l === 'content-length' || l === 'x-air-decision' || l === 'x-air-trace-id') continue;
          headers[l] = v;
        }
        const message = `Target answered the WebSocket handshake with ${res.statusCode}`;
        handshakeFailed(res.statusCode || 502, headers, Buffer.concat(chunks), 'upstream-handshake-failed', message);
      };
      res.once('end', done);
      res.once('error', done);
      res.once('aborted', done);
    });
    ws.on('error', (err) => {
      if (settled || ws !== upstream) return;
      // §X5: the replica refused the connection (handshake not sent): skip it and connect once to the next one.
      if (pool && !failedOver && isConnectError(err)) {
        failedOver = true;
        pool.markDown(target.replica);
        connectTarget();
        return;
      }
      const msg = String(err?.message || err);
      const timeout = /timed out/i.test(msg);
      const refused = err?.code ? `${err.code} ${target.host}:${target.port}` : msg;
      const code = timeout ? 'upstream-timeout' : err?.code ? 'upstream-refused' : 'upstream-handshake-failed';
      handshakeFailed(timeout ? 504 : 502, { 'content-type': 'application/json' }, JSON.stringify({ error: code, message: refused }), code, refused);
    });
    ws.once('open', () => {
      if (settled) {
        ws.terminate();
        return;
      }
      settled = true;
      conn.event.timing.upstreamMs = Date.now() - started;
      if (clientGone) {
        ws.terminate();
        emit(conn.closedEvent({}));
        return;
      }
      accept(chosen, upstream);
    });
    return true;
  };
  if (!connectTarget()) return;
  // Client went away while the Target handshake was in flight.
  socket.once('close', () => {
    if (!settled) {
      settled = true;
      upstream.terminate();
      conn.setError('client-closed', 'client closed the connection during the Target handshake');
      emit(conn.closedEvent({}));
    }
  });
}

/** Unknown path with unknownPolicy bypass: today's raw passthrough (one 'http' event). */
function rawPassthrough(ctx, h, capture, peer, traceId) {
  const { req, socket, head, plan, listener } = ctx;
  const { path, query } = splitUrl(req.url);
  const rec = capture.startHttp({
    method: req.method,
    path,
    query,
    headers: req.headers,
    direction: 'ingress',
    kind: 'http',
    traceId,
    peer,
    ...transportOf(ctx, h),
  });
  rec.setDecision({ decision: 'bypass', classification: 'unknown', decidedBy: 'policy', reason: 'unknown-operation' });
  h.pipeUpgrade({
    req,
    socket,
    head,
    host: h.targetHost,
    port: listener.targetPort,
    rec,
    setHeaders: { 'x-air-trace-id': rec.traceId },
    responseHeaders: h.responseHeaders(plan, rec, 'bypass'),
    overrideResponseHeaders: true,
    timeoutMs: h.upstreamTimeoutOf(plan),
    sockets: h.sockets,
    metrics: h.metrics,
    onDone: () => h.completeExchange(rec),
  });
}

// ── Connection registry (§X8) ────────────────────────────────────────────────

/**
 * Transport fields shared by the events of one handshake (M4 §X7 `tls`, §X3 `listener`): taken from ctx (set by
 * ingress) or derived from the request / listener helpers. Absent fields keep M3 event shapes.
 */
function transportOf(ctx, h) {
  const out = {};
  const tls = ctx.tls !== undefined ? ctx.tls : tlsInfoOfRequest(ctx.req);
  if (tls) out.tls = tls;
  let listener = ctx.listenerInfo;
  if (listener === undefined && typeof h?.listenerInfo === 'function') {
    try {
      listener = h.listenerInfo(ctx.socket);
    } catch {
      listener = undefined;
    }
  }
  if (listener) out.listener = listener;
  return out;
}

/** Open (accepted) WebSocket connections of this proxy process: connectionId -> { protocol, channel, matcher, sendSynthesized }. */
const connections = new Map();

function injectError(code, detail) {
  // The control channel acks only err.message, so the message is the machine-readable code.
  const err = new Error(code);
  err.code = code;
  err.detail = detail;
  return err;
}

/**
 * Sends a server message to the client of an open connection (control command 'ws.inject', §X8).
 * The frame is recorded as a 'ws-message' event with decision 'simulate', decidedBy 'override',
 * reason 'injected'.
 * @param {object} cmd { connectionId, message: '<channel> › <message>' (or the bare message name), payload?, frame?,
 *   replayOf? } payload replaces the T sample of the message when given. frame (§X3 replay) is a whole recorded
 *   frame text (envelope included): its payload is unwrapped with the connection's wire settings and used when
 *   payload is not given. replayOf (§X3) records the event as a replay of that event (reason 'replay').
 * @returns {{ eventId: string }}
 * @throws {Error} code 'connection-not-found' | 'message-not-server-direction' | 'message-not-found' | 'invalid-frame'
 */
export function injectMessage({ connectionId, message, payload, frame, replayOf } = {}) {
  const entry = connectionId === undefined || connectionId === null ? null : connections.get(String(connectionId));
  if (!entry) throw injectError('connection-not-found', `no open WebSocket connection ${connectionId}`);
  const text = String(message ?? '').trim();
  const at = text.lastIndexOf(SEP.trim());
  const channelAddress = at >= 0 ? text.slice(0, at).trim() : entry.channel.address;
  const name = at >= 0 ? text.slice(at + SEP.trim().length).trim() : text;
  if (!name) throw injectError('message-not-found', 'message is required ("<channel> › <message>")');
  if (channelAddress !== entry.channel.address) {
    throw injectError('message-not-found', `connection ${connectionId} is on channel ${entry.channel.address}, not ${channelAddress}`);
  }
  const op = entry.matcher.matchWsMessage(entry.protocol, channelAddress, 'server', name);
  if (!op) {
    if (entry.matcher.matchWsMessage(entry.protocol, channelAddress, 'client', name)) {
      throw injectError('message-not-server-direction', `${channelAddress}${SEP}${name} is sent by the client`);
    }
    throw injectError('message-not-found', `${channelAddress}${SEP}${name} is not a message of this channel`);
  }
  let value = payload;
  if (value === undefined && frame !== undefined && frame !== null) {
    const parsed = parseEnvelope(String(frame), entry.wire, name);
    if (!parsed.ok) throw injectError('invalid-frame', `the recorded frame cannot be unwrapped: ${parsed.message}`);
    if (parsed.name !== name) throw injectError('invalid-frame', `the recorded frame is a ${parsed.name} message, not ${name}`);
    value = parsed.payload;
  }
  const eventId = entry.sendSynthesized(op, replayOf ? 'replay' : 'injected', undefined, {
    payload: value,
    decidedBy: 'override',
    ...(replayOf && { replayOf: String(replayOf) }),
  });
  if (!eventId) throw injectError('message-not-found', `${channelAddress}${SEP}${name} is not defined in the target version`);
  return { eventId };
}

/**
 * Replays a client frame to the Target over an open connection (§X3, control command 'replay' with
 * wsDirection 'client'). The frame takes the path of a frame sent by the client (decision, transform,
 * validation) and is recorded as a 'ws-message' event with replayOf.
 * @param {object} cmd { connectionId, payload: string (text frame) | Buffer/Uint8Array (binary frame), replayOf? }
 * @returns {{ eventId: string }}
 * @throws {Error} code 'connection-not-found' | 'payload-required'
 */
export function replayToTarget({ connectionId, payload, replayOf } = {}) {
  const entry = connectionId === undefined || connectionId === null ? null : connections.get(String(connectionId));
  if (!entry) throw injectError('connection-not-found', `no open WebSocket connection ${connectionId}`);
  if (!entry.open()) throw injectError('connection-not-found', `WebSocket connection ${connectionId} is closing`);
  let data;
  let isBinary;
  if (typeof payload === 'string') {
    data = Buffer.from(payload, 'utf8');
    isBinary = false;
  } else if (Buffer.isBuffer(payload) || payload instanceof Uint8Array) {
    data = Buffer.from(payload);
    isBinary = true;
  } else {
    throw injectError('payload-required', 'payload (frame text or bytes) is required');
  }
  const eventId = entry.replayClient(data, isBinary, replayOf ? String(replayOf) : undefined);
  return { eventId };
}

/** Ids of the open connections in the registry (diagnostics/tests). */
export function openConnectionIds() {
  return [...connections.keys()];
}

// ── Open connection ──────────────────────────────────────────────────────────

function runConnection(s, client, upstream) {
  const { h, plan, protocol, policies, matcher, channel, conn, emit, ctx } = s;
  const wire = protocol?.wire || DEFAULT_WIRE;
  const enumMap = isObj(policies.enumMap) ? policies.enumMap : {};
  const path = splitUrl(ctx.req.url).path;
  const timers = new Set();
  const afterTriggers = new Map();
  let messagesIn = 0;
  let messagesOut = 0;
  let closeInfo = null;
  let connError = null;
  let closed = false;

  h.metrics?.adjust?.('wsConnections', 1);
  h.sockets?.add(ctx.socket);
  emit(conn.openEvent());

  // Messages of this channel per direction (envelope 'none' identifies the single message).
  const channelOps = (protocol?.operations || []).filter((o) => (o.kind ?? 'message') === 'message' && o.match?.channel === channel.address);
  const noneName = (direction, side) => {
    const list = channelOps.filter((o) => (o.match?.direction ?? o.direction) === direction);
    const pick = list.find((o) => o[side]) || list[0];
    return pick ? pick.match?.message ?? pick[side]?.name : null;
  };

  const sendClient = (data, binary = false) => {
    if (client.readyState !== WebSocket.OPEN) return false;
    client.send(data, { binary });
    messagesOut += 1;
    return true;
  };
  const sendUpstream = (data, binary = false) => {
    if (!upstream || upstream.readyState !== WebSocket.OPEN) return false;
    upstream.send(data, { binary });
    return true;
  };

  const startMsg = (wsDirection, wsMessage, body, replayOf) =>
    s.capture.startEvent({
      kind: 'ws-message',
      direction: 'ingress',
      peer: s.peer,
      traceId: conn.traceId,
      connectionId: conn.connectionId,
      ...(replayOf && { replayOf }),
      ...(conn.event.target && { target: conn.event.target }),
      ...(conn.event.tls && { tls: conn.event.tls }),
      ...(conn.event.listener && { listener: conn.event.listener }),
      request: { path, headers: {}, wsDirection, wsMessage, body },
    });

  const opDecision = (op, extra) => ({ operation: op, protocol, classification: op.classification, decidedBy: op.decidedBy, ...extra });
  const unknownDecision = (name, direction, extra) => ({
    protocol,
    operationKey: `${channel.address}${SEP}${name}`,
    routeKey: `${channel.address}|${direction}|${name}`,
    classification: 'unknown',
    decidedBy: 'policy',
    declared: false,
    ...extra,
  });

  /**
   * Sends a synthesized server message (T sample, optional echo) and records its event.
   * opts { payload, decidedBy, replayOf }: an explicit payload replaces the sample (ws.inject, §X8); replayOf marks
   * a replayed server message (§X3).
   * @returns {string|false} The ws-message event id, or false when the op has no T message.
   */
  const sendSynthesized = (op, reason, echoFrom, opts = {}) => {
    const spec = op?.target;
    if (!spec) return false;
    const payload =
      opts.payload !== undefined ? opts.payload : echoPayload(sampleValue(spec.payload, modelsOf(protocol, 'target'), spec.name), echoFrom);
    const text = JSON.stringify(wrapEnvelope(spec.name, payload, wire));
    const erec = startMsg('server', spec.name, text, opts.replayOf);
    const decidedBy = opts.decidedBy || (op.decidedBy === 'override' ? 'override' : 'classification');
    erec.setDecision(opDecision(op, { decision: 'simulate', decidedBy, reason }));
    if (!sendClient(text)) erec.setError('not-sent', 'client connection is not open');
    h.completeExchange(erec);
    return erec.event._id;
  };

  const sendReply = (op, payload) => {
    const replyName = op?.target?.reply;
    if (!replyName) return;
    const replyOp = matcher.matchWsMessage(protocol, channel.address, 'server', replyName);
    if (replyOp) sendSynthesized(replyOp, `reply to ${op.target.name}`, payload);
  };

  const rejectMessage = () => {
    const code = policies.wsRejectClose;
    if (Number.isInteger(code) && sendableCode(code)) {
      closeInfo = closeInfo || { code, reason: 'message removed in the target version', by: 'proxy' };
      propagateClose(client, code, 'message removed in the target version');
      propagateClose(upstream, code, 'message removed in the target version');
    }
  };

  // ── client -> server ──
  /**
   * Decides and relays one client frame. opts.replayOf marks a frame replayed through the control channel
   * (§X3 replayToTarget): it is recorded with replayOf and not counted as a client message.
   * @returns {string} The ws-message event id.
   */
  const onClientMessage = (data, isBinary, opts = {}) => {
    const replayOf = opts.replayOf || undefined;
    if (!replayOf) messagesIn += 1;
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    if (isBinary) {
      const erec = startMsg('client', undefined, buf, replayOf);
      erec.setDecision(unknownDecision('(binary)', 'client', { decision: s.synthetic ? 'simulate' : 'bypass', reason: 'binary-frame' }));
      erec.setError('parse-error', 'binary frame forwarded without a decision');
      if (!s.synthetic) sendUpstream(buf, true);
      h.completeExchange(erec);
      return erec.event._id;
    }
    const text = buf.toString('utf8');
    const parsed = parseEnvelope(text, wire, noneName('client', 'target'));
    if (!parsed.ok) {
      const erec = startMsg('client', undefined, text, replayOf);
      erec.setDecision(unknownDecision('(unparsable)', 'client', { decision: s.synthetic ? 'simulate' : 'bypass', reason: 'parse-error' }));
      erec.setError('parse-error', parsed.message);
      if (!s.synthetic) sendUpstream(text);
      h.completeExchange(erec);
      return erec.event._id;
    }
    const { name, payload } = parsed;
    const erec = startMsg('client', name, text, replayOf);
    const op = matcher.matchWsMessage(protocol, channel.address, 'client', name);
    let pendingReply = null;
    if (!op) {
      const d = s.synthetic ? 'simulate' : policies.unknownPolicy === 'reject' ? 'reject' : 'bypass';
      erec.setDecision(unknownDecision(name, 'client', { decision: d, reason: 'unknown-operation' }));
      if (d === 'bypass') sendUpstream(text);
    } else {
      if (op.target && policies.validateRequests !== 'off') {
        const v = validateMessage(op.target, payload, modelsOf(protocol, 'target'), 'request', 'target');
        if (v.length) erec.setValidation(v);
      }
      const override = OVERRIDE_SOURCES.has(op.decidedBy) ? op.decision : null;
      const cls = op.classification;
      if (s.synthetic || override === 'simulate' || cls === 'added') {
        erec.setDecision(opDecision(op, { decision: 'simulate' }));
        pendingReply = op;
      } else if (override === 'bypass' || (!override && (cls === 'unchanged' || cls === 'cosmetic'))) {
        erec.setDecision(opDecision(op, { decision: 'bypass' }));
        sendUpstream(text);
      } else if (override === 'reject' || cls === 'removed') {
        if (!override && policies.removedPolicy === 'bypass') {
          erec.setDecision(opDecision(op, { decision: 'bypass', decidedBy: 'policy', reason: 'removedPolicy: bypass' }));
          sendUpstream(text);
        } else {
          erec.setDecision(opDecision(op, { decision: 'reject', reason: op.decisionReason ?? 'removed in the target version' }));
          h.completeExchange(erec);
          rejectMessage();
          return erec.event._id;
        }
      } else {
        // changed: changedClientPolicy (FR-5-F).
        const policy = policies.changedClientPolicy || 'forward';
        if (policy === 'simulate') {
          erec.setDecision(opDecision(op, { decision: 'simulate', decidedBy: 'policy', reason: 'changedClientPolicy: simulate' }));
          pendingReply = op;
        } else if (policy === 'drop') {
          erec.setDecision(opDecision(op, { decision: 'reject', decidedBy: 'policy', reason: 'changedClientPolicy: drop' }));
        } else {
          const models = modelsOf(protocol, 'supported');
          const out = transformMessage(payload, op.target, op.supported, { models, enumMap, samplePath: op.supported?.name ?? name });
          erec.setTransform(out.transform);
          if (out.failed) erec.setError('adapt-failed', 'some fields could not be converted to the supported version');
          if (out.failed && policies.strictTransform === true) {
            erec.setDecision(opDecision(op, { decision: 'reject', decidedBy: 'policy', reason: 'strictTransform: adapt-failed' }));
          } else {
            const value = out.failed ? fillFailed(out.value, out.transform, op.supported?.payload, models) : out.value;
            const sent = JSON.stringify(rewrap(parsed, name, value, wire));
            erec.setDecision(opDecision(op, { decision: 'bypass', decidedBy: 'policy', reason: 'changedClientPolicy: forward' }));
            erec.setResponse({ body: sent });
            sendUpstream(sent);
          }
        }
      }
    }
    h.completeExchange(erec);
    if (pendingReply) sendReply(pendingReply, payload);
    // after-triggers of this client message.
    for (const t of afterTriggers.get(`${channel.address}${SEP}${name}`) || []) {
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (!closed) sendSynthesized(t.op, `trigger: after ${t.after}`);
      }, t.delayMs || 0);
      timers.add(timer);
    }
    return erec.event._id;
  };

  // ── server -> client ──
  const onUpstreamMessage = (data, isBinary) => {
    const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    if (isBinary) {
      const erec = startMsg('server', undefined, buf);
      erec.setDecision(unknownDecision('(binary)', 'server', { decision: 'bypass', reason: 'binary-frame' }));
      erec.setError('parse-error', 'binary frame forwarded without a decision');
      sendClient(buf, true);
      h.completeExchange(erec);
      return;
    }
    const text = buf.toString('utf8');
    const parsed = parseEnvelope(text, wire, noneName('server', 'supported'));
    if (!parsed.ok) {
      const erec = startMsg('server', undefined, text);
      erec.setDecision(unknownDecision('(unparsable)', 'server', { decision: 'bypass', reason: 'parse-error' }));
      erec.setError('parse-error', parsed.message);
      sendClient(text);
      h.completeExchange(erec);
      return;
    }
    const { name, payload } = parsed;
    const erec = startMsg('server', name, text);
    const op = matcher.matchWsMessage(protocol, channel.address, 'server', name);
    if (!op) {
      const d = policies.unknownPolicy === 'reject' ? 'reject' : 'bypass';
      erec.setDecision(unknownDecision(name, 'server', { decision: d, reason: 'unknown-operation' }));
      if (d === 'bypass') sendClient(text);
      h.completeExchange(erec);
      return;
    }
    const override = OVERRIDE_SOURCES.has(op.decidedBy) ? op.decision : null;
    const cls = op.classification;
    if (override === 'bypass' || (!override && (cls === 'unchanged' || cls === 'cosmetic' || cls === 'added'))) {
      erec.setDecision(opDecision(op, { decision: 'bypass' }));
      sendClient(text);
    } else if (override === 'reject' || cls === 'removed') {
      if (!override && policies.removedPolicy === 'bypass') {
        erec.setDecision(opDecision(op, { decision: 'bypass', decidedBy: 'policy', reason: 'removedPolicy: bypass' }));
        sendClient(text);
      } else {
        erec.setDecision(opDecision(op, { decision: 'reject', reason: op.decisionReason ?? 'removed in the target version' }));
      }
    } else {
      // changed (or overridden to simulate): changedPushPolicy (FR-5-F).
      const policy = override === 'simulate' ? 'synthesize' : policies.changedPushPolicy || 'synthesize';
      const models = modelsOf(protocol, 'target');
      if (policy === 'drop') {
        erec.setDecision(opDecision(op, { decision: 'reject', decidedBy: 'policy', reason: 'changedPushPolicy: drop' }));
      } else if (policy === 'forward') {
        const v = validateMessage(op.target, payload, models, 'response', 'target');
        if (v.length) erec.setValidation(v);
        erec.setDecision(opDecision(op, { decision: 'bypass', decidedBy: 'policy', reason: 'changedPushPolicy: forward' }));
        sendClient(text);
      } else {
        const out = transformMessage(payload, op.supported, op.target, { models, enumMap, samplePath: op.target?.name ?? name });
        erec.setTransform(out.transform);
        if (out.failed) erec.setError('adapt-failed', 'some fields could not be converted to the target version; filled with target samples');
        const value = out.failed ? fillFailed(out.value, out.transform, op.target?.payload, models) : out.value;
        const sent = JSON.stringify(rewrap(parsed, name, value, wire));
        erec.setDecision(opDecision(op, { decision: 'bypass', decidedBy: override ? op.decidedBy : 'policy', reason: 'changedPushPolicy: synthesize' }));
        erec.setResponse({ body: sent });
        sendClient(sent);
      }
    }
    h.completeExchange(erec);
  };

  // ── connection registry (ws.inject, §X8) ──
  connections.set(conn.connectionId, {
    protocol,
    channel,
    matcher,
    sendSynthesized,
    wire,
    synthetic: !!s.synthetic,
    /** Whether frames can still reach the Target (or the connection is synthesized by the proxy). */
    open: () => !closed && client.readyState === WebSocket.OPEN && (s.synthetic || (!!upstream && upstream.readyState === WebSocket.OPEN)),
    /** §X3: processes a replayed client frame like a frame of the client; returns the event id. */
    replayClient: (data, isBinary, replayOf) => onClientMessage(data, isBinary, { replayOf }),
  });

  // ── close handling ──
  const finish = () => {
    if (closed) return;
    closed = true;
    connections.delete(conn.connectionId);
    for (const t of timers) {
      clearTimeout(t);
      clearInterval(t);
    }
    timers.clear();
    h.sockets?.delete(ctx.socket);
    h.metrics?.adjust?.('wsConnections', -1);
    if (upstream && upstream.readyState !== WebSocket.CLOSED) {
      // Give the Target a moment to finish its closing handshake, then cut it.
      const t = setTimeout(() => upstream.terminate(), 2000);
      t.unref?.();
      upstream.once('close', () => clearTimeout(t));
    }
    emit(
      conn.closedEvent({
        closeCode: closeInfo ? closeInfo.code : null,
        closeReason: closeInfo ? closeInfo.reason : null,
        messagesIn,
        messagesOut,
        ...(connError && { error: connError }),
      }),
    );
  };

  client.on('message', (data, isBinary) => {
    try {
      onClientMessage(data, isBinary);
    } catch (err) {
      connError = connError || { code: 'proxy-error', message: String(err?.message || err) };
    }
  });
  client.on('error', (err) => {
    connError = connError || { code: 'client-error', message: String(err?.message || err) };
  });
  client.on('close', (code, reasonBuf) => {
    const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf || '');
    if (!closeInfo) closeInfo = { code, reason, by: 'client' };
    propagateClose(upstream, code, reason);
    finish();
  });

  if (upstream) {
    upstream.on('message', (data, isBinary) => {
      try {
        onUpstreamMessage(data, isBinary);
      } catch (err) {
        connError = connError || { code: 'proxy-error', message: String(err?.message || err) };
      }
    });
    upstream.on('error', (err) => {
      connError = connError || { code: 'upstream-reset', message: String(err?.message || err) };
    });
    upstream.on('close', (code, reasonBuf) => {
      const reason = Buffer.isBuffer(reasonBuf) ? reasonBuf.toString('utf8') : String(reasonBuf || '');
      if (!closeInfo) closeInfo = { code, reason, by: 'target' };
      propagateClose(client, code, reason);
    });
  }

  // ── triggers (added server messages of this channel) ──
  for (const op of channelOps) {
    if ((op.match?.direction ?? op.direction) !== 'server' || !Array.isArray(op.triggers) || !op.triggers.length || !op.target) continue;
    for (const t of op.triggers) {
      if (t.onConnect) {
        sendSynthesized(op, 'trigger: onConnect');
      } else if (Number.isFinite(t.intervalMs) && t.intervalMs > 0) {
        const timer = setInterval(() => {
          if (!closed) sendSynthesized(op, `trigger: interval ${t.intervalMs} ms`);
        }, t.intervalMs);
        timers.add(timer);
      } else if (typeof t.after === 'string') {
        if (!afterTriggers.has(t.after)) afterTriggers.set(t.after, []);
        afterTriggers.get(t.after).push({ op, after: t.after, delayMs: Number(t.delayMs) || 0 });
      }
    }
  }
}
