// External egress relay (docs/m4-contracts.md §X8, §V, §K2; spikes/m4-network/RESULTS.md section E).
//
// When the plan has `system.externalEgress = { allow: [{ host, ports }], allowPrivate }` the proxy listens on its svc
// IP for every allowed port that no peer egress listener uses yet. The Target reaches these listeners because the DNS
// stub answers allowed names (exact or `*.` wildcard) with the svc IP. Per connection the first bytes decide:
//   - 0x16 (TLS): the whole first record is buffered (a Node 22 ClientHello is ~1.6 KB), the SNI must match an
//     allowed host on the listener port, the name is resolved (node:dns) and the connection is relayed L4 to
//     <address>:<port> over the default route (ctl network): `kind: 'tcp'`, `peer.to: 'external:<sni>'`, `tls.sni`.
//   - anything else (plain HTTP): every request's Host must match; the request is relayed (keep-alive per request)
//     and recorded as an `http` egress event with bodies like other egress events (`peer.to: 'external:<host>'`,
//     decision passthrough).
// Refusals: a host/SNI that is not allowed → the socket is closed and an `egress-blocked` event (decision reject,
// like the DNS stub's blocked events) is recorded; a name resolving to a private / loopback / link-local address
// without allowPrivate → plain HTTP gets 502 `{ "error": "egress-private-blocked" }`, TLS is closed; both are recorded
// with `error.code 'egress-private-blocked'`.
import dns from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import { createCapture } from './capture.js';
import { createRelayer } from './tcp.js';
import { peekClientHello } from './tls.js';
import { hostnameOf } from './egress.js';
import {
  current,
  splitUrl,
  upstreamRequestHeaders,
  upstreamTimeoutOf,
  completeExchange,
  sendProxyError,
  forwardHttp,
  closeAll,
} from './ingress.js';

/** Prefix of `peer.to` on external egress events (§V). */
export const EXTERNAL_PEER_PREFIX = 'external:';
/** Ports of an allow entry written without a port (§C). */
export const DEFAULT_EXTERNAL_PORTS = Object.freeze([80, 443]);
/** Error / decision reason codes of refused external egress (§V/§X8). */
export const EGRESS_BLOCKED = 'egress-blocked';
export const EGRESS_PRIVATE_BLOCKED = 'egress-private-blocked';
/** Listener `mode` reported in /proxy/ready for the external egress listeners. */
export const EXTERNAL_MODE = 'external';

const PRIVATE_V4 = [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];
const PRIVATE_V6 = [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
];
const PRIVATE = new net.BlockList();
for (const [ip, bits] of PRIVATE_V4) PRIVATE.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of PRIVATE_V6) PRIVATE.addSubnet(ip, bits, 'ipv6');

/**
 * Whether an IP address is private, loopback, link-local or otherwise not a public destination (§X8).
 * IPv4-mapped IPv6 addresses are checked as IPv4. Anything that is not an IP literal counts as private.
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateAddress(ip) {
  const s = String(ip ?? '').trim().replace(/^\[|\]$/g, '');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(s);
  if (mapped) return isPrivateAddress(mapped[1]);
  const family = net.isIP(s);
  if (family === 4) return PRIVATE.check(s, 'ipv4');
  if (family === 6) return PRIVATE.check(s, 'ipv6');
  return true;
}

/** Lower-cased host name without a trailing dot. */
function normalizeHost(name) {
  return String(name ?? '').trim().toLowerCase().replace(/\.+$/, '');
}

/**
 * Whether a host name matches an allow pattern: exact, or `*.suffix` covering any name below `suffix` (not `suffix`
 * itself).
 * @param {string} pattern e.g. `api.example.com` or `*.example.com`.
 * @param {string} hostname
 * @returns {boolean}
 */
export function hostMatches(pattern, hostname) {
  const p = normalizeHost(pattern);
  const h = normalizeHost(hostname);
  if (!p || !h) return false;
  if (p.startsWith('*.')) {
    const suffix = p.slice(1); // '.example.com'
    return h.length > suffix.length && h.endsWith(suffix);
  }
  return p === h;
}

/**
 * Normalized `plan.system.externalEgress` (§P): `{ allow: [{ host, ports }], allowPrivate }` or null when absent.
 * Hosts are lower-cased, entries without valid ports get 80 and 443.
 * @param {object} plan
 * @returns {{ allow: Array<{ host: string, ports: number[] }>, allowPrivate: boolean }|null}
 */
export function externalEgressOf(plan) {
  const ext = plan?.system?.externalEgress;
  if (!ext || typeof ext !== 'object') return null;
  const allow = [];
  for (const a of Array.isArray(ext.allow) ? ext.allow : []) {
    const host = normalizeHost(a?.host);
    if (!host) continue;
    const ports = (Array.isArray(a.ports) ? a.ports : []).filter((p) => Number.isInteger(p) && p > 0 && p <= 65535);
    allow.push({ host, ports: ports.length ? [...new Set(ports)].sort((x, y) => x - y) : [...DEFAULT_EXTERNAL_PORTS] });
  }
  return { allow, allowPrivate: ext.allowPrivate === true };
}

/**
 * The allow entry covering `hostname` on `port` (any port when `port` is null), or null.
 * @param {Array<{ host: string, ports: number[] }>} allow
 * @param {string} hostname
 * @param {number|null} [port]
 * @returns {{ host: string, ports: number[] }|null}
 */
export function findAllowed(allow, hostname, port = null) {
  for (const a of allow || []) {
    if (port !== null && port !== undefined && !(a.ports || DEFAULT_EXTERNAL_PORTS).includes(port)) continue;
    if (hostMatches(a.host, hostname)) return a;
  }
  return null;
}

/**
 * Ports the external egress listeners bind: every allowed port not already used by a peer egress listener
 * (plan.egress, any mode) on the svc IP. Sorted ascending.
 * @param {object} plan
 * @returns {number[]}
 */
export function externalPortsOf(plan) {
  const ext = externalEgressOf(plan);
  if (!ext) return [];
  const used = new Set((plan?.egress || []).map((e) => e?.port).filter((p) => Number.isInteger(p)));
  const ports = new Set();
  for (const a of ext.allow) for (const p of a.ports) if (!used.has(p)) ports.add(p);
  return [...ports].sort((a, b) => a - b);
}

/** Default resolver: every address of the name (node:dns lookup, resolver order). */
async function defaultLookup(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

/**
 * Resolves an allowed external name to the address to connect to (§X8). Without `allowPrivate` the first public
 * address is used and a name with only private addresses is refused.
 * @param {string} hostname
 * @param {{ lookup?: (name: string) => Promise<string|string[]|Array<{ address: string }>>, allowPrivate?: boolean }} o
 * @returns {Promise<string>} The address.
 * @throws {Error} code 'egress-private-blocked' (err.address = the private address) or 'resolve-failed'.
 */
export async function resolveExternal(hostname, o = {}) {
  const lookup = typeof o.lookup === 'function' ? o.lookup : defaultLookup;
  let raw;
  try {
    raw = await lookup(hostname);
  } catch (err) {
    throw Object.assign(new Error(`cannot resolve "${hostname}": ${err?.code || err?.message || err}`), { code: 'resolve-failed', cause: err });
  }
  const list = (Array.isArray(raw) ? raw : [raw])
    .map((x) => (typeof x === 'string' ? x : x?.address))
    .filter((a) => typeof a === 'string' && net.isIP(a));
  if (!list.length) throw Object.assign(new Error(`cannot resolve "${hostname}": no address`), { code: 'resolve-failed' });
  if (o.allowPrivate === true) return list[0];
  const pub = list.find((a) => !isPrivateAddress(a));
  if (pub) return pub;
  throw Object.assign(
    new Error(`"${hostname}" resolves to the private address ${list[0]} (external egress to private addresses is not allowed)`),
    { code: EGRESS_PRIVATE_BLOCKED, address: list[0] },
  );
}

/**
 * External egress listeners (§X8) on the svc IP (`options.host` overrides it) for externalPortsOf(plan).
 * The allow list and allowPrivate are read from the live plan on every connection / request; allowPrivate is also
 * enabled by `cfg.egressAllowPrivate` (AIRSIM_EGRESS_ALLOW_PRIVATE). A port that cannot be bound is logged and skipped.
 * @param {object} deps { cfg, ips, plan, capture, ingest, metrics, log?, lookup? } (plan/capture: getters or liveRefs).
 * @param {{ host?: string, lookup?: Function, helloTimeoutMs?: number, ports?: number[] }} [options]
 *   lookup(name) → address(es) replaces node:dns (tests); ports overrides the bound ports.
 * @returns {Promise<{ listeners: object[], close: () => Promise<void> }>} listeners: `{ direction: 'egress', port,
 *   mode: 'external', ips }` per bound port.
 */
export async function startExternalEgress(deps, options = {}) {
  const cfg = deps.cfg || {};
  const log = options.log || deps.log || (() => {});
  const lookup = options.lookup || deps.lookup || null;
  const agent = new http.Agent({ keepAlive: true, keepAliveMsecs: 1000, maxFreeSockets: 64 });
  const servers = [];
  const sockets = new Set();
  const listeners = [];
  const httpServers = [];
  const fallbackCaptures = new WeakMap();
  const relayer = createRelayer(deps);

  const planOf = () => current(deps.plan) || {};
  const serviceIdOf = (plan) => cfg.serviceId ?? plan.serviceId ?? null;
  const settingsOf = (plan) => {
    const ext = externalEgressOf(plan) || { allow: [], allowPrivate: false };
    return { allow: ext.allow, allowPrivate: ext.allowPrivate || cfg.egressAllowPrivate === true };
  };

  function captureFor(plan) {
    const c = current(deps.capture);
    if (c && typeof c.startHttp === 'function') return c;
    if (!fallbackCaptures.has(plan)) {
      fallbackCaptures.set(plan, createCapture(plan, { serviceId: serviceIdOf(plan), runId: cfg.runId ?? plan.runId }));
    }
    return fallbackCaptures.get(plan);
  }

  const emit = (ev) => {
    try {
      deps.ingest?.enqueue?.(ev);
    } catch {
      // ingest never breaks traffic
    }
    try {
      deps.metrics?.record?.(ev);
    } catch {
      // ignore
    }
  };

  const track = (sock) => {
    sockets.add(sock);
    sock.once('close', () => sockets.delete(sock));
  };

  // ── TLS: SNI check + L4 relay ──────────────────────────────────────────────

  /** Closed tcp event of a refused TLS connection (egress-blocked / egress-private-blocked / resolve failure). */
  function tlsRefusal(plan, { sni, code, message, bytesIn }) {
    try {
      const capture = captureFor(plan);
      const decision = code === EGRESS_BLOCKED || code === EGRESS_PRIVATE_BLOCKED ? 'reject' : 'passthrough';
      const rec = capture.tcpOpen({
        direction: 'egress',
        peer: { from: serviceIdOf(plan), to: `${EXTERNAL_PEER_PREFIX}${sni || 'unknown'}` },
        tls: { sni: sni || null, version: null, mode: 'passthrough' },
        classification: 'unknown',
        decision,
        decidedBy: 'policy',
        reason: decision === 'reject' ? code : null,
      });
      rec.setError(code, message);
      emit(rec.close(code, { bytesIn: bytesIn ?? 0, bytesOut: 0 }));
    } catch {
      // recording never breaks the refusal
    }
  }

  async function onTls(sock, hello, port, bytes) {
    const plan = planOf();
    const { allow, allowPrivate } = settingsOf(plan);
    const sni = hello.sni || null;
    if (!sni || !findAllowed(allow, sni, port)) {
      log(`external-egress blocked tls sni=${sni ?? '-'} port=${port}`);
      sock.destroy();
      tlsRefusal(plan, {
        sni,
        code: EGRESS_BLOCKED,
        message: sni
          ? `TLS server name "${sni}" is not allowed on external egress port ${port}`
          : `TLS connection without server name (SNI) on external egress port ${port}${hello.error ? ` (${hello.error})` : ''}`,
        bytesIn: bytes,
      });
      return;
    }
    let address;
    try {
      address = await resolveExternal(sni, { lookup, allowPrivate });
    } catch (err) {
      log(`external-egress refused tls sni=${sni} port=${port} ${err.code}${err.address ? ` address=${err.address}` : ''}`);
      sock.destroy();
      tlsRefusal(plan, { sni, code: err.code === EGRESS_PRIVATE_BLOCKED ? EGRESS_PRIVATE_BLOCKED : 'upstream-refused', message: err.message, bytesIn: bytes });
      return;
    }
    if (sock.destroyed) return;
    relayer.relay(sock, {
      direction: 'egress',
      host: address,
      port,
      from: serviceIdOf(plan),
      to: `${EXTERNAL_PEER_PREFIX}${sni}`,
      tls: { sni, version: null, mode: 'passthrough' },
    });
  }

  // ── plain HTTP: Host check + request relay ────────────────────────────────

  function startRecord(plan, req, hostname, port) {
    const capture = captureFor(plan);
    const { path, query } = splitUrl(req.url);
    return capture.startHttp({
      method: req.method,
      path,
      query,
      headers: req.headers,
      direction: 'egress',
      kind: 'http',
      httpVersion: req.httpVersion,
      peer: { from: serviceIdOf(plan), to: `${EXTERNAL_PEER_PREFIX}${hostname || 'unknown'}` },
    });
  }

  function onRequest(listenPort, req, res) {
    const port = req.socket?.localPort || listenPort;
    const plan = planOf();
    const { allow, allowPrivate } = settingsOf(plan);
    const hostname = hostnameOf(req.headers.host);
    const rec = startRecord(plan, req, hostname, port);
    if (!hostname || !findAllowed(allow, hostname, port)) {
      // §X8 / §K2 E: not allowed → close the connection, record an egress-blocked event.
      log(`external-egress blocked http host=${hostname || '-'} port=${port}`);
      rec.setDecision({ decision: 'reject', decidedBy: 'policy', reason: EGRESS_BLOCKED });
      rec.setError(EGRESS_BLOCKED, hostname
        ? `host "${hostname}" is not allowed on external egress port ${port}`
        : `request without Host on external egress port ${port}`);
      req.socket.destroy();
      completeExchange(deps, rec);
      return;
    }
    rec.setDecision({ decision: 'passthrough', decidedBy: 'policy' });
    const base = { 'x-air-trace-id': rec.traceId };
    resolveExternal(hostname, { lookup, allowPrivate }).then(
      (address) => {
        if (res.destroyed || req.socket.destroyed) {
          rec.setError('client-aborted', 'client closed the connection before the request was relayed');
          completeExchange(deps, rec);
          return;
        }
        forwardHttp({
          req,
          res,
          rec,
          host: address,
          port,
          path: req.url,
          // Host is kept: the external server sees the name the Target used.
          headers: upstreamRequestHeaders(req.headers),
          agent,
          timeoutMs: upstreamTimeoutOf(plan),
          errorHeaders: base,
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
      },
      (err) => {
        const priv = err.code === EGRESS_PRIVATE_BLOCKED;
        log(`external-egress refused http host=${hostname} port=${port} ${err.code}${err.address ? ` address=${err.address}` : ''}`);
        if (priv) rec.setDecision({ decision: 'reject', decidedBy: 'policy', reason: EGRESS_PRIVATE_BLOCKED });
        req.on('data', (c) => rec.setRequestBody(c));
        req.resume();
        sendProxyError(req, res, rec, 502, priv ? EGRESS_PRIVATE_BLOCKED : 'upstream-refused', err.message, base);
        completeExchange(deps, rec);
      },
    );
  }

  function makeHttpServer(port) {
    const server = http.createServer({ keepAlive: true }, (req, res) => onRequest(port, req, res));
    server.on('clientError', (err, socket) => {
      if (socket.writable && !socket.destroyed) socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n');
      else socket.destroy();
    });
    // Upgrades (WebSocket) to external hosts are not relayed: refuse explicitly instead of hanging.
    server.on('upgrade', (req, socket) => {
      socket.end('HTTP/1.1 501 Not Implemented\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n'
        + JSON.stringify({ error: 'upgrade-not-supported', message: 'external egress does not relay protocol upgrades' }));
    });
    // Not listening itself: node:http starts its request/headers timeout tracking on 'listening'.
    server.emit('listening');
    httpServers.push(server);
    return server;
  }

  function makeListener(port) {
    const httpServer = makeHttpServer(port);
    return net.createServer({ allowHalfOpen: true, noDelay: true, keepAlive: true }, (sock) => {
      track(sock);
      sock.on('error', () => {});
      peekClientHello(sock, options.helloTimeoutMs ? { timeoutMs: options.helloTimeoutMs } : {}).then(({ closed, hello, bytes }) => {
        if (closed || !hello) {
          sock.destroy();
          return;
        }
        if (!hello.tls) {
          // Plain HTTP (§K2 B: emit('connection') then resume(), node:http reads the handle directly).
          httpServer.emit('connection', sock);
          sock.resume();
          return;
        }
        if (!hello.complete) {
          log(`external-egress tls hello incomplete port=${port} ${hello.error || ''}`);
          sock.destroy();
          return;
        }
        onTls(sock, hello, sock.localPort || port, bytes).catch(() => sock.destroy());
      }, () => sock.destroy());
    });
  }

  const plan = planOf();
  const host = options.host || deps.ips?.svc || null;
  const ports = Array.isArray(options.ports) ? options.ports : externalPortsOf(plan);
  if (!host) {
    if (ports.length) log('external-egress-unavailable: no svc interface to bind');
  } else {
    for (const port of ports) {
      const server = makeListener(port);
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen({ port, host }, () => {
            server.removeListener('error', reject);
            resolve();
          });
        });
      } catch (err) {
        log(`external-egress-unavailable: bind ${host}:${port} ${err?.code || err?.message || err}`);
        continue;
      }
      servers.push(server);
      listeners.push({ direction: 'egress', port: server.address().port, mode: EXTERNAL_MODE, ips: [host] });
    }
  }

  let closing = null;
  return {
    listeners,
    close() {
      if (!closing) {
        closing = (async () => {
          for (const s of httpServers) {
            s.closeAllConnections?.();
            s.close(() => {});
          }
          await relayer.close();
          await closeAll(servers, sockets, agent);
        })();
      }
      return closing;
    },
  };
}
