// Target replica pool (M4 §X5): round-robin over healthy Target replicas with connect-error failover.

/** How long a replica that refused a connection is skipped (ms). */
export const DEFAULT_DOWN_MS = 5000;

/** Error codes of a failed connect: nothing was sent to the replica, so the request can go to another one. */
export const CONNECT_ERROR_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);

/**
 * Whether `err` is a connect error (the upstream connection was never established).
 * @param {Error & { code?: string }} err
 * @returns {boolean}
 */
export function isConnectError(err) {
  return !!err && CONNECT_ERROR_CODES.has(err.code);
}

/**
 * Parses one pool entry: an IP / host name, optionally with a port (`host:port`, `[v6]:port`; tests use ports).
 * @param {string} entry
 * @returns {{ host: string, port?: number }}
 */
export function parseTargetEntry(entry) {
  const s = String(entry).trim();
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (v6) return v6[2] ? { host: v6[1], port: Number(v6[2]) } : { host: v6[1] };
  const m = /^([^:]+):(\d+)$/.exec(s);
  if (m) return { host: m[1], port: Number(m[2]) };
  return { host: s };
}

/**
 * Creates a Target pool.
 * `pick()` returns the next healthy replica in round-robin order (all replicas down: plain round-robin over all);
 * `markDown(replica, ms)` skips a replica for `ms` (default 5 s).
 * @param {string[]} hosts Target IPs (or `host:port` entries) in replica order; empty → `['target']`.
 * @param {{ now?: () => number }} [opts] Clock (tests).
 * @returns {{ pick: () => { host: string, port?: number, replica: number }, markDown: (replica: number, ms?: number) => void,
 *   isDown: (replica: number) => boolean, first: () => { host: string, port?: number, replica: number },
 *   size: number, entries: object[] }}
 */
export function createTargetPool(hosts, opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const list = (Array.isArray(hosts) ? hosts : [hosts]).filter((h) => typeof h === 'string' && h.trim());
  const entries = (list.length ? list : ['target']).map((h, replica) => ({ ...parseTargetEntry(h), replica }));
  const downUntil = new Array(entries.length).fill(0);
  let cursor = 0;

  const isDown = (replica) => downUntil[replica] > now();
  const out = (e) => (e.port === undefined ? { host: e.host, replica: e.replica } : { host: e.host, port: e.port, replica: e.replica });

  return {
    size: entries.length,
    entries,
    pick() {
      const n = entries.length;
      if (n === 1) return out(entries[0]);
      for (let i = 0; i < n; i += 1) {
        const idx = (cursor + i) % n;
        if (!isDown(idx)) {
          cursor = (idx + 1) % n;
          return out(entries[idx]);
        }
      }
      const idx = cursor;
      cursor = (cursor + 1) % n;
      return out(entries[idx]);
    },
    markDown(replica, ms = DEFAULT_DOWN_MS) {
      if (!Number.isInteger(replica) || replica < 0 || replica >= entries.length) return;
      downUntil[replica] = now() + (Number.isFinite(ms) && ms > 0 ? ms : DEFAULT_DOWN_MS);
    },
    isDown,
    /** First healthy replica (health probes), replica 0 when all are down. */
    first() {
      const e = entries.find((x) => !isDown(x.replica)) || entries[0];
      return out(e);
    },
  };
}

const pools = new WeakMap();

/**
 * The pool of a proxy: `deps.targets` when given (a createTargetPool() pool), otherwise one pool per `cfg` object
 * built from `cfg.targetHosts` (AIRSIM_TARGET_HOSTS) or `[targetHost]` — shared by the ingress and the tcp relay.
 * @param {object} deps { targets?, cfg? }
 * @param {string} targetHost Fallback host.
 */
export function targetPoolOf(deps, targetHost) {
  if (deps?.targets && typeof deps.targets.pick === 'function') return deps.targets;
  const cfg = deps?.cfg;
  const hosts = Array.isArray(cfg?.targetHosts) && cfg.targetHosts.length ? cfg.targetHosts : [targetHost];
  if (cfg && typeof cfg === 'object') {
    const key = JSON.stringify(hosts);
    const cached = pools.get(cfg);
    if (cached && cached.key === key) return cached.pool;
    const pool = createTargetPool(hosts);
    pools.set(cfg, { key, pool });
    return pool;
  }
  return createTargetPool(hosts);
}

/**
 * Runs `attempt({ host, port, replica })` against the pool: when the pool has replicas and the attempt reports a
 * connect error (`result.connectError` true, nothing sent), the replica is marked down and the attempt is retried
 * once on the next replica. A pool of one host is not used: the attempt runs once on `fallback` (the proxy's
 * targetHost, M3 behaviour; the controller only sets AIRSIM_TARGET_HOSTS for replicas > 1).
 * `onPick(target)` is called before every attempt (records the event `target` when size > 1).
 * @param {object|null} pool
 * @param {{ host: string, port?: number }} fallback Host / port when there is no pool (or the entry has no port).
 * @param {(t: { host: string, port: number, replica: number }) => Promise<object>} attempt
 * @param {(t: { host: string, port: number, replica: number }) => void} [onPick]
 * @returns {Promise<object>} The result of the last attempt.
 */
export async function withTargetFailover(pool, fallback, attempt, onPick) {
  if (!pool || pool.size <= 1) return attempt({ host: fallback.host, port: fallback.port, replica: 0 });
  let result;
  for (let i = 0; i < 2; i += 1) {
    const p = pool.pick();
    const t = { host: p.host, port: p.port ?? fallback.port, replica: p.replica };
    onPick?.(t);
    result = await attempt(t);
    if (!result || !result.connectError) return result;
    pool.markDown(t.replica);
  }
  return result;
}
