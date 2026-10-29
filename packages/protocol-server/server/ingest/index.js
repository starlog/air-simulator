// Ingest pipeline: proxy tokens, auth, events, heartbeat deltas, plans and the control channel.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { HttpError } from '../errors.js';
import { createMetaVerifier } from '../runs/meta-verify.js';
import { hasPendingBody } from '../bodies/index.js';

const FINISHED = new Set(['stopped', 'failed']);
const ACK_TIMEOUT_MS = 10000;
const KEEPALIVE_MS = 15000;
const RATE_PER_SEC = 20;
const SAMPLE_PER_SEC = 50;
const KEY_FIELDS = ['direction', 'peer', 'operationKey', 'decision', 'statusClass'];

const sha256 = (s) => createHash('sha256').update(s).digest('hex');

function isLoopbackAddr(addr) {
  const a = String(addr || '').replace(/^::ffff:/i, '');
  return a === '::1' || /^127\./.test(a);
}

function ipv4ToInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((n) => n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

function inCidr(ip, cidr) {
  const [base, bitsRaw] = String(cidr || '').split('/');
  const b = ipv4ToInt(base);
  const x = ipv4ToInt(String(ip || '').replace(/^::ffff:/i, ''));
  if (b === null || x === null) return false;
  const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
  if (!(bits >= 0 && bits <= 32)) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((b & mask) >>> 0) === ((x & mask) >>> 0);
}

function configIsLoopback(host) {
  const h = String(host || '').trim().toLowerCase();
  return h === 'localhost' || h === '::1' || h === '[::1]' || /^127\./.test(h);
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * Creates the ingest service.
 * @param {object} ctx { config, store, hub, log, conformance?, ... }.
 * @returns {object} Ingest API (issueToken, revokeRun, authenticate, control, waitForProxyReady, handlers).
 */
export function createIngest(ctx) {
  const { store } = ctx;
  const buckets = new Map(); // tokenHash -> { tokens, at }
  const connections = new Map(); // runId:serviceId -> { res, timer }
  const pending = new Map(); // requestId -> { resolve, reject, timer, runId, serviceId, command }
  const readyWaiters = new Map(); // runId:serviceId -> Set<fn>
  const sampleWindow = new Map(); // runId -> { sec, n }
  const k = (runId, serviceId) => `${runId}:${serviceId}`;

  function publish(runId, type, data) {
    try {
      ctx.hub?.publish?.(runId, type, data);
    } catch (err) {
      ctx.log?.warn?.({ err }, 'hub publish failed');
    }
  }

  async function issueToken(runId, serviceId) {
    const token = randomBytes(32).toString('base64url');
    await store.services.setTokenHash(runId, serviceId, sha256(token));
    return token;
  }

  async function revokeRun(runId) {
    const list = await store.services.listByRun(runId);
    for (const s of list) {
      await store.services.setTokenHash(runId, s.serviceId, null);
    }
    for (const [key, c] of [...connections]) {
      if (key.startsWith(`${runId}:`)) {
        clearInterval(c.timer);
        c.res.end();
        connections.delete(key);
      }
    }
    for (const [id, p] of [...pending]) {
      if (p.runId === runId) {
        clearTimeout(p.timer);
        pending.delete(id);
        p.reject(new Error('run revoked'));
      }
    }
  }

  function rateLimited(hash) {
    const now = Date.now();
    let b = buckets.get(hash);
    if (!b) {
      b = { tokens: RATE_PER_SEC, at: now };
      buckets.set(hash, b);
    }
    b.tokens = Math.min(RATE_PER_SEC, b.tokens + ((now - b.at) / 1000) * RATE_PER_SEC);
    b.at = now;
    if (b.tokens < 1) return true;
    b.tokens -= 1;
    return false;
  }

  function sourceAllowed(req) {
    if (configIsLoopback(ctx.config?.ingestHost)) return true;
    const addr = req.socket?.remoteAddress;
    return isLoopbackAddr(addr) || inCidr(addr, ctx.config?.subnetPool);
  }

  /** Express middleware: sets req.proxy = { runId, serviceId, tokenHash }. */
  async function auth(req, res, next) {
    try {
      if (!sourceAllowed(req)) {
        req.socket.destroy();
        return;
      }
      const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
      if (!m) throw new HttpError(401, 'unauthorized', 'missing bearer token');
      const hash = sha256(m[1]);
      const svc = await store.services.findByTokenHash(hash);
      if (!svc) throw new HttpError(401, 'unauthorized', 'invalid token');
      const run = await store.runs.get(svc.runId);
      if (run && FINISHED.has(run.status)) throw new HttpError(403, 'run_finished', 'run is not active');
      if (rateLimited(hash)) throw new HttpError(429, 'rate_limited', 'too many requests');
      req.proxy = { runId: svc.runId, serviceId: svc.serviceId, tokenHash: hash };
      next();
    } catch (err) {
      next(err);
    }
  }

  // ---- control channel ----
  function attachControl(req, res) {
    const { runId, serviceId } = req.proxy;
    const key = k(runId, serviceId);
    const old = connections.get(key);
    if (old) {
      clearInterval(old.timer);
      old.res.end();
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    const timer = setInterval(() => res.write(': keep-alive\n\n'), KEEPALIVE_MS);
    timer.unref?.();
    const conn = { res, timer };
    connections.set(key, conn);
    req.on('close', () => {
      clearInterval(timer);
      if (connections.get(key) === conn) connections.delete(key);
    });
  }

  const control = {
    connected: (runId, serviceId) => connections.has(k(runId, serviceId)),
    /** Sends a command and resolves with the ack result; rejects on timeout or failed ack. */
    send(runId, serviceId, command, { timeoutMs = ACK_TIMEOUT_MS } = {}) {
      const conn = connections.get(k(runId, serviceId));
      if (!conn) return Promise.reject(new Error(`control channel not connected: ${runId}/${serviceId}`));
      const cmd = { ...command, requestId: command.requestId || randomUUID() };
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(cmd.requestId);
          reject(new Error(`control command timed out: ${cmd.type}`));
        }, timeoutMs);
        pending.set(cmd.requestId, { resolve, reject, timer, runId, serviceId, command: cmd });
        conn.res.write(`event: command\ndata: ${JSON.stringify(cmd)}\n\n`);
      });
    },
  };

  async function handleAck(proxy, body) {
    const p = pending.get(body?.requestId);
    if (!p || p.runId !== proxy.runId || p.serviceId !== proxy.serviceId) {
      throw new HttpError(404, 'unknown_request', 'no pending command for requestId');
    }
    pending.delete(body.requestId);
    clearTimeout(p.timer);
    if (p.command.type === 'conform.run' && typeof ctx.conformance?.recordResults === 'function') {
      try {
        await ctx.conformance.recordResults(p.command.reportId, body.result);
      } catch (err) {
        ctx.log?.warn?.({ err }, 'recordResults failed');
      }
    }
    if (body.ok === false) p.reject(new Error(body.error || 'command failed'));
    else p.resolve(body.result);
    return { ok: true };
  }

  // ---- proxy readiness ----
  async function handleReady(proxy, body = {}) {
    const { runId, serviceId } = proxy;
    const readyAt = new Date();
    await store.services.upsert(runId, serviceId, {
      'proxy.status': 'ready',
      'proxy.ready': true,
      'proxy.readyAt': readyAt,
      'proxy.listeners': body.listeners ?? [],
      'proxy.ips': body.ips ?? [],
      'proxy.version': body.version ?? null,
      'proxy.epoch': body.epoch ?? null,
    });
    publish(runId, 'service.status', { serviceId, proxyStatus: 'ready', epoch: body.epoch ?? null });
    const set = readyWaiters.get(k(runId, serviceId));
    if (set) {
      readyWaiters.delete(k(runId, serviceId));
      for (const fn of set) fn(true);
    }
    return { ok: true };
  }

  async function waitForProxyReady(runId, serviceId, timeoutMs = 30000) {
    const svc = await store.services.get(runId, serviceId);
    if (svc?.proxy?.ready) return true;
    return new Promise((resolve, reject) => {
      const key = k(runId, serviceId);
      let timer;
      const fn = () => {
        clearTimeout(timer);
        resolve(true);
      };
      timer = setTimeout(() => {
        readyWaiters.get(key)?.delete(fn);
        reject(new Error(`proxy not ready within ${timeoutMs}ms: ${runId}/${serviceId}`));
      }, timeoutMs);
      if (!readyWaiters.has(key)) readyWaiters.set(key, new Set());
      readyWaiters.get(key).add(fn);
    });
  }

  // ---- events ----
  function sampleAllowed(runId) {
    const sec = Math.floor(Date.now() / 1000);
    let w = sampleWindow.get(runId);
    if (!w || w.sec !== sec) {
      w = { sec, n: 0 };
      sampleWindow.set(runId, w);
    }
    if (w.n >= SAMPLE_PER_SEC) return false;
    w.n += 1;
    return true;
  }

  function toSample(e) {
    return {
      id: e.id ?? e._id,
      ts: e.ts,
      runId: e.runId,
      serviceId: e.serviceId,
      direction: e.direction,
      // kind/system let live views apply the same filters as the stored-event query.
      kind: e.kind,
      system: !!e.system,
      traceId: e.traceId ?? null,
      peer: e.peer,
      protocolId: e.protocolId ?? null,
      operationKey: e.operationKey,
      decision: e.decision,
      classification: e.classification,
      phase: e.phase,
      status: e.response?.status ?? null,
      latencyMs: e.timing?.totalMs ?? null,
      response: { status: e.response?.status ?? null, bodySize: e.response?.bodySize ?? null },
      ...(e.tcp ? { tcp: { bytesIn: e.tcp.bytesIn, bytesOut: e.tcp.bytesOut } } : {}),
    };
  }

  async function ingestEvents(proxy, text) {
    const rejected = [];
    const valid = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        rejected.push({ id: null, reason: 'parse' });
        continue;
      }
      if (!e || typeof e !== 'object' || Array.isArray(e)) {
        rejected.push({ id: null, reason: 'parse' });
        continue;
      }
      const id = e.id ?? e._id ?? null;
      if (e.runId !== proxy.runId || e.serviceId !== proxy.serviceId) {
        rejected.push({ id, reason: 'scope' });
        continue;
      }
      if (id === null) {
        rejected.push({ id, reason: 'id' });
        continue;
      }
      valid.push(e);
    }
    const r = await store.events.insertBatch(valid);
    // Full bodies (§S1) uploaded before their event: copy the stored refs onto the events. Also re-applied
    // when a closed event replaced an open one that already carried the ref.
    const withBodies = valid.filter(hasPendingBody).map((e) => e.id ?? e._id);
    if (withBodies.length && typeof ctx.bodies?.applyPending === 'function') {
      try {
        await ctx.bodies.applyPending(proxy.runId, proxy.serviceId, withBodies);
      } catch (err) {
        ctx.log?.warn?.({ err: err?.message, runId: proxy.runId }, 'body ref apply failed');
      }
    }
    // Only non-system traffic (health checks, probes etc. are system) counts as Run activity.
    const userTraffic = r.accepted > 0 && valid.some((e) => e.system !== true);
    if (r.accepted) await store.runs.incEventCount?.(proxy.runId, r.accepted);
    if (userTraffic) {
      try {
        ctx.lifecycle?.touch?.(proxy.runId);
      } catch (err) {
        ctx.log?.warn?.({ err }, 'lifecycle touch failed');
      }
    }
    for (const e of valid) {
      if (!sampleAllowed(proxy.runId)) break;
      publish(proxy.runId, 'event.sample', toSample(e));
    }
    return { accepted: r.accepted, duplicates: r.duplicates, rejected };
  }

  // ---- heartbeat ----
  async function ingestHeartbeat(proxy, body = {}) {
    const { runId, serviceId } = proxy;
    const epoch = body.epoch ?? 0;
    const now = new Date();
    const docs = [];
    const totals = { count: 0, errors: 0, bytesIn: 0, bytesOut: 0 };
    for (const c of Array.isArray(body.counters) ? body.counters : []) {
      const key = {};
      for (const f of KEY_FIELDS) key[f] = c.key?.[f] ?? null;
      const keyStr = JSON.stringify(KEY_FIELDS.map((f) => key[f]));
      const prev = (await store.heartbeats.get(runId, serviceId, epoch, keyStr)) || null;
      const cur = {
        count: num(c.count),
        errors: num(c.errors),
        bytesIn: num(c.bytesIn),
        bytesOut: num(c.bytesOut),
        latency: (c.latency || []).map(num),
        violations: { request: num(c.violations?.request), response: num(c.violations?.response) },
      };
      const p = prev || { count: 0, errors: 0, bytesIn: 0, bytesOut: 0, latency: [], violations: { request: 0, response: 0 } };
      // A counter going backwards means the proxy restarted without a new epoch: treat as from zero.
      const reset = cur.count < p.count;
      const base = reset ? { count: 0, errors: 0, bytesIn: 0, bytesOut: 0, latency: [], violations: { request: 0, response: 0 } } : p;
      const d = {
        count: cur.count - base.count,
        errors: cur.errors - base.errors,
        bytesIn: cur.bytesIn - base.bytesIn,
        bytesOut: cur.bytesOut - base.bytesOut,
        latency: cur.latency.map((v, i) => Math.max(0, v - (base.latency?.[i] || 0))),
        violations: {
          request: Math.max(0, cur.violations.request - (base.violations?.request || 0)),
          response: Math.max(0, cur.violations.response - (base.violations?.response || 0)),
        },
      };
      await store.heartbeats.set(runId, serviceId, epoch, keyStr, cur);
      const nonZero =
        d.count > 0 || d.errors > 0 || d.bytesIn > 0 || d.bytesOut > 0 ||
        d.latency.some((v) => v > 0) || d.violations.request > 0 || d.violations.response > 0;
      if (!nonZero) continue;
      docs.push({ ts: now, meta: { runId, serviceId, ...key }, ...d });
      totals.count += d.count;
      totals.errors += d.errors;
      totals.bytesIn += d.bytesIn;
      totals.bytesOut += d.bytesOut;
    }
    if (docs.length) await store.metrics.insertDeltas(docs);
    const health = body.health ? { status: body.health.status ?? null, detail: body.health.detail ?? null } : null;
    await store.services.upsert(runId, serviceId, {
      'proxy.status': health?.status ?? 'running',
      'proxy.lastHeartbeatAt': now,
      'proxy.queue': num(body.queue),
      'proxy.dropped': num(body.dropped),
      // Disk spool size (§X9), null when the proxy runs without a spool.
      'proxy.spool':
        body.spool && typeof body.spool === 'object'
          ? { bytes: num(body.spool.bytes), segments: num(body.spool.segments) }
          : null,
      'proxy.epoch': epoch,
      'proxy.health': health,
      'proxy.planRevision': body.planRevision ?? null,
      'proxy.gauges': body.gauges ?? {},
    });
    publish(runId, 'metrics.tick', { serviceId, ts: now.toISOString(), ...totals, gauges: body.gauges ?? {} });
    return { ok: true, deltas: docs.length };
  }

  // Runtime metadata verification (FR-2.3). ctx.ingest is resolved at call time; until it is assigned
  // the verifier falls back to this module's own control channel.
  let verifier = null;
  const metaVerifier = () => {
    if (!verifier) verifier = createMetaVerifier(Object.assign(Object.create(ctx), { localControl: control }));
    return verifier;
  };

  /**
   * Stores the proxy's metadata endpoint result ({ ok, status?, metadata?, error?, attempts }) and
   * verifies it against the prepared metadata (mismatch -> recompile or fail, see runs/meta-verify.js).
   */
  async function storeProbeMeta(proxy, body = {}) {
    const metadata = body?.ok ? body.metadata ?? null : null;
    await store.services.upsert(proxy.runId, proxy.serviceId, {
      runtimeMetadata: metadata,
      runtimeMetadataError: body?.ok ? null : body?.error ?? 'probe failed',
      runtimeMetadataAt: new Date(),
    });
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return { ok: true };
    try {
      const r = await metaVerifier().verify(proxy.runId, proxy.serviceId, metadata);
      return {
        ok: true,
        verification: { action: r?.action ?? 'none', ...(r?.revision !== undefined && { revision: r.revision }) },
      };
    } catch (err) {
      ctx.log?.warn?.({ err: err?.message, runId: proxy.runId, serviceId: proxy.serviceId }, 'metadata verification failed');
      return { ok: true, verification: { action: 'error', error: err?.message ?? String(err) } };
    }
  }

  return {
    issueToken,
    revokeRun,
    auth,
    control,
    attachControl,
    handleAck,
    handleReady,
    waitForProxyReady,
    ingestEvents,
    ingestHeartbeat,
    storeProbeMeta,
  };
}
