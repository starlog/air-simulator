// Container log collector (collection container_logs, polled every 2 s) and query (M3 §S3).
import { HttpError } from '../errors.js';

/** Poll interval of the collector in ms. */
export const LOG_POLL_MS = 2000;

const COLLECTION = 'container_logs';
const MAX_TAIL = 5000;
const DEFAULT_TAIL = 200;
const DONE_STATUSES = new Set(['exited', 'removed', 'failed', 'stopped']);

/** Splits docker log output into non-empty-trailing lines. */
function splitLines(out) {
  if (out == null) return [];
  const text = Buffer.isBuffer(out) ? out.toString('utf8') : String(out);
  const lines = text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Creates the container logs service.
 * The docker adapter returns demuxed text without timestamps, so lines are stamped with the poll time and stream
 * 'stdout'. Re-reads with the same `since` second are de-duplicated by counting already stored lines.
 * @param {object} ctx Application context (db, store, docker, config.retentionDays, log).
 * @returns {{
 *   start: () => Promise<void>,
 *   stop: () => Promise<void>,
 *   pollOnce: () => Promise<void>,
 *   list: (runId: string, serviceId: string, opts?: { tail?: number, since?: string,
 *     container?: 'target'|'proxy' }) => Promise<{ items: Array<{ ts: string, stream: string, line: string,
 *     replica?: number }> }>
 * }}
 *   Services with replicas > 1 (`docker.targetIds`) collect every replica's Target; their rows (and items) carry
 *   `replica`. Replicas 1 rows look exactly as in M3.
 */
export function createLogs(ctx) {
  const col = () => ctx.db.collection(COLLECTION);
  /** containerId -> { sinceSec?: number, skip: number, done: boolean } */
  const state = new Map();
  let timer = null;
  let running = false;
  let polling = null;

  async function ensureIndexes() {
    const days = ctx.config?.retentionDays ?? 7;
    await col().createIndex({ runId: 1, serviceId: 1, ts: 1 });
    try {
      await col().createIndex({ ts: 1 }, { expireAfterSeconds: Math.max(1, Math.round(days * 86400)), name: 'ts_ttl' });
    } catch (err) {
      // Retention changed: recreate the TTL index with the new lifetime.
      if (err?.code === 85 || err?.code === 86) {
        await col().dropIndex('ts_ttl').catch(() => {});
        await col().createIndex({ ts: 1 }, { expireAfterSeconds: Math.max(1, Math.round(days * 86400)), name: 'ts_ttl' });
      } else throw err;
    }
  }

  async function readLines(id, st) {
    const opts = st.sinceSec != null ? { since: st.sinceSec } : {};
    return splitLines(await ctx.docker.logs(id, opts));
  }

  async function pollContainer(target) {
    const { id, runId, serviceId, container, exited, replica } = target;
    let st = state.get(id);
    if (!st) {
      st = { sinceSec: undefined, skip: 0, done: false };
      state.set(id, st);
    }
    if (st.done) return;
    const startSec = Math.floor(Date.now() / 1000);
    const lines = await readLines(id, st);
    const fresh = lines.slice(st.skip);
    if (fresh.length) {
      const ts = new Date();
      // Target replicas of a service with replicas > 1 carry their replica index (M4 §S5).
      const extra = replica !== undefined ? { replica } : {};
      await col().insertMany(fresh.map((line) => ({ runId, serviceId, container, ...extra, ts, stream: 'stdout', line })), { ordered: true });
      st.skip += fresh.length;
    } else if (!exited) {
      // Idle: move the window to the current second so later reads stay small. The baseline count is read
      // right away; a line written inside that tiny gap would be skipped.
      st.sinceSec = startSec;
      st.skip = splitLines(await ctx.docker.logs(id, { since: startSec })).length;
    }
    if (exited) st.done = true;
  }

  async function targets() {
    const docs = await ctx.db.collection('services').find({
      $or: [
        { 'docker.targetId': { $type: 'string' } },
        { 'docker.targetIds': { $type: 'string' } },
        { 'docker.proxyId': { $type: 'string' } },
      ],
    }).toArray();
    const out = [];
    for (const d of docs) {
      const exited = DONE_STATUSES.has(d.status);
      const ids = Array.isArray(d.docker?.targetIds) ? d.docker.targetIds : [];
      if (ids.length > 1) {
        // Replicas (M4 §S5): every replica's Target, rows tagged with the replica index.
        ids.forEach((id, replica) => {
          if (typeof id === 'string' && id) out.push({ id, runId: d.runId, serviceId: d.serviceId, container: 'target', replica, exited });
        });
      } else if (d.docker?.targetId) {
        out.push({ id: d.docker.targetId, runId: d.runId, serviceId: d.serviceId, container: 'target', exited });
      }
      if (d.docker?.proxyId) out.push({ id: d.docker.proxyId, runId: d.runId, serviceId: d.serviceId, container: 'proxy', exited });
    }
    return out;
  }

  async function pollOnce() {
    if (!ctx.db || typeof ctx.docker?.logs !== 'function') return;
    const list = await targets();
    const live = new Set(list.map((t) => t.id));
    for (const id of state.keys()) if (!live.has(id)) state.delete(id);
    for (const t of list) {
      try {
        await pollContainer(t);
      } catch (err) {
        // A removed (404) or dying (409) container has no more logs: stop polling it instead of warning every tick.
        // The docker adapter wraps engine errors as HttpError 502 with details.engineStatus.
        const engineStatus = err?.details?.engineStatus ?? err?.statusCode;
        if (engineStatus === 404 || engineStatus === 409) {
          const st = state.get(t.id);
          if (st) st.done = true;
          continue;
        }
        ctx.log?.warn?.({ err: err?.message, containerId: t.id }, 'container log poll failed');
      }
    }
  }

  function schedule() {
    if (!running) return;
    timer = setTimeout(() => {
      polling = pollOnce().catch((err) => ctx.log?.warn?.({ err: err?.message }, 'container log collector failed')).finally(() => {
        polling = null;
        schedule();
      });
    }, LOG_POLL_MS);
    timer.unref?.();
  }

  return {
    async start() {
      if (running || !ctx.db) return;
      running = true;
      try {
        await ensureIndexes();
      } catch (err) {
        ctx.log?.warn?.({ err: err?.message }, 'container_logs index setup failed');
      }
      schedule();
    },
    async stop() {
      running = false;
      if (timer) clearTimeout(timer);
      timer = null;
      if (polling) await polling;
    },
    pollOnce,
    async list(runId, serviceId, opts = {}) {
      let tail = DEFAULT_TAIL;
      if (opts.tail != null && opts.tail !== '') {
        tail = Number(opts.tail);
        if (!Number.isInteger(tail) || tail < 1 || tail > MAX_TAIL) {
          throw new HttpError(400, 'bad_request', `tail must be an integer between 1 and ${MAX_TAIL}`);
        }
      }
      const filter = { runId, serviceId };
      if (opts.container != null && opts.container !== '') {
        if (opts.container !== 'target' && opts.container !== 'proxy') {
          throw new HttpError(400, 'bad_request', 'container must be target or proxy');
        }
        filter.container = opts.container;
      }
      if (opts.since != null && opts.since !== '') {
        const d = new Date(opts.since);
        if (Number.isNaN(d.getTime())) throw new HttpError(400, 'bad_request', 'since must be an ISO timestamp');
        filter.ts = { $gt: d };
      }
      const rows = await col().find(filter).sort({ ts: -1, _id: -1 }).limit(tail).toArray();
      rows.reverse();
      return {
        items: rows.map((r) => ({
          ts: new Date(r.ts).toISOString(),
          stream: r.stream,
          line: r.line,
          ...(typeof r.replica === 'number' ? { replica: r.replica } : {}),
        })),
      };
    },
  };
}
