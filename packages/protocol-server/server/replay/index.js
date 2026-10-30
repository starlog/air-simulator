// Event replay (docs/m4-contracts.md §S1): re-sends a recorded ingress request (http / jsonrpc / jsonrpc-batch)
// or WebSocket message through the event's service proxy (control command 'replay', §X3).
//
// The request handed to the proxy is built by the pure buildReplayRequest(): masked headers (a value containing
// '****', see packages/proxy/src/capture.js maskHeaders) and hop-by-hop headers are dropped and listed in
// skippedHeaders; the body is the inline captured body when it is complete, else the full body stored in GridFS
// (ctx.bodies, request.bodyRef), else the replay is refused with 409 body-truncated.
import { isUtf8 } from 'node:buffer';
import { HttpError } from '../errors.js';

/** Ack timeout of the 'replay' control command (§S1). */
export const REPLAY_TIMEOUT_MS = 15000;

/** Run statuses that accept a replay. */
export const REPLAYABLE_STATUSES = Object.freeze(['running', 'degraded']);

/** Event kinds that can be replayed. http/jsonrpc kinds must be ingress events. */
export const REPLAYABLE_KINDS = Object.freeze(['http', 'jsonrpc', 'jsonrpc-batch', 'ws-message']);

/** Hop-by-hop headers (RFC 9110 §7.6.1 plus the legacy proxy ones); never replayed. */
export const HOP_BY_HOP_HEADERS = Object.freeze([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** Marker of a masked header value (capture.js maskHeaders: `Bearer ****abcd`, `****`). */
const MASK_MARKER = '****';

/** Text the proxy stores when a JSON body could not be redacted (capture.js BODY_OMITTED). */
const BODY_OMITTED = '[body omitted: redaction could not be applied]';

/**
 * Headers recomputed by the proxy (or internal to the replay itself): dropped silently, not listed in
 * skippedHeaders, because the replayed request still carries an equivalent value.
 */
const RECOMPUTED_HEADERS = new Set(['content-length', 'x-air-replay-of']);

const HOP_SET = new Set(HOP_BY_HOP_HEADERS);

const headerText = (v) => (Array.isArray(v) ? v.map(String).join(', ') : v === undefined || v === null ? '' : String(v));

function isMasked(v) {
  if (Array.isArray(v)) return v.some((x) => String(x).includes(MASK_MARKER));
  return String(v ?? '').includes(MASK_MARKER);
}

/**
 * Splits recorded request headers into the replayable ones and the skipped names.
 * Header names are lower-cased; headers listed in `Connection` are hop-by-hop too; HTTP/2 pseudo-headers
 * (':authority', ...) are transport fields and skipped.
 * @param {Record<string, string|string[]>|null|undefined} headers
 * @returns {{ headers: Record<string, string>, skippedHeaders: string[] }}
 */
export function filterReplayHeaders(headers) {
  const entries = [];
  for (const [k, v] of Object.entries(headers && typeof headers === 'object' ? headers : {})) {
    if (v === undefined || v === null) continue;
    entries.push([String(k).toLowerCase(), v]);
  }
  const connectionListed = new Set();
  for (const [k, v] of entries) {
    if (k !== 'connection') continue;
    for (const name of headerText(v).split(',')) {
      const n = name.trim().toLowerCase();
      if (n) connectionListed.add(n);
    }
  }
  const out = {};
  const skipped = [];
  for (const [k, v] of entries) {
    if (RECOMPUTED_HEADERS.has(k)) continue;
    if (HOP_SET.has(k) || connectionListed.has(k) || k.startsWith(':') || isMasked(v)) {
      if (!skipped.includes(k)) skipped.push(k);
      continue;
    }
    out[k] = headerText(v);
  }
  return { headers: out, skippedHeaders: skipped };
}

/**
 * True when the inline captured request body is complete and can be replayed as is.
 * A body is incomplete when it was truncated, omitted by sampling (`bodySampled: false`), or replaced by the
 * redaction placeholder.
 * @param {object} event Stored event.
 * @returns {boolean}
 */
export function inlineBodyComplete(event) {
  const r = event?.request || {};
  if (r.truncated === true) return false;
  if (r.body === BODY_OMITTED) return false;
  const size = Number(r.bodySize) || 0;
  if (r.body === undefined || r.body === null) return size === 0;
  return true;
}

/** True when the event references a stored full request body (GridFS, request.bodyRef). */
export function hasStoredBody(event) {
  const ref = event?.request?.bodyRef;
  return !!(ref && typeof ref === 'object' && ref.fileId);
}

function inlineBodyBuffer(event) {
  const r = event?.request || {};
  if (r.body === undefined || r.body === null || r.body === '') return null;
  if (r.encoding === 'base64') return Buffer.from(String(r.body), 'base64');
  return Buffer.from(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), 'utf8');
}

/**
 * Checks that an event can be replayed at all (kind, direction, WS connection).
 * @param {object} event
 * @throws {HttpError} 409 not-replayable
 */
export function assertReplayable(event) {
  const kind = event?.kind;
  if (!REPLAYABLE_KINDS.includes(kind)) {
    throw new HttpError(409, 'not-replayable', `events of kind ${kind ?? '(none)'} cannot be replayed`, { kind: kind ?? null });
  }
  if (kind === 'ws-message') {
    if (!event.connectionId) throw new HttpError(409, 'not-replayable', 'the WebSocket message has no connection id', { kind });
    const wsDirection = event.request?.wsDirection;
    if (wsDirection !== 'client' && wsDirection !== 'server') {
      throw new HttpError(409, 'not-replayable', 'the WebSocket message has no direction', { kind });
    }
    if (wsDirection === 'server' && !event.request?.wsMessage) {
      throw new HttpError(409, 'not-replayable', 'the server WebSocket message has no message name', { kind });
    }
    return;
  }
  if (event.direction !== 'ingress') {
    throw new HttpError(409, 'not-replayable', `only ingress ${kind} events can be replayed`, { kind, direction: event.direction ?? null });
  }
  if (event.phase === 'open') {
    throw new HttpError(409, 'not-replayable', 'the request has not completed yet', { kind });
  }
}

/**
 * Builds the request of the 'replay' control command (§X3) from a stored event. Pure: the caller loads the
 * full body (ctx.bodies) when inlineBodyComplete(event) is false and passes it as `fullBody`.
 *
 * HTTP / JSON-RPC (kind 'http' for all of http, jsonrpc, jsonrpc-batch):
 *   `{ kind: 'http', method, path, query, headers, bodyBase64?, port? }` — the proxy sends it to its own ingress
 *   listener with `x-air-replay-of`. `port` is the recorded ingress listener port (event.listener.port); events
 *   recorded without it omit the field and the proxy falls back to the Host header.
 * WebSocket message:
 *   `{ kind: 'ws-message', wsDirection: 'client'|'server', connectionId, message?, payload?, bodyBase64? }` —
 *   `message` is the recorded message name (event.request.wsMessage, bare name: the proxy resolves the
 *   connection's channel), `payload` the recorded frame text (text frames only: the frame as sent on the wire,
 *   envelope included), `bodyBase64` the frame bytes (always set when the frame is not empty, also for binary
 *   frames).
 *
 * @param {object} event Stored event (events collection shape, see packages/proxy/src/capture.js).
 * @param {{ fullBody?: Buffer|Uint8Array|string|null }} [opts] Full request body from ctx.bodies.
 * @returns {{ request: object, skippedHeaders: string[] }}
 * @throws {HttpError} 409 not-replayable | body-truncated
 */
export function buildReplayRequest(event, { fullBody = null } = {}) {
  assertReplayable(event);
  const r = event.request || {};

  let body;
  if (inlineBodyComplete(event)) {
    body = inlineBodyBuffer(event);
  } else if (fullBody !== null && fullBody !== undefined) {
    body = Buffer.isBuffer(fullBody) ? fullBody : typeof fullBody === 'string' ? Buffer.from(fullBody, 'utf8') : Buffer.from(fullBody);
  } else {
    throw new HttpError(409, 'body-truncated', 'the captured request body is incomplete and no full body is stored', {
      bodySize: Number(r.bodySize) || 0,
    });
  }
  const bodyBase64 = body && body.length ? body.toString('base64') : undefined;

  if (event.kind === 'ws-message') {
    const request = { kind: 'ws-message', wsDirection: r.wsDirection, connectionId: String(event.connectionId) };
    if (r.wsMessage !== undefined && r.wsMessage !== null) request.message = String(r.wsMessage);
    const textFrame = inlineBodyComplete(event) ? r.encoding !== 'base64' : !!body && isUtf8(body);
    if (body && textFrame) request.payload = body.toString('utf8');
    if (bodyBase64 !== undefined) request.bodyBase64 = bodyBase64;
    return { request, skippedHeaders: [] };
  }

  const { headers, skippedHeaders } = filterReplayHeaders(r.headers);
  const request = {
    kind: 'http',
    method: String(r.method || 'GET').toUpperCase(),
    path: r.path || '/',
    query: typeof r.query === 'string' ? r.query.replace(/^\?/, '') : '',
    headers,
  };
  if (bodyBase64 !== undefined) request.bodyBase64 = bodyBase64;
  const port = Number(event.listener?.port);
  if (Number.isInteger(port) && port > 0 && port < 65536) request.port = port;
  return { request, skippedHeaders };
}

/** Maps a control-channel failure (send rejection or `{ ok: false }` ack) to an HttpError. */
function controlError(text) {
  const msg = String(text || '');
  if (msg.startsWith('control channel not connected')) return new HttpError(404, 'proxy-not-connected', msg);
  if (msg.startsWith('control command timed out')) return new HttpError(504, 'replay-timeout', 'the proxy did not answer the replay in time');
  if (/connection-not-found/.test(msg)) return new HttpError(409, 'connection-not-found', msg);
  return new HttpError(502, 'replay-failed', msg || 'replay failed');
}

/**
 * Creates the replay service.
 * @param {object} ctx Application context (store, bodies, ingest, auth, serviceTokens, log).
 * @param {{ timeoutMs?: number }} [options] Ack timeout (default 15 s).
 * @returns {{ replay: (runId: string, eventId: string, opts: { user: object, ip?: string }) =>
 *   Promise<{ eventId: string, replayOf: string, skippedHeaders: string[] }> }}
 */
export function createReplay(ctx, { timeoutMs = REPLAY_TIMEOUT_MS } = {}) {
  const canControl = (user, run) => {
    if (typeof ctx.auth?.canControlRun === 'function') return ctx.auth.canControlRun(user, run);
    if (!user) return false;
    return user.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user.id);
  };

  async function sendWithTimeout(runId, serviceId, command) {
    if (typeof ctx.ingest?.control?.send !== 'function') {
      throw new HttpError(404, 'proxy-not-connected', `control channel not available: ${runId}/${serviceId}`);
    }
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new HttpError(504, 'replay-timeout', 'the proxy did not answer the replay in time')), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([ctx.ingest.control.send(runId, serviceId, command, { timeoutMs }), timeout]);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw controlError(err?.message);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Replays a recorded ingress event through the event's service proxy.
   * Errors: 403 forbidden, 404 run/event not found, 409 run-not-running / not-replayable / body-truncated,
   * 504 replay-timeout.
   * @param {string} runId
   * @param {string} eventId
   * @param {{ user: object, ip?: string }} opts
   * @returns {Promise<{ eventId: string, replayOf: string, skippedHeaders: string[] }>}
   */
  async function replay(runId, eventId, opts = {}) {
    const user = opts?.user ?? null;
    if (!ctx.store?.runs || !ctx.store?.events) throw new HttpError(503, 'store-unavailable', 'run storage is not available');
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    if (run.owner?.kind === 'service') await ctx.serviceTokens?.ready?.();
    if (!canControl(user, run)) throw new HttpError(403, 'forbidden', `you cannot control run ${runId}`);
    if (run.archived || !REPLAYABLE_STATUSES.includes(run.status)) {
      throw new HttpError(409, 'run-not-running', `run ${runId} is not running`, { status: run.status ?? null });
    }

    const event = await ctx.store.events.get(eventId);
    if (!event || event.runId !== runId) throw new HttpError(404, 'event-not-found', `Event ${eventId} not found in run ${runId}`);
    assertReplayable(event);

    let fullBody = null;
    if (!inlineBodyComplete(event) && hasStoredBody(event) && typeof ctx.bodies?.read === 'function') {
      fullBody = await ctx.bodies.read(runId, String(event._id), 'request');
    }
    const { request, skippedHeaders } = buildReplayRequest(event, { fullBody });

    const serviceId = event.serviceId;
    const result = await sendWithTimeout(runId, serviceId, { type: 'replay', eventId: String(event._id), request });
    if (result && typeof result === 'object' && result.ok === false) throw controlError(result.error || result.message);
    const newId = result && typeof result === 'object' ? result.eventId : null;
    if (newId === undefined || newId === null || newId === '') {
      throw new HttpError(502, 'replay-failed', 'the proxy did not report the replayed event id');
    }

    const answer = { eventId: String(newId), replayOf: String(event._id), skippedHeaders };
    await ctx.auth?.audit?.(
      { user, ip: opts?.ip ?? null },
      'event.replay',
      { kind: 'run', id: runId },
      { eventId: answer.replayOf, newEventId: answer.eventId, serviceId, kind: event.kind, skippedHeaders },
    );
    return answer;
  }

  return { replay };
}
