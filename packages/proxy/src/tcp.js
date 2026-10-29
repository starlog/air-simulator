// TCP relay for tcp passthrough services.
import net from 'node:net';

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
 * @param {object} deps { cfg, ips, plan, capture, ingest, metrics, targetHost, tcpIdleMs, bindHosts }.
 * @returns {Promise<{ listeners: object[], close: () => Promise<void> }>}
 */
export async function startTcpRelay(deps) {
  const targetHost = deps.targetHost || deps.cfg?.targetHost || 'target';
  const idleMs = deps.tcpIdleMs ?? DEFAULT_IDLE_MS;
  const plan = resolve(deps.plan) || {};
  const ips = deps.ips || {};
  const servers = [];
  const sockets = new Set();
  const listeners = [];
  const pending = new Set();

  function relay(client, { direction, host, port, from, to, capture: capCfg }) {
    sockets.add(client);
    const capture = resolve(deps.capture);
    const rec = capture
      ? capture.tcpOpen({
        direction,
        peer: { from, to },
        payload: capCfg && capCfg.payload === true
          ? { enabled: true, max: capCfg.maxBytesPerDirection }
          : undefined,
      })
      : null;
    if (rec) {
      const opened = rec.opened();
      deps.ingest?.enqueue?.(opened);
    }
    let bytesIn = 0;
    let bytesOut = 0;
    let reason = null;
    let done = false;
    let upstreamOk = false;
    const upstream = net.connect({ host, port });
    sockets.add(upstream);

    const finish = (why) => {
      if (done) return;
      done = true;
      reason = reason || why;
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
      if (rec) {
        if (reason === 'upstream-refused') rec.setError('upstream-refused', `cannot connect to ${host}:${port}`);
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

    client.on('data', (b) => { bytesIn += b.length; rec?.payloadAdd?.('in', b); });
    upstream.on('data', (b) => { bytesOut += b.length; rec?.payloadAdd?.('out', b); });
    upstream.once('connect', () => { upstreamOk = true; });

    client.pipe(upstream);
    upstream.pipe(client);

    if (idleMs > 0) {
      client.setTimeout(idleMs, () => { reason = 'timeout'; finish('timeout'); });
      upstream.setTimeout(idleMs, () => { reason = 'timeout'; finish('timeout'); });
    }
    upstream.on('error', (err) => {
      if (!upstreamOk) finish('upstream-refused');
      else finish(err.code === 'ECONNRESET' ? 'reset' : 'reset');
    });
    client.on('error', () => finish('reset'));
    // Both directions finished cleanly.
    let ended = 0;
    const onEnd = () => {
      ended += 1;
      if (ended >= 2) finish('end');
    };
    client.once('end', onEnd);
    upstream.once('end', onEnd);
    client.once('close', () => finish('end'));
    upstream.once('close', () => finish(upstreamOk ? 'end' : 'upstream-refused'));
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
          relay(sock, { direction: 'ingress', host: targetHost, port: l.port, from, to: deps.cfg?.serviceId, capture: l.capture });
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
