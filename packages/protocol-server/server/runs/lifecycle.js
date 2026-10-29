// Run lifecycle service: TTL / idle auto-stop, expiry warnings and retained-resource cleanup.

const HOUR = 3600000;
export const DEFAULT_RUN_TTL_MS = 8 * HOUR;
export const DEFAULT_IDLE_TIMEOUT_MS = 2 * HOUR;
export const MAX_RUN_TTL_MS = 24 * HOUR;
/** Minimum interval between two lastActivityAt DB writes for the same run. */
export const TOUCH_WRITE_INTERVAL_MS = 10000;
/** Statuses that are subject to TTL/idle (a 'stopping' run is already on its way out). */
export const LIFECYCLE_STATUSES = ['pending', 'preparing', 'starting', 'running', 'degraded'];
/** Statuses in which a run can be idle (it serves traffic). */
const IDLE_STATUSES = new Set(['running', 'degraded']);
const RETAIN_STATUSES = ['stopped', 'failed'];
const MAX_PAGES = 20;
export const SYSTEM_ACTOR = Object.freeze({ userId: 'system', email: null });

const toMs = (v) => {
  if (v === undefined || v === null) return null;
  const n = v instanceof Date ? v.getTime() : typeof v === 'number' ? v : new Date(v).getTime();
  return Number.isFinite(n) ? n : null;
};

/** TTL of a run in ms (config.run.ttl, default 8h, capped at 24h). */
export function runTtlMs(run) {
  const v = Number(run?.config?.run?.ttl);
  const ttl = Number.isFinite(v) && v > 0 ? v : DEFAULT_RUN_TTL_MS;
  return Math.min(ttl, MAX_RUN_TTL_MS);
}

/** Idle timeout of a run in ms (config.run.idleTimeout, default 2h; 0 disables). */
export function runIdleTimeoutMs(run) {
  const raw = run?.config?.run?.idleTimeout;
  if (raw === undefined || raw === null) return DEFAULT_IDLE_TIMEOUT_MS;
  const v = Number(raw);
  return Number.isFinite(v) && v > 0 ? v : 0;
}

/**
 * Creates the lifecycle service.
 * @param {object} ctx Application context (store, controller, config, hub, team, log).
 * @returns {{ start: () => void, stop: () => void, touch: (runId: string, now?: number|Date) => Promise<void>|undefined,
 *   tick: (now?: number|Date) => Promise<{ stopped: Array<{ runId: string, reason: string }>, warned: Array<{ runId: string, kind: string }>, pruned: string[] }> }}
 */
export function createLifecycle(ctx) {
  const log = ctx.log || {};
  const lastTouch = new Map(); // runId -> ms of the latest activity seen in-process
  const lastWrite = new Map(); // runId -> ms of the latest lastActivityAt DB write
  const warned = new Set(); // `${runId}|${kind}|${deadline}`
  const stopping = new Set(); // runIds with an auto-stop in flight
  let timer = null;
  let running = null;

  const cfg = () => ctx.config || {};
  const warningMs = () => Number(cfg().ttlWarningMs ?? 900000);
  const retainMs = () => Number(cfg().retainTtlMs ?? 86400000);

  function warn(obj, msg) {
    log.warn?.(obj, msg);
  }

  function publish(runId, type, data) {
    try {
      ctx.hub?.publish?.(runId, type, data);
    } catch (err) {
      warn({ err: err?.message }, 'hub publish failed');
    }
  }

  async function systemAudit(action, runId, detail) {
    const record = ctx.team?.audit?.record;
    if (typeof record !== 'function') return;
    try {
      await record({ actor: { ...SYSTEM_ACTOR }, action, target: { kind: 'run', id: runId }, detail, ip: null });
    } catch (err) {
      warn({ err: err?.message, action, runId }, 'audit record failed');
    }
  }

  /** Records non-system activity for a run (in memory at once, in the DB at most every 10 s). */
  function touch(runId, now = Date.now()) {
    if (!runId) return undefined;
    const t = toMs(now) ?? Date.now();
    lastTouch.set(runId, Math.max(lastTouch.get(runId) ?? 0, t));
    const w = lastWrite.get(runId);
    if (w !== undefined && t - w < TOUCH_WRITE_INTERVAL_MS) return Promise.resolve();
    lastWrite.set(runId, t);
    const update = ctx.store?.runs?.update;
    if (typeof update !== 'function') return Promise.resolve();
    return Promise.resolve()
      .then(() => update.call(ctx.store.runs, runId, { lastActivityAt: new Date(t) }))
      .then(() => undefined)
      .catch((err) => warn({ runId, err: err?.message }, 'lifecycle touch write failed'));
  }

  async function listAll(status) {
    const out = [];
    let cursor;
    for (let i = 0; i < MAX_PAGES; i += 1) {
      const page = await ctx.store.runs.list({ status, limit: 1000, cursor });
      out.push(...(page?.items || []));
      cursor = page?.nextCursor;
      if (!cursor) break;
    }
    return out;
  }

  /** expiresAt of a run (ms); computed and persisted on first sight. */
  async function expiresAtOf(run) {
    const stored = toMs(run.expiresAt);
    if (stored !== null) return stored;
    const base = toMs(run.startedAt) ?? toMs(run.createdAt);
    if (base === null) return null;
    const expiresAt = base + runTtlMs(run);
    try {
      await ctx.store.runs.update(run._id, { expiresAt: new Date(expiresAt) });
    } catch (err) {
      warn({ runId: run._id, err: err?.message }, 'persisting expiresAt failed');
    }
    return expiresAt;
  }

  /** Idle deadline of a run (ms) or null when idle stop does not apply. */
  function idleDeadlineOf(run) {
    if (!IDLE_STATUSES.has(run.status)) return null;
    const timeout = runIdleTimeoutMs(run);
    if (!timeout) return null;
    const candidates = [toMs(run.lastActivityAt), toMs(run.startedAt), lastTouch.get(run._id) ?? null].filter((v) => v !== null);
    if (!candidates.length) {
      const created = toMs(run.createdAt);
      if (created === null) return null;
      candidates.push(created);
    }
    return Math.max(...candidates) + timeout;
  }

  function warnOnce(runId, kind, deadline, result) {
    const key = `${runId}|${kind}|${deadline}`;
    if (warned.has(key)) return;
    warned.add(key);
    publish(runId, 'alert', { kind, runId, expiresAt: new Date(deadline).toISOString() });
    result.warned.push({ runId, kind });
  }

  async function autoStop(run, reason, detail, result) {
    const runId = run._id;
    if (stopping.has(runId)) return;
    stopping.add(runId);
    try {
      await ctx.controller.stopRun(runId, { wait: false, reason });
      result.stopped.push({ runId, reason });
      log.info?.({ runId, reason }, 'run auto-stopped');
      await systemAudit('run.auto-stop', runId, { reason, ...detail });
    } catch (err) {
      stopping.delete(runId);
      warn({ runId, reason, err: err?.message }, 'auto-stop failed');
    }
  }

  async function checkActive(now, result) {
    const runs = await listAll(LIFECYCLE_STATUSES);
    const seen = new Set();
    for (const run of runs) {
      const runId = run._id;
      seen.add(runId);
      if (stopping.has(runId)) continue;
      try {
        const expiresAt = await expiresAtOf(run);
        const idleAt = idleDeadlineOf(run);
        if (expiresAt !== null && now >= expiresAt) {
          await autoStop(run, 'ttl-expired', { expiresAt: new Date(expiresAt).toISOString() }, result);
          continue;
        }
        if (idleAt !== null && now >= idleAt) {
          await autoStop(run, 'idle', { idleSince: new Date(idleAt - runIdleTimeoutMs(run)).toISOString() }, result);
          continue;
        }
        const w = warningMs();
        if (expiresAt !== null && now >= expiresAt - w) warnOnce(runId, 'ttl-warning', expiresAt, result);
        if (idleAt !== null && now >= idleAt - w) warnOnce(runId, 'idle-warning', idleAt, result);
      } catch (err) {
        warn({ runId, err: err?.message }, 'lifecycle check failed');
      }
    }
    // Forget in-memory state of runs that are no longer active.
    for (const id of [...lastTouch.keys()]) if (!seen.has(id)) lastTouch.delete(id);
    for (const id of [...lastWrite.keys()]) if (!seen.has(id)) lastWrite.delete(id);
    for (const id of [...stopping]) if (!seen.has(id)) stopping.delete(id);
    for (const key of [...warned]) if (!seen.has(key.split('|')[0])) warned.delete(key);
  }

  async function pruneRetained(now, result) {
    if (typeof ctx.controller?.prune !== 'function') return;
    const runs = await listAll(RETAIN_STATUSES);
    const ttl = retainMs();
    for (const run of runs) {
      if (run.cleanup !== 'skipped') continue;
      const since = toMs(run.stoppedAt) ?? toMs(run.updatedAt) ?? toMs(run.createdAt);
      if (since === null || now - since < ttl) continue;
      try {
        await ctx.controller.prune(run._id);
        result.pruned.push(run._id);
        await systemAudit('prune', run._id, { reason: 'retain-expired', retainTtlMs: ttl });
      } catch (err) {
        warn({ runId: run._id, err: err?.message }, 'retained resource prune failed');
      }
    }
  }

  async function doTick(now) {
    const result = { stopped: [], warned: [], pruned: [] };
    if (!ctx.store?.runs || !ctx.controller) return result;
    try {
      await checkActive(now, result);
    } catch (err) {
      warn({ err: err?.message }, 'lifecycle active-run check failed');
    }
    try {
      await pruneRetained(now, result);
    } catch (err) {
      warn({ err: err?.message }, 'lifecycle retention check failed');
    }
    return result;
  }

  /** One lifecycle pass (overlapping calls wait for the running pass first). */
  function tick(now = Date.now()) {
    const t = toMs(now) ?? Date.now();
    const prev = running || Promise.resolve();
    const next = prev.catch(() => {}).then(() => doTick(t));
    const tracked = next.catch(() => {}).finally(() => {
      if (running === tracked) running = null;
    });
    running = tracked;
    return next;
  }

  function start() {
    if (timer) return;
    const ms = Math.max(1000, Number(cfg().lifecycleTickMs) || 30000);
    timer = setInterval(() => {
      tick().catch((err) => warn({ err: err?.message }, 'lifecycle tick failed'));
    }, ms);
    timer.unref?.();
  }

  async function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (running) await running.catch(() => {});
  }

  return { start, stop, touch, tick };
}
