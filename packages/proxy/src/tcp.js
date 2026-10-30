// TCP relay for tcp passthrough services.
import net from 'node:net';
import { createDecoder } from './decoders/index.js';
import { isConnectError, targetPoolOf } from './targets.js';
import { peekClientHello, parseServerHelloVersion, MAX_CLIENT_HELLO_BYTES } from './tls.js';

const DEFAULT_IDLE_MS = 5 * 60 * 1000;

const resolve = (x) => (typeof x === 'function' ? x() : x);

function listen(server, port, host) {
  return new Promise((res, rej) => {
    const onError = (err) => rej(err);
    server.once('error', onError);
    server.listen({ port, host }, () => {
      server.off('error', onError);
      res();
    });
  });
}

/**
 * Connection relay shared by the tcp listeners and the TLS passthrough listeners (M4 §X7): `relay(client, opts)`
 * pipes one accepted socket to host:port and records the tcp events (open / close, payload, decoder messages).
 * opts: { direction, host, port, from, to, capture (listener capture cfg), targets (replica pool), tls }.
 * `tls` ({ sni, mode: 'passthrough' }) puts `tls` on the connection events; the negotiated version is read from the
 * server's first record (ServerHello) and recorded on the close event.
 * @param {object} deps { cfg, capture, ingest, metrics, tcpIdleMs }.
 * @returns {{ relay: (client: net.Socket, opts: object) => void, sockets: Set<net.Socket>,
 *   close: () => Promise<void> }} close() destroys the open connections and waits for pending payload uploads.
 */
export function createRelayer(deps) {
  const idleMs = deps.tcpIdleMs ?? DEFAULT_IDLE_MS;
  const sockets = new Set();
  const pending = new Set();

  function relay(client, { direction, host, port, from, to, capture: capCfg, targets, tls: tlsInfo }) {
    sockets.add(client);
    const pool = targets && targets.size > 1 ? targets : null;
    let target = { host, port, replica: null };
    const pickTarget = () => {
      if (!pool) return;
      const t = pool.pick();
      target = { host: t.host, port: t.port ?? port, replica: t.replica };
    };
    pickTarget();
    const capture = resolve(deps.capture);
    const decoderName = capCfg && typeof capCfg.decoder === 'string' && capCfg.decoder ? capCfg.decoder : null;
    const rec = capture
      ? capture.tcpOpen({
        direction,
        peer: { from, to },
        payload: capCfg && capCfg.payload === true
          ? { enabled: true, max: capCfg.maxBytesPerDirection }
          : undefined,
        ...(decoderName ? { decoder: decoderName } : {}),
        ...(tlsInfo ? { tls: tlsInfo } : {}),
      })
      : null;
    // M4 §X7: the negotiated version of a passthrough connection comes from the server's first record.
    let serverHello = tlsInfo && rec && typeof rec.setTls === 'function' ? Buffer.alloc(0) : null;
    const peekServerHello = (b) => {
      if (!serverHello) return;
      serverHello = Buffer.concat([serverHello, b]);
      const r = parseServerHelloVersion(serverHello);
      if (!r.complete && serverHello.length < MAX_CLIENT_HELLO_BYTES) return;
      serverHello = null;
      if (r.version) rec.setTls({ ...tlsInfo, version: r.version });
    };
    if (rec && pool) rec.setTarget?.({ replica: target.replica, host: target.host });
    if (rec) {
      const opened = rec.opened();
      deps.ingest?.enqueue?.(opened);
    }
    // M4 §X2: decoded messages become tcp-message events (needs the capture to build them).
    const decoder = rec && decoderName && typeof capture.tcpMessage === 'function' ? createDecoder(decoderName) : null;
    let requestTs = null; // first client chunk not yet answered by an emitted message
    const emitMessages = (msgs) => {
      if (!msgs || !msgs.length) return;
      const now = new Date();
      for (const m of msgs) {
        try {
          deps.ingest?.enqueue?.(capture.tcpMessage(rec, m, { ts: requestTs ?? now, endTs: now }));
        } catch {
          // a bad message never breaks the relay
        }
      }
      requestTs = null;
    };
    const decode = (dir, b) => {
      if (!decoder || decoder.status !== 'ok') return;
      if (dir === 'in' && requestTs === null) requestTs = new Date();
      emitMessages(decoder.push(dir, b));
    };
    let bytesIn = 0;
    let bytesOut = 0;
    let reason = null;
    let done = false;
    let upstreamOk = false;
    let upstream = null;
    let failedOver = false;
    let piped = false;

    const finish = (why) => {
      if (done) return;
      done = true;
      reason = reason || why;
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
      if (rec) {
        if (reason === 'upstream-refused') rec.setError('upstream-refused', `cannot connect to ${target.host}:${target.port}`);
        if (decoder) {
          if (decoder.status === 'ok') emitMessages(decoder.end());
          rec.setDecoder({ name: decoderName, status: decoder.status, messages: decoder.messages, error: decoder.error });
        }
        const ev = rec.close(reason, { bytesIn, bytesOut });
        const emit = () => {
          deps.ingest?.enqueue?.(ev);
          deps.metrics?.record?.(ev);
        };
        if (rec.payloadEnabled) {
          const p = rec.finishPayload().catch(() => {}).then(emit).finally(() => pending.delete(p));
          pending.add(p);
        } else emit();
      }
    };

    // Both directions finished cleanly.
    let ended = 0;
    const onEnd = () => {
      ended += 1;
      if (ended >= 2) finish('end');
    };

    const startPiping = () => {
      if (piped) return;
      piped = true;
      client.on('data', (b) => { bytesIn += b.length; rec?.payloadAdd?.('in', b); decode('in', b); });
      client.pipe(upstream);
      upstream.pipe(client);
    };

    const connectUpstream = () => {
      const up = net.connect({ host: target.host, port: target.port });
      upstream = up;
      sockets.add(up);
      up.on('data', (b) => { bytesOut += b.length; rec?.payloadAdd?.('out', b); decode('out', b); peekServerHello(b); });
      up.once('connect', () => {
        upstreamOk = true;
        if (pool) startPiping();
      });
      if (idleMs > 0) up.setTimeout(idleMs, () => { reason = 'timeout'; finish('timeout'); });
      up.on('error', (err) => {
        if (up !== upstream) return;
        // §X5: the replica refused the connection (no client byte was read yet): skip it, try the next one once.
        if (pool && !upstreamOk && !failedOver && !done && isConnectError(err)) {
          failedOver = true;
          pool.markDown(target.replica);
          sockets.delete(up);
          up.destroy();
          pickTarget();
          if (rec) rec.setTarget?.({ replica: target.replica, host: target.host });
          connectUpstream();
          return;
        }
        if (!upstreamOk) finish('upstream-refused');
        else finish(err.code === 'ECONNRESET' ? 'reset' : 'reset');
      });
      up.once('end', () => { if (up === upstream) onEnd(); });
      up.once('close', () => { if (up === upstream) finish(upstreamOk ? 'end' : 'upstream-refused'); });
    };

    connectUpstream();
    // Without replicas the client bytes are piped right away (buffered until the connection is up, M3).
    if (!pool) startPiping();

    if (idleMs > 0) {
      client.setTimeout(idleMs, () => { reason = 'timeout'; finish('timeout'); });
    }
    client.on('error', () => finish('reset'));
    client.once('end', onEnd);
    client.once('close', () => finish('end'));
  }

  return {
    relay,
    sockets,
    async close() {
      for (const s of sockets) s.destroy();
      await Promise.all([...pending]);
    },
  };
}

/**
 * Relays one connection of a TLS passthrough listener (M4 §X7): waits for the ClientHello (whole first record),
 * records its SNI and relays L4 (`tls.mode 'passthrough'`). A client that leaves before is just closed.
 * @param {ReturnType<typeof createRelayer>} relayer
 * @param {net.Socket} client
 * @param {object} opts relay() options (without `tls`).
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<void>}
 */
export async function relayTlsPassthrough(relayer, client, opts, options = {}) {
  const { closed, hello } = await peekClientHello(client, options);
  if (closed) {
    client.destroy();
    return;
  }
  relayer.relay(client, { ...opts, tls: { sni: hello?.sni ?? null, version: null, mode: 'passthrough' } });
}

/**
 * TCP relay for tcp passthrough services.
 * Ingress listeners with mode 'tcp' are bound on the sim and ctl IPs and relay to target:<port>;
 * egress tcp ports are bound on the svc IP and relay to the single destination's simIp:port.
 * Bytes are counted on the fly without buffering.
 * When the listener's `capture.decoder` is set (M4 §X2), every chunk of both directions also goes to the decoder
 * and each completed message is enqueued as a `tcp-message` event (capture.tcpMessage); the close event gets
 * `tcp.decoder`. Raw payload capture (`capture.payload`) is independent of the decoder.
 * Target replicas (M4 §X5, `deps.targets` or cfg.targetHosts): ingress connections go round-robin to the replicas
 * (event `target`); the client bytes are read only once a replica accepted the connection, so a refused connect
 * marks the replica down and connects once to the next replica.
 * TLS passthrough (M4 §X7): a tcp listener / egress entry with `tls: 'passthrough'` records the ClientHello SNI.
 * @param {object} deps { cfg, ips, plan, capture, ingest, metrics, targetHost, tcpIdleMs, bindHosts, targets? }.
 * @returns {Promise<{ listeners: object[], close: () => Promise<void> }>}
 */
export async function startTcpRelay(deps) {
  const targetHost = deps.targetHost || deps.cfg?.targetHost || 'target';
  const targetPool = targetPoolOf(deps, targetHost);
  const replicaPool = targetPool.size > 1 ? targetPool : null;
  const plan = resolve(deps.plan) || {};
  const ips = deps.ips || {};
  const servers = [];
  const listeners = [];
  const relayer = createRelayer(deps);
  const relay = (client, opts, tlsMode) => {
    if (tlsMode === 'passthrough') relayTlsPassthrough(relayer, client, opts).catch(() => client.destroy());
    else relayer.relay(client, opts);
  };

  async function bind(hosts, port, handler, info) {
    for (const h of hosts) {
      const server = net.createServer({ allowHalfOpen: true }, handler);
      await listen(server, port, h);
      servers.push(server);
      listeners.push({ ...info, port: server.address().port, ip: h });
    }
  }

  const binds = deps.bindHosts || {};
  try {
    for (const l of plan.ingress || []) {
      if (l.mode !== 'tcp') continue;
      const hosts = binds.ingress || [ips.sim, ips.ctl].filter(Boolean);
      await bind(
        hosts,
        l.port,
        (sock) => {
          const cap = resolve(deps.capture);
          const from = cap ? cap.peerOf(sock.remoteAddress) : 'unknown';
          relay(sock, {
            direction: 'ingress',
            host: targetHost,
            port: l.port,
            from,
            to: deps.cfg?.serviceId,
            capture: l.capture,
            targets: replicaPool,
          }, l.tls);
        },
        { direction: 'ingress', mode: 'tcp', ...(l.tls === 'passthrough' ? { tls: 'passthrough' } : {}) },
      );
    }
    for (const l of plan.egress || []) {
      if (l.mode !== 'tcp') continue;
      const dest = (l.destinations || [])[0];
      if (!dest) continue;
      const hosts = binds.egress || [ips.svc].filter(Boolean);
      await bind(
        hosts,
        l.port,
        (sock) => relay(sock, {
          direction: 'egress',
          host: dest.simIp,
          port: dest.port ?? l.port,
          from: deps.cfg?.serviceId,
          to: dest.serviceId,
          capture: l.capture,
        }, (dest.tls ?? l.tls) === 'passthrough' ? 'passthrough' : null),
        { direction: 'egress', mode: 'tcp', ...(l.tls === 'passthrough' ? { tls: 'passthrough' } : {}) },
      );
    }
  } catch (err) {
    for (const s of servers) s.close();
    throw err;
  }

  return {
    listeners,
    async close() {
      await relayer.close();
      await Promise.all(servers.map((s) => new Promise((r) => s.close(() => r()))));
    },
  };
}

/**
 * L4 relay of the non-tcp ingress listeners whose serve is `tls: 'passthrough'` (M4 §X7): the Target serves its own
 * TLS; the proxy binds the listener port on `hosts` (sim + ctl IPs), records the ClientHello SNI and relays to
 * target:<targetPort> (Target replicas like the tcp relay). No HTTP decisions on these listeners.
 * @param {object} deps startTcpRelay() deps.
 * @param {{ listeners: Array<{ port: number, targetPort?: number, mode?: string, capture?: object }>, hosts: string[] }} o
 * @returns {Promise<{ listeners: object[], close: () => Promise<void> }>} listeners: one report per bound port
 *   `{ direction: 'ingress', port, mode, ips, tls: 'passthrough' }`.
 */
export async function startTlsPassthrough(deps, o = {}) {
  const targetHost = deps.targetHost || deps.cfg?.targetHost || 'target';
  const targetPool = targetPoolOf(deps, targetHost);
  const replicaPool = targetPool.size > 1 ? targetPool : null;
  const hosts = (o.hosts || []).length ? o.hosts : [undefined];
  const servers = [];
  const listeners = [];
  const relayer = createRelayer(deps);
  try {
    for (const l of o.listeners || []) {
      let bound = l.port;
      for (const h of hosts) {
        const server = net.createServer({ allowHalfOpen: true }, (sock) => {
          const cap = resolve(deps.capture);
          relayTlsPassthrough(relayer, sock, {
            direction: 'ingress',
            host: targetHost,
            port: l.targetPort ?? l.port,
            from: cap ? cap.peerOf(sock.remoteAddress) : 'unknown',
            to: deps.cfg?.serviceId,
            capture: l.capture,
            targets: replicaPool,
          }).catch(() => sock.destroy());
        });
        await listen(server, bound, h);
        servers.push(server);
        if (!bound) bound = server.address().port;
      }
      listeners.push({ direction: 'ingress', port: bound, mode: l.mode || 'http', ips: hosts.filter(Boolean), tls: 'passthrough' });
    }
  } catch (err) {
    await relayer.close();
    await Promise.all(servers.map((s) => new Promise((r) => s.close(() => r()))));
    throw err;
  }
  return {
    listeners,
    async close() {
      await relayer.close();
      await Promise.all(servers.map((s) => new Promise((r) => s.close(() => r()))));
    },
  };
}
