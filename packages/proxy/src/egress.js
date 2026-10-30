// Egress listener: forward proxy for the module's outbound calls to peers.
import http from 'node:http';
import net from 'node:net';
import { createCapture } from './capture.js';
import { createRelayer } from './tcp.js';
import { createTlsTerminator, emitTlsHandshakeFailure, peekClientHello, tlsInfoOfRequest, tlsStoreOf } from './tls.js';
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
 * Chooses the destination of a TLS connection on an egress port with `tls` (M4 §X7): the destination whose
 * serviceId is the SNI; else the only destination; else the first `terminate` destination (its certificate is the
 * default one; the Host header then picks the destination of each request), else the first destination.
 * @param {object} entry Plan egress entry { port, mode, tls, destinations: [{ serviceId, simIp, port, tls }] }.
 * @param {string|null|undefined} sni ClientHello server name.
 * @returns {object|null}
 */
export function chooseTlsDestination(entry, sni) {
  const list = Array.isArray(entry?.destinations) ? entry.destinations : [];
  if (!list.length) return null;
  const name = typeof sni === 'string' ? sni.toLowerCase() : '';
  const byName = name ? list.find((d) => String(d.serviceId).toLowerCase() === name) : null;
  if (byName) return byName;
  if (list.length === 1) return list[0];
  return list.find((d) => d.tls === 'terminate') || list[0];
}

/**
 * Egress listener: forward proxy for the module's outbound calls to peers.
 * Binds one server per non-tcp plan.egress port on the svc IP and forwards to the
 * destination's static sim IP (no DNS), keeping the Host header.
 * M4 §X7: a port whose entry has `tls` accepts TLS and plain HTTP (first byte 0x16 = TLS). TLS to a `terminate`
 * destination is terminated with the destination's leaf certificate (chosen by SNI, files from deps.tls /
 * cfg.tlsDir) and the requests then follow the normal egress path (plain HTTP to the destination proxy, events with
 * `tls`); TLS to a `passthrough` destination is relayed L4 with its SNI (tcp event `tls.mode 'passthrough'`). A
 * failed handshake becomes a `tls-handshake-failed` tcp event.
 * @param {object} deps { cfg, ips, plan, capture, ingest, metrics, tls? } (plan/capture: getters or liveRefs).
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
  // §X7: HTTP servers fed by the TLS sniffing listeners (not listening themselves) and the passthrough relay.
  const protocolServers = [];
  let relayer = null;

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
      // §X7: requests the egress listener received over TLS (terminated here).
      tls: tlsInfoOfRequest(req),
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

  function makeHttpServer(listener) {
    const server = http.createServer({ keepAlive: true }, (req, res) => onRequest(listener, req, res));
    server.on('upgrade', (req, socket, head) => onUpgrade(listener, req, socket, head));
    server.on('clientError', (err, socket) => {
      if (socket.writable && !socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
      else socket.destroy();
    });
    return server;
  }

  const track = (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  };

  /** §X7: sniffing listener of an egress port with `tls` (TLS terminate / passthrough, or plain HTTP). */
  function makeTlsServer(listener) {
    const server = makeHttpServer(listener);
    // Not listening itself: node:http starts its request/headers timeout tracking on 'listening'.
    server.emit('listening');
    protocolServers.push(server);
    const destinationsOf = () => entryOf(planOf(), listener)?.destinations || [];
    const terminator = createTlsTerminator({
      store: tlsStoreOf(deps),
      candidates: () => destinationsOf().filter((d) => d.tls === 'terminate').map((d) => d.serviceId),
      alpn: ['http/1.1'],
      onSecure: (ts) => {
        track(ts);
        server.emit('connection', ts);
      },
      onError: (err, info) => {
        const plan = planOf();
        let capture = null;
        try {
          capture = captureFor(plan);
        } catch {
          capture = null;
        }
        const dest = chooseTlsDestination(entryOf(plan, listener), info.sni);
        emitTlsHandshakeFailure(deps, capture, {
          direction: 'egress',
          peer: { from: serviceIdOf(plan), to: dest ? dest.serviceId : info.sni || 'unknown' },
          sni: info.sni,
          mode: 'terminate',
          error: err,
        });
      },
    });
    return net.createServer({ allowHalfOpen: true, noDelay: true, keepAlive: true }, (sock) => {
      track(sock);
      peekClientHello(sock).then(({ closed, hello }) => {
        if (closed || !hello) {
          sock.destroy();
          return;
        }
        if (!hello.tls) {
          // Plain HTTP on the TLS port (e.g. a plain destination sharing the port).
          server.emit('connection', sock);
          sock.resume(); // node:http reads the handle directly (§K2 B)
          return;
        }
        if (!hello.complete) {
          sock.destroy();
          return;
        }
        const plan = planOf();
        const entry = entryOf(plan, listener);
        const dest = chooseTlsDestination(entry, hello.sni);
        if (dest && dest.tls !== 'terminate') {
          if (!relayer) relayer = createRelayer(deps);
          relayer.relay(sock, {
            direction: 'egress',
            host: dest.simIp,
            port: dest.port ?? listener.port,
            from: serviceIdOf(plan),
            to: dest.serviceId,
            tls: { sni: hello.sni, version: null, mode: 'passthrough' },
          });
          return;
        }
        sock.allowHalfOpen = false;
        terminator.emit('connection', sock);
      }, () => sock.destroy());
    });
  }

  async function closeEverything() {
    for (const s of protocolServers) {
      s.closeAllConnections?.();
      s.close(() => {});
    }
    await relayer?.close();
    await closeAll(servers, sockets, agent);
  }

  const plan = planOf();
  const addresses = ips.svc ? [ips.svc] : [];
  if (addresses.length) {
    try {
      for (const e of plan.egress || []) {
        if (e.mode === 'tcp') continue;
        const listener = { port: e.port, mode: e.mode || 'http', entry: e };
        const tlsMode = e.tls === 'terminate' || e.tls === 'passthrough' ? e.tls : null;
        const make = tlsMode ? () => makeTlsServer(listener) : () => makeHttpServer(listener);
        const bound = await listenAll(servers, make, e.port, addresses);
        listeners.push({ direction: 'egress', port: bound, mode: listener.mode, ips: addresses, ...(tlsMode ? { tls: tlsMode } : {}) });
      }
    } catch (err) {
      await closeEverything();
      throw err;
    }
  }

  let closing = null;
  return {
    listeners,
    close() {
      if (!closing) closing = closeEverything();
      return closing;
    },
  };
}
