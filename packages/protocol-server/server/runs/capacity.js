// Host memory capacity check for runs (M3 §S9).
// reservation(run) = Σ target memoryReservation (default 256 MiB) × replicas (M4 §S5) + 128 MiB × proxies
// + 128 MiB driver;
// active runs are summed from their stored reservation (runs.reservationBytes);
// limit = docker.info().memTotal × config.memoryHeadroom (0.8).
import { HttpError } from '../errors.js';
import { replicaCountOf } from './topology.js';

const MiB = 1024 * 1024;
/** Default memory reservation of a Target without resources.memoryReservation. */
export const DEFAULT_TARGET_RESERVATION = 256 * MiB;
/** Reservation per proxy and for the driver. */
export const PROXY_RESERVATION = 128 * MiB;
export const DRIVER_RESERVATION = 128 * MiB;
/** Default SIM_MEMORY_HEADROOM. */
export const DEFAULT_MEMORY_HEADROOM = 0.8;
/** Run statuses that hold a reservation (the run's containers exist or are being created/removed). */
export const RESERVING_STATUSES = Object.freeze(['pending', 'preparing', 'starting', 'running', 'degraded', 'stopping']);

const MEMORY_UNITS = { '': 1, k: 1024, m: MiB, g: 1024 * MiB };

/** Parses bytes or "256m"/"2g" strings (normalized configs already hold bytes); null when invalid. */
function memoryBytes(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  if (typeof v !== 'string') return null;
  const m = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec(v.trim());
  return m ? Math.round(Number(m[1]) * MEMORY_UNITS[m[2].toLowerCase()]) : null;
}

/**
 * Computes the memory reservation of a run config in bytes (Target reservation × replicas).
 * @param {object} config Simulation config (normalized or raw).
 * @returns {number}
 */
export function reservationOfConfig(config) {
  const services = Array.isArray(config?.services) ? config.services.filter((s) => s && typeof s === 'object') : [];
  const fallback = memoryBytes(config?.defaults?.resources?.memoryReservation) ?? DEFAULT_TARGET_RESERVATION;
  let total = DRIVER_RESERVATION;
  for (const s of services) {
    total += PROXY_RESERVATION;
    if (s.virtual === true) continue;
    // One reservation per Target replica (one proxy fronts all of them).
    total += (memoryBytes(s.resources?.memoryReservation) ?? fallback) * replicaCountOf(s);
  }
  return total;
}

/**
 * Creates the capacity service. limit = docker.info().memTotal × config.memoryHeadroom.
 * @param {object} ctx Application context (store, docker, config.memoryHeadroom).
 * @returns {{
 *   check: (config: object, user?: object) => Promise<{ requested: number, reserved: number, limit: number }|null>,
 *   reservationOf: (config: object) => number,
 *   reserve: (runId: string, config: object) => Promise<number>,
 *   summary: () => Promise<{ memTotal: number, limit: number, reserved: number,
 *     runs: Array<{ runId: string, owner: object|null, reservationBytes: number, status: string }>,
 *     usage: { memBytes: number|null, cpuPercent: number|null } }>
 * }}
 *   check throws HttpError 429 'capacity-exceeded' { requested, reserved, limit } when the run does not fit; it
 *   returns null (no check) when the Docker host memory is unknown. reserve stores runs.reservationBytes.
 */
export function createCapacity(ctx) {
  const headroom = () => {
    const h = Number(ctx.config?.memoryHeadroom);
    return Number.isFinite(h) && h > 0 ? h : DEFAULT_MEMORY_HEADROOM;
  };

  /** Host memory (bytes) or null when Docker is unavailable. */
  async function memTotal() {
    if (typeof ctx.docker?.info !== 'function') return null;
    try {
      const info = await ctx.docker.info();
      const n = Number(info?.memTotal);
      return Number.isFinite(n) && n > 0 ? n : null;
    } catch (err) {
      ctx.log?.warn?.({ err: err?.message }, 'capacity: docker info failed');
      return null;
    }
  }

  const runReservation = (run) => {
    const n = Number(run?.reservationBytes);
    return Number.isFinite(n) && n >= 0 ? n : reservationOfConfig(run?.config);
  };

  /** Runs that currently hold a reservation. */
  async function reservingRuns() {
    const runs = ctx.store?.runs;
    if (typeof runs?.list !== 'function') return [];
    const out = [];
    let cursor;
    // Pages through every reserving run (normally a handful).
    for (let i = 0; i < 100; i += 1) {
      const { items, nextCursor } = await runs.list({ status: [...RESERVING_STATUSES], limit: 1000, ...(cursor ? { cursor } : {}) });
      out.push(...(items || []));
      if (!nextCursor || !(items || []).length) break;
      cursor = nextCursor;
    }
    return out;
  }

  async function reservedBytes() {
    const runs = await reservingRuns();
    return { runs, reserved: runs.reduce((sum, r) => sum + runReservation(r), 0) };
  }

  async function check(config, user) {
    const total = await memTotal();
    if (total === null) return null;
    const limit = Math.floor(total * headroom());
    const requested = reservationOfConfig(config);
    const { reserved } = await reservedBytes();
    if (reserved + requested > limit) {
      const mb = (n) => Math.round(n / MiB);
      throw new HttpError(
        429,
        'capacity-exceeded',
        `not enough host memory: run needs ${mb(requested)} MiB, ${mb(reserved)} MiB reserved of ${mb(limit)} MiB`,
        { requested, reserved, limit },
      );
    }
    return { requested, reserved, limit };
  }

  async function reserve(runId, config) {
    const bytes = reservationOfConfig(config);
    if (runId && typeof ctx.store?.runs?.update === 'function') {
      await ctx.store.runs.update(runId, { reservationBytes: bytes });
    }
    return bytes;
  }

  /** Container ids (targets, proxies, driver) of a run from its service documents. */
  async function containerIds(runId) {
    const list = ctx.store?.services?.listByRun;
    if (typeof list !== 'function') return [];
    const ids = [];
    for (const s of (await list(runId)) || []) {
      if (s?.docker?.targetId) ids.push(s.docker.targetId);
      // Replicas 1..n-1 (targetIds[0] is targetId).
      for (const id of Array.isArray(s?.docker?.targetIds) ? s.docker.targetIds : []) if (id) ids.push(id);
      if (s?.docker?.proxyId) ids.push(s.docker.proxyId);
    }
    return [...new Set(ids)];
  }

  /** Best-effort live usage of the run containers (docker.stats); nulls when nothing could be measured. */
  async function usageOf(runs) {
    if (typeof ctx.docker?.stats !== 'function') return { memBytes: null, cpuPercent: null };
    let memBytes = 0;
    let cpuPercent = 0;
    let measured = 0;
    for (const run of runs) {
      let ids = [];
      try {
        ids = await containerIds(run._id ?? run.runId);
      } catch {
        ids = [];
      }
      const stats = await Promise.all(ids.map((id) => Promise.resolve().then(() => ctx.docker.stats(id)).catch(() => null)));
      for (const s of stats) {
        if (!s) continue;
        measured += 1;
        memBytes += Number(s.memBytes) || 0;
        cpuPercent += Number(s.cpuPercent) || 0;
      }
    }
    return measured ? { memBytes, cpuPercent: Math.round(cpuPercent * 100) / 100 } : { memBytes: null, cpuPercent: null };
  }

  async function summary() {
    if (typeof ctx.docker?.info !== 'function') {
      throw new HttpError(501, 'not-implemented', 'capacity is not available (no docker)');
    }
    const total = await memTotal();
    const { runs, reserved } = await reservedBytes();
    return {
      memTotal: total,
      limit: total === null ? null : Math.floor(total * headroom()),
      reserved,
      runs: runs.map((r) => ({
        runId: r._id ?? r.runId,
        owner: r.owner ?? null,
        reservationBytes: runReservation(r),
        status: r.status,
      })),
      usage: await usageOf(runs.filter((r) => r.status !== 'pending')),
    };
  }

  return {
    check,
    reservationOf: reservationOfConfig,
    reserve,
    summary,
  };
}
