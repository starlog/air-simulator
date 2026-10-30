// Event replay on the proxy side (docs/m4-contracts.md §X3): control command
// `{ type: 'replay', requestId, eventId, request }` with the request built by the Protocol Server
// (packages/protocol-server/server/replay/index.js buildReplayRequest).
//
// - kind 'http' (recorded http / jsonrpc / jsonrpc-batch events): the request is sent to the proxy's own ingress
//   listener (sim IP, the listener the original request used) with `x-air-replay-of: <eventId>`. Ingress records
//   the new event with `replayOf` (capture strips the header) and answers with `x-air-event-id: <new event id>`.
// - kind 'ws-message': wsDirection 'server' → ws.js injectMessage (the recorded frame is unwrapped with the
//   connection's wire settings); 'client' → ws.js replayToTarget (the frame takes the client path to the Target).
//
// The ack is `{ ok: true, eventId }` (the new event id); failures throw `replay-failed: <reason>` (the control
// channel acks err.message; the server maps text containing 'connection-not-found' to 409).
import http from 'node:http';
import { REPLAY_HEADER } from './capture.js';
import { EVENT_ID_HEADER } from './ingress.js';
import { injectMessage, replayToTarget } from './ws.js';

/** Default time a replayed HTTP request may take (the server waits 15 s for the ack). */
export const REPLAY_HTTP_TIMEOUT_MS = 14000;

/** Headers never copied from the recorded request (framing / connection management / replay marker). */
const DROP_HEADERS = new Set([
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'te',
  'trailer',
  'upgrade',
  'expect',
  REPLAY_HEADER,
  EVENT_ID_HEADER,
]);

const BODYLESS_METHODS = new Set(['GET', 'HEAD', 'OPTIONS', 'DELETE', 'TRACE']);

/** Error whose message is the ack error text `replay-failed: <reason>`. */
export function replayError(reason, code) {
  const err = new Error(`replay-failed: ${reason}`);
  err.code = code || 'replay-failed';
  return err;
}

const current = (ref) => (typeof ref === 'function' ? ref() : ref);

/** Port of a Host header value (`name:8080`, `[::1]:8080`), or null when it has none. */
export function hostHeaderPort(host) {
  const h = String(host ?? '').trim();
  if (!h) return null;
  const m = h.startsWith('[') ? /^\[[^\]]*\](?::(\d+))?$/.exec(h) : /^[^:]*(?::(\d+))?$/.exec(h);
  if (!m || m[1] === undefined) return null;
  const p = Number(m[1]);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : null;
}

/**
 * HTTP ingress ports the replay may use: the bound ingress listeners (startIngress().listeners) when known,
 * else the plan's non-tcp ingress listeners.
 * @param {object} deps { listeners?, plan? }
 * @returns {number[]}
 */
export function ingressPorts(deps = {}) {
  const listeners = current(deps.listeners);
  if (Array.isArray(listeners) && listeners.length) {
    const ports = listeners
      .filter((l) => l && (l.direction === undefined || l.direction === 'ingress') && l.mode !== 'tcp')
      .map((l) => Number(l.port))
      .filter((p) => Number.isInteger(p) && p > 0);
    if (ports.length) return [...new Set(ports)];
  }
  const plan = current(deps.plan) || {};
  const ports = (plan.ingress || [])
    .filter((l) => l && (l.mode === 'protocol' || l.mode === 'http'))
    .map((l) => Number(l.port))
    .filter((p) => Number.isInteger(p) && p > 0);
  return [...new Set(ports)];
}

/**
 * Chooses the ingress listener a replayed HTTP request is sent to: `request.port` when it is a listener, else the
 * port of the recorded Host header (port 80 when the header has none) when it is a listener, else the only (or
 * first) listener.
 * @param {object} request Replay request ({ headers, port? }).
 * @param {object} deps { ips, listeners?, plan?, host? }
 * @returns {{ host: string, port: number }}
 * @throws {Error} replay-failed: no-ingress-listener
 */
export function replayTarget(request, deps = {}) {
  const ports = ingressPorts(deps);
  if (!ports.length) throw replayError('no-ingress-listener (the service has no HTTP ingress listener)', 'no-ingress-listener');
  const ips = deps.ips || {};
  const host = deps.host || ips.sim || ips.ctl || '127.0.0.1';
  const explicit = Number(request?.port);
  if (Number.isInteger(explicit) && ports.includes(explicit)) return { host, port: explicit };
  const headers = request?.headers || {};
  const hostHeader = Object.entries(headers).find(([k]) => k.toLowerCase() === 'host')?.[1];
  if (hostHeader !== undefined) {
    const p = hostHeaderPort(Array.isArray(hostHeader) ? hostHeader[0] : hostHeader) ?? 80;
    if (ports.includes(p)) return { host, port: p };
  }
  return { host, port: ports[0] };
}

function requestHeaders(request, eventId, body) {
  const out = {};
  for (const [k, v] of Object.entries(request?.headers || {})) {
    const l = String(k).toLowerCase();
    if (DROP_HEADERS.has(l) || l.startsWith(':') || v === undefined || v === null) continue;
    out[l] = Array.isArray(v) ? v.map(String).join(', ') : String(v);
  }
  out[REPLAY_HEADER] = String(eventId);
  const method = String(request?.method || 'GET').toUpperCase();
  if (body && body.length) out['content-length'] = String(body.length);
  else if (!BODYLESS_METHODS.has(method)) out['content-length'] = '0';
  return out;
}

const errText = (err) => {
  let e = err;
  let best = err?.code || null;
  for (let i = 0; e?.cause && i < 5; i += 1) {
    e = e.cause;
    if (e?.code) best = e.code;
  }
  const msg = err?.message || String(err);
  return best && !msg.includes(best) ? `${best} ${msg}` : msg;
};

/**
 * Sends a replayed HTTP / JSON-RPC request to the proxy's own ingress listener with `x-air-replay-of` and
 * returns the id of the event ingress recorded for it (response header `x-air-event-id`).
 * The connection is bound to the listener address, which is how ingress recognises its own replays.
 * @param {object} request `{ kind: 'http', method, path, query, headers, bodyBase64?, port? }` (§X3).
 * @param {object} deps `{ eventId (replayed event id), ips, listeners?, plan?, host?, timeoutMs? }`.
 * @returns {Promise<string>} The new event id.
 * @throws {Error} `replay-failed: <reason>`
 */
export function replayRequest(request, deps = {}) {
  const eventId = deps.eventId;
  if (eventId === undefined || eventId === null || eventId === '') return Promise.reject(replayError('eventId is required'));
  let target;
  try {
    target = replayTarget(request, deps);
  } catch (err) {
    return Promise.reject(err);
  }
  const method = String(request?.method || 'GET').toUpperCase();
  const rawPath = String(request?.path || '/');
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const query = typeof request?.query === 'string' ? request.query.replace(/^\?/, '') : '';
  const body = request?.bodyBase64 ? Buffer.from(String(request.bodyBase64), 'base64') : null;
  const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : REPLAY_HTTP_TIMEOUT_MS;

  return new Promise((resolve, reject) => {
    let done = false;
    const fail = (reason) => {
      if (done) return;
      done = true;
      reject(replayError(reason));
    };
    let req;
    try {
      req = http.request({
        host: target.host,
        port: target.port,
        localAddress: target.host,
        method,
        path: query ? `${path}?${query}` : path,
        headers: requestHeaders(request, eventId, body),
        agent: false,
      });
    } catch (err) {
      fail(`invalid request: ${errText(err)}`);
      return;
    }
    req.setTimeout(timeoutMs, () => {
      req.destroy(Object.assign(new Error(`no answer from ${target.host}:${target.port} within ${timeoutMs} ms`), { code: 'replay-timeout' }));
    });
    req.on('error', (err) => fail(`${errText(err)}`));
    req.on('response', (res) => {
      const raw = res.headers[EVENT_ID_HEADER];
      const newId = Array.isArray(raw) ? raw[0] : raw;
      res.on('error', () => {});
      // Wait for the whole answer: the event is recorded once the exchange completes.
      res.on('end', () => {
        if (done) return;
        if (!newId) {
          fail(`ingress did not report the replayed event (status ${res.statusCode}, no ${EVENT_ID_HEADER} header)`);
          return;
        }
        done = true;
        resolve(String(newId));
      });
      res.on('close', () => {
        if (!res.complete) fail(`the answer was cut off (status ${res.statusCode})`);
      });
      res.resume();
    });
    req.end(body && body.length ? body : undefined);
  });
}

/** Frame text of a WebSocket replay request (payload, else the UTF-8 bytes of bodyBase64). */
function frameText(request) {
  if (typeof request.payload === 'string') return request.payload;
  if (request.bodyBase64) return Buffer.from(String(request.bodyBase64), 'base64').toString('utf8');
  return undefined;
}

function wsFailure(err) {
  const code = err?.code && err.code !== 'replay-failed' ? err.code : null;
  const detail = err?.detail || (err?.message && err.message !== code ? err.message : '');
  if (String(err?.message || '').startsWith('replay-failed:')) return err;
  return replayError(code ? `${code}${detail ? ` (${detail})` : ''}` : detail || 'unknown error', code || undefined);
}

/**
 * Handles the 'replay' control command (§X3).
 * @param {object} cmd `{ type: 'replay', requestId, eventId, request }`.
 * @param {object} deps `{ ips, listeners?, plan?, host?, timeoutMs?, ws?: { injectMessage, replayToTarget } }`.
 * @returns {Promise<{ ok: true, eventId: string }>}
 * @throws {Error} `replay-failed: <reason>` (WebSocket connection errors: `replay-failed: connection-not-found (...)`).
 */
export async function handleReplay(cmd, deps = {}) {
  const eventId = cmd?.eventId;
  if (eventId === undefined || eventId === null || eventId === '') throw replayError('eventId is required');
  const request = cmd?.request;
  if (!request || typeof request !== 'object') throw replayError('request is required');

  if (request.kind === 'http') {
    const newId = await replayRequest(request, { ...deps, eventId: String(eventId) });
    return { ok: true, eventId: newId };
  }

  if (request.kind === 'ws-message') {
    const ws = { injectMessage, replayToTarget, ...(deps.ws || {}) };
    const connectionId = request.connectionId;
    if (connectionId === undefined || connectionId === null || connectionId === '') {
      throw replayError('connection-not-found (the request has no connectionId)', 'connection-not-found');
    }
    try {
      if (request.wsDirection === 'server') {
        const out = ws.injectMessage({ connectionId, message: request.message, frame: frameText(request), replayOf: String(eventId) });
        return { ok: true, eventId: out.eventId };
      }
      if (request.wsDirection === 'client') {
        const payload = typeof request.payload === 'string'
          ? request.payload
          : request.bodyBase64
            ? Buffer.from(String(request.bodyBase64), 'base64')
            : undefined;
        const out = ws.replayToTarget({ connectionId, payload, replayOf: String(eventId) });
        return { ok: true, eventId: out.eventId };
      }
    } catch (err) {
      throw wsFailure(err);
    }
    throw replayError(`unsupported wsDirection ${request.wsDirection ?? '(none)'}`);
  }

  throw replayError(`unsupported request kind ${request.kind ?? '(none)'}`);
}
