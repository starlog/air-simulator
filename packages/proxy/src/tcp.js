// TCP relay for tcp passthrough services.
import net from 'node:net';
import { createDecoder } from './decoders/index.js';
import { isConnectError, targetPoolOf } from './targets.js';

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
 * @param {object} deps { cfg, ips, plan, capture, ingest, metrics, targetHost, tcpIdleMs, bindHosts, targets? }.
 * @returns {Promise<{ listeners: object[], close: () => Promise<void> }>}
 */
export async function startTcpRelay(deps) {
  const targetHost = deps.targetHost || deps.cfg?.targetHost || 'target';
  const targetPool = targetPoolOf(deps, targetHost);
  const replicaPool = targetPool.size > 1 ? targetPool : null;
  const idleMs = deps.tcpIdleMs ?? DEFAULT_IDLE_MS;
  const plan = resolve(deps.plan) || {};
  const ips = deps.ips || {};
  const servers = [];
  const sockets = new Set();
  const listeners = [];
  const pending = new Set();

  function relay(client, { direction, host, port, from, to, capture: capCfg, targets }) {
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
      })
      : null;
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
      up.on('data', (b) => { bytesOut += b.length; rec?.payloadAdd?.('out', b); decode('out', b); });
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
          });
        },
        { direction: 'ingress', mode: 'tcp' },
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
        }),
        { direction: 'egress', mode: 'tcp' },
      );
    }
  } catch (err) {
    for (const s of servers) s.close();
    throw err;
  }

  return {
    listeners,
    async close() {
      for (const s of sockets) s.destroy();
      await Promise.all([...pending]);
      await Promise.all(servers.map((s) => new Promise((r) => s.close(() => r()))));
    },
  };
}
