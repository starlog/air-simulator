// Egress listener: forward proxy for the module's outbound calls to peers.
import http from 'node:http';
import { createCapture } from './capture.js';
import {
  current,
  splitUrl,
  upstreamRequestHeaders,
  upstreamTimeoutOf,
  decisionHeaderEnabled,
  completeExchange,
  sendProxyError,
  forwardHttp,
  pipeUpgrade,
  listenAll,
  closeAll,
} from './ingress.js';

/** Extra time over the upstream timeout so the peer proxy's own 504 can come back first. */
const EGRESS_TIMEOUT_MARGIN_MS = 1000;

/** Hostname of a Host header without the port ('' when absent). */
export function hostnameOf(host) {
  const h = String(Array.isArray(host) ? host[0] : host || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : h;
  }
  const i = h.lastIndexOf(':');
  return i >= 0 && h.indexOf(':') === i ? h.slice(0, i) : h;
}

/**
 * Chooses the destination of an egress request.
 * One destination on the port: always that one. Several: the Host header hostname is the serviceId.
 * @param {object} entry Plan egress entry { port, mode, destinations: [{ serviceId, simIp, port }] }.
 * @param {string|undefined} host Host header.
 * @returns {object|null}
 */
export function chooseDestination(entry, host) {
  const list = Array.isArray(entry?.destinations) ? entry.destinations : [];
  if (list.length === 1) return list[0];
  const name = hostnameOf(host);
  if (!name) return null;
  return list.find((d) => String(d.serviceId).toLowerCase() === name) || null;
}

/**
 * Egress listener: forward proxy for the module's outbound calls to peers.
 * Binds one server per non-tcp plan.egress port on the svc IP and forwards to the
 * destination's static sim IP (no DNS), keeping the Host header.
 * @param {object} deps { cfg, ips, plan, capture, ingest, metrics } (plan/capture: getters or liveRefs).
 * @returns {Promise<{ close: () => Promise<void>, listeners: object[] }>}
 */
export async function startEgress(deps) {
  const cfg = deps.cfg || {};
  const ips = deps.ips || {};
  const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxFreeSockets: 64 });
  const servers = [];
  const sockets = new Set();
  const listeners = [];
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

  /** Current plan entry for a listener (destinations may change with plan updates). */
  function entryOf(plan, listener) {
    return (plan.egress || []).find((e) => e.port === listener.port && e.mode !== 'tcp') || listener.entry;
  }

  function start(listener, req) {
    const plan = planOf();
    const capture = captureFor(plan);
    const entry = entryOf(plan, listener);
    const dest = chooseDestination(entry, req.headers.host);
    const { path, query } = splitUrl(req.url);
    const rec = capture.startHttp({
      method: req.method,
      path,
      query,
      headers: req.headers,
      direction: 'egress',
      kind: 'http',
      peer: { from: serviceIdOf(plan), to: dest ? dest.serviceId : hostnameOf(req.headers.host) || 'unknown' },
    });
    rec.setDecision({ decision: 'passthrough', decidedBy: 'policy' });
    const base = { 'x-air-trace-id': rec.traceId };
    if (decisionHeaderEnabled(plan)) base['x-air-decision'] = 'passthrough';
    return { plan, entry, dest, rec, base };
  }

  function unknownMessage(req, entry, listener) {
    const host = hostnameOf(req.headers.host);
    const known = (entry?.destinations || []).map((d) => d.serviceId).join(', ');
    return `no destination "${host}" on egress port ${listener.port} (known: ${known || 'none'})`;
  }

  function onRequest(listener, req, res) {
    const { plan, entry, dest, rec, base } = start(listener, req);
    if (!dest) {
      req.on('data', (c) => rec.setRequestBody(c));
      req.resume();
      sendProxyError(req, res, rec, 502, 'unknown-destination', unknownMessage(req, entry, listener), base);
      completeExchange(deps, rec);
      return;
    }
    forwardHttp({
      req,
      res,
      rec,
      host: dest.simIp,
      port: dest.port ?? listener.port,
      path: req.url,
      // Host is kept unchanged; the peer proxy identifies the caller by source IP.
      headers: upstreamRequestHeaders(req.headers, { 'x-air-trace-id': rec.traceId, 'x-air-span-id': rec.spanId }),
      agent,
      timeoutMs: upstreamTimeoutOf(plan) + EGRESS_TIMEOUT_MARGIN_MS,
      errorHeaders: base,
      // Keep the peer's x-air-decision (its ingress decision); only add the trace id when missing.
      mapResponseHeaders: (h) => {
        if (h['x-air-trace-id'] === undefined) h['x-air-trace-id'] = rec.traceId;
        return h;
      },
    })
      .catch((err) => {
        rec.setError('proxy-error', String(err?.message || err));
        if (!res.headersSent) sendProxyError(req, res, rec, 500, 'proxy-error', String(err?.message || err), base);
        else res.destroy();
      })
      .then(() => completeExchange(deps, rec));
  }

  function onUpgrade(listener, req, socket, head) {
    const { plan, entry, dest, rec, base } = start(listener, req);
    if (!dest) {
      rec.setError('unknown-destination', unknownMessage(req, entry, listener));
      const message = unknownMessage(req, entry, listener);
      const body = JSON.stringify({ error: 'unknown-destination', message });
      const headers = { 'content-type': 'application/json', ...base };
      rec.setResponse(502, headers);
      rec.addResponseChunk(Buffer.from(body));
      const lines = ['HTTP/1.1 502 Bad Gateway', `content-length: ${Buffer.byteLength(body)}`, 'connection: close'];
      for (const [k, v] of Object.entries(headers)) lines.push(`${k}: ${v}`);
      socket.end(`${lines.join('\r\n')}\r\n\r\n${body}`);
      completeExchange(deps, rec);
      return;
    }
    pipeUpgrade({
      req,
      socket,
      head,
      host: dest.simIp,
      port: dest.port ?? listener.port,
      rec,
      setHeaders: { 'x-air-trace-id': rec.traceId, 'x-air-span-id': rec.spanId },
      responseHeaders: { 'x-air-trace-id': rec.traceId },
      overrideResponseHeaders: false,
      timeoutMs: upstreamTimeoutOf(plan) + EGRESS_TIMEOUT_MARGIN_MS,
      sockets,
      metrics: deps.metrics,
      onDone: () => completeExchange(deps, rec),
    });
  }

  const plan = planOf();
  const addresses = ips.svc ? [ips.svc] : [];
  if (addresses.length) {
    try {
      for (const e of plan.egress || []) {
        if (e.mode === 'tcp') continue;
        const listener = { port: e.port, mode: e.mode || 'http', entry: e };
        const make = () => {
          const server = http.createServer({ keepAlive: true }, (req, res) => onRequest(listener, req, res));
          server.on('upgrade', (req, socket, head) => onUpgrade(listener, req, socket, head));
          server.on('clientError', (err, socket) => {
            if (socket.writable && !socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
            else socket.destroy();
          });
          return server;
        };
        const bound = await listenAll(servers, make, e.port, addresses);
        listeners.push({ direction: 'egress', port: bound, mode: listener.mode, ips: addresses });
      }
    } catch (err) {
      await closeAll(servers, sockets, agent);
      throw err;
    }
  }

  let closing = null;
  return {
    listeners,
    close() {
      if (!closing) closing = closeAll(servers, sockets, agent);
      return closing;
    },
  };
}
