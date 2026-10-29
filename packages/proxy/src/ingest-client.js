// Ingest client: batches events and heartbeats to the Protocol Server.
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import { ingestEndpoint } from './config.js';

const gzip = promisify(gzipCb);

const DEFAULTS = Object.freeze({
  ringSize: 10000,
  flushIntervalMs: 1000,
  maxBatchEvents: 500,
  maxBatchBytes: 4 * 1024 * 1024,
  maxBufferBytes: 64 * 1024 * 1024,
  minBackoffMs: 500,
  maxBackoffMs: 30000,
  flushTimeoutMs: 10000,
  requestTimeoutMs: 15000,
});

// HTTP statuses after which a batch is discarded instead of retried (malformed / too large).
const PERMANENT = new Set([400, 413, 415, 422]);

function hasBody(event) {
  const req = event?.request;
  const res = event?.response;
  return (req && req.body !== undefined && req.body !== null) || (res && res.body !== undefined && res.body !== null);
}

/**
 * Ingest client: batches events and heartbeats to the Protocol Server.
 *
 * Events are queued in a ring buffer (default 10,000) and POSTed as gzip NDJSON to
 * /ingest/v1/events when 1 s has passed since the first queued event, 500 events are queued,
 * or the batch would exceed 4 MiB. When the buffer is full, bodies are dropped first
 * (request.body/response.body set undefined, bodyDropped true), then the oldest events
 * (counted in dropped()). Failures back off exponentially up to 30 s. Never throws to callers.
 * @param {object} cfg Proxy config ({ ingestUrl, token, ringSize? }).
 * @param {object} [options] Overrides: ringSize, flushIntervalMs, maxBatchEvents, maxBatchBytes,
 *   maxBufferBytes, minBackoffMs, maxBackoffMs, flushTimeoutMs, requestTimeoutMs, fetch.
 * @returns {object} { enqueue(event), emit(event), flush(), heartbeat(payload), post(path, body),
 *   queueLength(), dropped(), stats(), close() }
 */
export function createIngestClient(cfg, options = {}) {
  const o = { ...DEFAULTS, ...(cfg?.ringSize ? { ringSize: cfg.ringSize } : {}), ...options };
  const doFetch = o.fetch || globalThis.fetch;
  const eventsUrl = ingestEndpoint(cfg, '/events');

  /** @type {Array<{ event: object, line: string, bytes: number, body: boolean }>} */
  let queue = [];
  let queuedBytes = 0;
  let withBodies = 0;
  let inflight = 0;
  let sending = false;
  let timer = null;
  let backoffMs = 0;
  let backoffUntil = 0;
  let closed = false;
  const counters = { dropped: 0, bodiesDropped: 0, sent: 0, batches: 0, failures: 0, lastError: null };
  const waiters = new Set();

  function makeEntry(event) {
    const line = JSON.stringify(event);
    return { event, line, bytes: Buffer.byteLength(line) + 1, body: hasBody(event) };
  }

  function stripEntry(entry, inQueue) {
    if (!entry.body) return;
    const e = entry.event;
    if (e.request && typeof e.request === 'object') e.request.body = undefined;
    if (e.response && typeof e.response === 'object') e.response.body = undefined;
    e.bodyDropped = true;
    const line = JSON.stringify(e);
    const bytes = Buffer.byteLength(line) + 1;
    if (inQueue) {
      queuedBytes += bytes - entry.bytes;
      withBodies -= 1;
    }
    entry.line = line;
    entry.bytes = bytes;
    entry.body = false;
    counters.bodiesDropped += 1;
  }

  function stripAllQueued() {
    if (withBodies <= 0) return;
    for (const entry of queue) {
      if (entry.body) stripEntry(entry, true);
      if (withBodies <= 0) break;
    }
  }

  function evictOldest() {
    const entry = queue.shift();
    if (!entry) return;
    queuedBytes -= entry.bytes;
    if (entry.body) withBodies -= 1;
    counters.dropped += 1;
  }

  /** Makes room for `incoming` new entries: bodies first, then the oldest events. */
  function makeRoom(incoming) {
    if (queue.length + incoming <= o.ringSize) return;
    stripAllQueued();
    while (queue.length && queue.length + incoming > o.ringSize) evictOldest();
  }

  /** Keeps buffered bytes under maxBufferBytes by dropping the oldest bodies. */
  function enforceByteBudget() {
    if (queuedBytes <= o.maxBufferBytes || withBodies <= 0) return;
    for (const entry of queue) {
      if (queuedBytes <= o.maxBufferBytes || withBodies <= 0) break;
      if (entry.body) stripEntry(entry, true);
    }
  }

  function pushEntry(entry) {
    queue.push(entry);
    queuedBytes += entry.bytes;
    if (entry.body) withBodies += 1;
  }

  function urgent() {
    return queue.length >= o.maxBatchEvents || queuedBytes >= o.maxBatchBytes;
  }

  function notifyWaiters() {
    for (const w of [...waiters]) w();
  }

  function schedule() {
    if (sending || timer || !queue.length) return;
    const now = Date.now();
    let delay;
    if (now < backoffUntil) delay = backoffUntil - now;
    else delay = urgent() ? 0 : o.flushIntervalMs;
    timer = setTimeout(() => {
      timer = null;
      pump();
    }, delay);
    timer.unref?.();
  }

  function kickNow() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (!sending) setImmediate(pump);
  }

  function enqueue(event) {
    try {
      if (!event || typeof event !== 'object') return false;
      const entry = makeEntry(event);
      if (entry.bytes > o.maxBatchBytes) {
        stripEntry(entry, false);
        if (entry.bytes > o.maxBatchBytes) {
          counters.dropped += 1;
          return false;
        }
      }
      if (queue.length + 1 > o.ringSize) {
        // Buffer full: the incoming event loses its body too.
        stripEntry(entry, false);
        makeRoom(1);
      }
      pushEntry(entry);
      enforceByteBudget();
      if (urgent() && Date.now() >= backoffUntil) kickNow();
      else schedule();
      return true;
    } catch {
      return false;
    }
  }

  /** Takes the next batch from the queue front within the event and byte limits. */
  function takeBatch() {
    let n = 0;
    let bytes = 0;
    while (n < queue.length && n < o.maxBatchEvents) {
      const b = queue[n].bytes;
      if (n > 0 && bytes + b > o.maxBatchBytes) break;
      bytes += b;
      n += 1;
    }
    const batch = queue.splice(0, n);
    for (const entry of batch) {
      queuedBytes -= entry.bytes;
      if (entry.body) withBodies -= 1;
    }
    return batch;
  }

  function requeue(batch) {
    // Put a failed batch back at the front, keeping the ring capacity.
    queue = batch.concat(queue);
    for (const entry of batch) {
      queuedBytes += entry.bytes;
      if (entry.body) withBodies += 1;
    }
    if (queue.length > o.ringSize) {
      stripAllQueued();
      while (queue.length > o.ringSize) evictOldest();
    }
  }

  async function compress(batch) {
    // gzip of NDJSON is normally far below the raw size; split if it still exceeds the limit.
    let gz = await gzip(Buffer.from(batch.map((e) => e.line).join('\n') + '\n'));
    while (gz.length > o.maxBatchBytes && batch.length > 1) {
      const rest = batch.splice(Math.ceil(batch.length / 2));
      requeue(rest);
      gz = await gzip(Buffer.from(batch.map((e) => e.line).join('\n') + '\n'));
    }
    return gz;
  }

  /** @returns {Promise<'ok'|'drop'|'retry'>} */
  async function send(body) {
    try {
      const res = await doFetch(eventsUrl, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${cfg.token}`,
          'content-type': 'application/x-ndjson',
          'content-encoding': 'gzip',
        },
        body,
        signal: AbortSignal.timeout(o.requestTimeoutMs),
      });
      await res.arrayBuffer().catch(() => {});
      if (res.ok) return 'ok';
      counters.lastError = `HTTP ${res.status}`;
      return PERMANENT.has(res.status) ? 'drop' : 'retry';
    } catch (err) {
      counters.lastError = err?.cause?.code || err?.message || String(err);
      return 'retry';
    }
  }

  async function pump() {
    if (sending) return;
    sending = true;
    try {
      while (queue.length) {
        const batch = takeBatch();
        inflight = batch.length;
        let outcome;
        try {
          const body = await compress(batch);
          inflight = batch.length;
          outcome = await send(body);
        } catch (err) {
          counters.lastError = err?.message || String(err);
          outcome = 'retry';
        }
        inflight = 0;
        if (outcome === 'ok') {
          counters.sent += batch.length;
          counters.batches += 1;
          backoffMs = 0;
          backoffUntil = 0;
        } else if (outcome === 'drop') {
          counters.dropped += batch.length;
        } else {
          counters.failures += 1;
          requeue(batch);
          backoffMs = backoffMs ? Math.min(backoffMs * 2, o.maxBackoffMs) : o.minBackoffMs;
          backoffUntil = Date.now() + backoffMs;
          break;
        }
        notifyWaiters();
      }
    } catch {
      // Never let a logging failure escape.
    } finally {
      inflight = 0;
      sending = false;
      notifyWaiters();
      schedule();
    }
  }

  function waitChange(ms) {
    return new Promise((resolve) => {
      let t = null;
      const done = () => {
        waiters.delete(done);
        if (t) clearTimeout(t);
        resolve();
      };
      t = setTimeout(done, Math.max(0, ms));
      waiters.add(done);
    });
  }

  /** Sends everything queued; resolves when the queue is empty or flushTimeoutMs passed. */
  async function flush(timeoutMs = o.flushTimeoutMs) {
    try {
      const deadline = Date.now() + timeoutMs;
      if (!queue.length && !sending) return;
      backoffUntil = 0; // an explicit flush retries right away once
      kickNow();
      while ((queue.length || sending) && Date.now() < deadline) {
        await waitChange(deadline - Date.now());
      }
    } catch {
      // never throws
    }
  }

  /** POSTs a JSON body to /ingest/v1<path>; resolves with the parsed response, rejects on failure. */
  async function post(path, body, { timeoutMs = o.requestTimeoutMs } = {}) {
    const res = await doFetch(ingestEndpoint(cfg, path), {
      method: 'POST',
      headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) {
      const e = new Error(`POST ${path} failed: HTTP ${res.status}${text ? ` ${text.slice(0, 300)}` : ''}`);
      e.status = res.status;
      throw e;
    }
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      return {};
    }
  }

  /** Sends a heartbeat; resolves true on success and false on failure (never throws). */
  async function heartbeat(payload) {
    try {
      await post('/heartbeat', payload);
      return true;
    } catch (err) {
      counters.lastError = err?.message || String(err);
      return false;
    }
  }

  return {
    enqueue,
    emit: enqueue,
    flush,
    post,
    heartbeat,
    queueLength: () => queue.length + inflight,
    dropped: () => counters.dropped,
    stats: () => ({
      queue: queue.length + inflight,
      queuedBytes,
      dropped: counters.dropped,
      bodiesDropped: counters.bodiesDropped,
      sent: counters.sent,
      batches: counters.batches,
      failures: counters.failures,
      backoffMs,
      lastError: counters.lastError,
    }),
    async close() {
      if (closed) return;
      closed = true;
      await flush();
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}
