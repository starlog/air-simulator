// Plan client: fetches and refreshes the compiled plan from the Protocol Server.
import { ingestEndpoint } from './config.js';

/**
 * Plan client: fetches and refreshes the compiled plan from the Protocol Server.
 *
 * - get() / fetch(): GET {ingest}/ingest/v1/plans/:serviceId with the Bearer token and
 *   If-None-Match (ETag). 200 swaps the current plan and notifies listeners; 304 keeps it.
 *   Rejects with an error carrying `status` (e.g. 404 while no plan exists) or `code: 'unreachable'`.
 * - poll(intervalMs = 5000, { when }): refreshes periodically; ticks are skipped while when() is false
 *   (main passes "control channel is down"). Returns { stop }.
 * - onUpdate(cb) / onChange(cb): cb(plan, previous) for every new plan; returns an unsubscribe function.
 * - current(): the latest plan or null.
 * @param {object} cfg Proxy config ({ ingestUrl, token, serviceId }).
 * @param {object} [options] { fetch, timeoutMs = 10000 }
 * @returns {object} { get(), fetch(), poll(), stopPolling(), onUpdate(), onChange(), current(), etag(), close() }
 */
export function createPlanClient(cfg, options = {}) {
  const doFetch = options.fetch || globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 10000;
  const url = cfg.planUrl || ingestEndpoint(cfg, `/plans/${encodeURIComponent(cfg.serviceId)}`);
  const listeners = new Set();
  const pollers = new Set();
  let plan = null;
  let etag = null;
  let inflight = null;

  function notify(next, prev) {
    for (const cb of [...listeners]) {
      try {
        const r = cb(next, prev);
        if (r && typeof r.catch === 'function') r.catch(() => {});
      } catch {
        // Listener errors must not break the plan client.
      }
    }
  }

  async function fetchOnce() {
    const headers = { authorization: `Bearer ${cfg.token}`, accept: 'application/json' };
    if (etag && plan) headers['if-none-match'] = etag;
    let res;
    try {
      res = await doFetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    } catch (err) {
      const e = new Error(`plan fetch failed: ${err?.cause?.code || err?.cause?.message || err.message}`);
      e.code = 'unreachable';
      e.cause = err;
      throw e;
    }
    if (res.status === 304) {
      await res.body?.cancel?.().catch(() => {});
      return plan;
    }
    if (!res.ok) {
      let detail = '';
      try {
        detail = (await res.text()).slice(0, 300);
      } catch {
        // ignore
      }
      const e = new Error(`plan fetch failed: HTTP ${res.status}${detail ? ` ${detail}` : ''}`);
      e.status = res.status;
      throw e;
    }
    const next = await res.json();
    const prev = plan;
    plan = next;
    etag = res.headers.get('etag') || (next && next.revision !== undefined ? `"${next.revision}"` : null);
    // A 200 means the ETag changed (or none was sent): always hand the new plan to listeners.
    notify(next, prev);
    return next;
  }

  /** Fetches the plan; concurrent calls share one request. */
  function get() {
    if (!inflight) {
      inflight = fetchOnce().finally(() => {
        inflight = null;
      });
    }
    return inflight;
  }

  function poll(intervalMs = 5000, { when } = {}) {
    let running = false;
    const timer = setInterval(async () => {
      if (running) return;
      if (typeof when === 'function' && !when()) return;
      running = true;
      try {
        await get();
      } catch {
        // Keep polling; errors are visible through the next successful fetch or the caller's logs.
      } finally {
        running = false;
      }
    }, intervalMs);
    timer.unref?.();
    const handle = {
      stop() {
        clearInterval(timer);
        pollers.delete(handle);
      },
    };
    pollers.add(handle);
    return handle;
  }

  function stopPolling() {
    for (const p of [...pollers]) p.stop();
  }

  function onUpdate(cb) {
    listeners.add(cb);
    return () => listeners.delete(cb);
  }

  return {
    get,
    fetch: get,
    poll,
    stopPolling,
    onUpdate,
    onChange: onUpdate,
    current: () => plan,
    etag: () => etag,
    close() {
      stopPolling();
      listeners.clear();
    },
  };
}
