// Ingest client: batches events and heartbeats to the Protocol Server.
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import { ingestEndpoint, DEFAULT_SPOOL_MAX_BYTES } from './config.js';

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
  spoolDir: null,
  spoolMaxBytes: DEFAULT_SPOOL_MAX_BYTES,
  spoolSegmentBytes: 4 * 1024 * 1024,
  spoolAfterMs: 5000,
  spoolRetryMs: 5000,
  bodyConcurrency: 2,
  bodyMaxAttempts: 8,
  bodyTimeoutMs: 120000,
});

/** Full-body upload descriptors attached to an event by capture.js (non-enumerable, §X10). */
const FULL_BODIES = Symbol.for('airsim.fullBodies');
/** Body parts accepted by PUT /ingest/v1/bodies/:eventId/:part. */
export const BODY_PARTS = Object.freeze(['request', 'response', 'tcp-in', 'tcp-out']);
// Body upload statuses that are not retried.
const BODY_PERMANENT = new Set([400, 403, 404, 409, 413, 415, 422]);

const SEGMENT_RE = /^spool-(\d+)\.ndjson$/;

/**
 * Disk spool (§X9): append-only NDJSON segment files `<dir>/spool-<seq>.ndjson` (each at most
 * `segmentBytes`, unless a single line is larger), replayed oldest first. The total size is capped at
 * `maxBytes`: past the cap the oldest segment is deleted and its unsent events are reported through
 * `onDropped(n)`. Segments left over by a previous process in the same directory are adopted.
 * All file operations are synchronous so the event order never depends on I/O timing.
 * @param {object} opts { dir, maxBytes, segmentBytes, onDropped(n) }
 */
export function createSpool({ dir, maxBytes, segmentBytes, onDropped = () => {} }) {
  /** @type {Array<{ seq: number, file: string, bytes: number, events: number, cursor: number,
   *   lines: string[]|null, inflight: number, sealed: boolean, evicted: boolean }>} */
  const segments = [];
  let totalBytes = 0;
  let nextSeq = 1;

  fs.mkdirSync(dir, { recursive: true });
  const found = [];
  for (const name of fs.readdirSync(dir)) {
    const m = SEGMENT_RE.exec(name);
    if (m) found.push({ seq: Number(m[1]), name });
  }
  found.sort((a, b) => a.seq - b.seq);
  for (const { seq, name } of found) {
    const file = path.join(dir, name);
    try {
      const buf = fs.readFileSync(file);
      let events = 0;
      for (const b of buf) if (b === 10) events += 1;
      if (buf.length && buf[buf.length - 1] !== 10) events += 1;
      if (!events) {
        fs.rmSync(file, { force: true });
        continue;
      }
      segments.push({ seq, file, bytes: buf.length, events, cursor: 0, lines: null, inflight: 0, sealed: true, evicted: false });
      totalBytes += buf.length;
    } catch {
      // unreadable leftovers are ignored
    }
    nextSeq = Math.max(nextSeq, seq + 1);
  }

  function newSegment() {
    const seq = nextSeq++;
    const seg = {
      seq,
      file: path.join(dir, `spool-${seq}.ndjson`),
      bytes: 0,
      events: 0,
      cursor: 0,
      lines: null,
      inflight: 0,
      sealed: false,
      evicted: false,
    };
    segments.push(seg);
    return seg;
  }

  function remove(seg) {
    const i = segments.indexOf(seg);
    if (i >= 0) segments.splice(i, 1);
    totalBytes -= seg.bytes;
    seg.lines = null;
    try {
      fs.rmSync(seg.file, { force: true });
    } catch {
      // best effort
    }
  }

  /** Deletes a segment before it was fully sent; in-flight events are settled by commit(). */
  function evict(seg) {
    seg.evicted = true;
    const lost = Math.max(0, seg.events - seg.cursor - seg.inflight);
    remove(seg);
    if (lost) onDropped(lost);
  }

  function enforceCap() {
    while (totalBytes > maxBytes && segments.length) evict(segments[0]);
  }

  /**
   * Appends entries ({ line, bytes }) in order.
   * @returns {number} How many entries were written (the rest failed and stay with the caller).
   */
  function append(entries) {
    let written = 0;
    try {
      let seg = segments.length && !segments[segments.length - 1].sealed ? segments[segments.length - 1] : null;
      let chunk = [];
      let chunkBytes = 0;
      const write = () => {
        if (!chunk.length) return;
        fs.appendFileSync(seg.file, chunk.join('\n') + '\n');
        seg.bytes += chunkBytes;
        seg.events += chunk.length;
        totalBytes += chunkBytes;
        written += chunk.length;
        chunk = [];
        chunkBytes = 0;
      };
      for (const entry of entries) {
        if (seg && seg.bytes + chunkBytes > 0 && seg.bytes + chunkBytes + entry.bytes > segmentBytes) {
          write();
          seg.sealed = true;
          seg = null;
        }
        if (!seg) seg = newSegment();
        chunk.push(entry.line);
        chunkBytes += entry.bytes;
      }
      if (seg) write();
    } catch (err) {
      // Drop a segment that was created but never written.
      const last = segments[segments.length - 1];
      if (last && last.events === 0) remove(last);
      enforceCap();
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), { written });
    }
    enforceCap();
    return written;
  }

  function hasData() {
    return segments.length > 0;
  }

  /**
   * Returns the next batch of the oldest segment without consuming it:
   * { seg, count, entries: [{ line, bytes }] } or null when the spool is empty.
   */
  function peek(maxEvents, maxBatchBytes) {
    while (segments.length) {
      const seg = segments[0];
      seg.sealed = true; // the segment being replayed gets no more appends
      if (!seg.lines) {
        try {
          seg.lines = fs.readFileSync(seg.file, 'utf8').split('\n').filter((l) => l.length > 0);
        } catch {
          seg.lines = null;
          evict(seg);
          continue;
        }
        seg.events = seg.lines.length;
      }
      if (seg.cursor >= seg.lines.length) {
        remove(seg);
        continue;
      }
      const entries = [];
      let bytes = 0;
      for (let i = seg.cursor; i < seg.lines.length && entries.length < maxEvents; i += 1) {
        const line = seg.lines[i];
        const b = Buffer.byteLength(line) + 1;
        if (entries.length && bytes + b > maxBatchBytes) break;
        entries.push({ line, bytes: b, body: false });
        bytes += b;
      }
      seg.inflight = entries.length;
      return { seg, count: entries.length, entries };
    }
    return null;
  }

  /**
   * Settles a peeked batch: `n` leading entries were delivered (or permanently rejected) when `advance`,
   * otherwise nothing was consumed. Events of an evicted segment that are not delivered count as dropped.
   */
  function commit(token, n, advance) {
    const { seg } = token;
    seg.inflight = 0;
    if (seg.evicted) {
      const lost = advance ? token.count - n : token.count;
      if (lost > 0) onDropped(lost);
      return;
    }
    if (!advance) return;
    seg.cursor += n;
    if (seg.lines && seg.cursor >= seg.lines.length) remove(seg);
  }

  function pending() {
    let n = 0;
    for (const seg of segments) n += Math.max(0, seg.events - seg.cursor);
    return n;
  }

  return {
    append,
    peek,
    commit,
    hasData,
    pending,
    stats: () => ({ bytes: totalBytes, segments: segments.length }),
    dir,
  };
}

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
 *
 * Disk spool (§X9, `spoolDir` set): when the ring buffer is full, or the ingest has been unreachable for
 * more than `spoolAfterMs` (5 s), the oldest queued events are appended to segment files instead of being
 * dropped; segments are replayed oldest first before newer events, and the spool size is capped at
 * `spoolMaxBytes` (oldest segment deleted, its events counted in dropped()). Heartbeats carry
 * `spool: { bytes, segments }`.
 * @param {object} cfg Proxy config ({ ingestUrl, token, ringSize?, spoolDir?, spoolMaxBytes? }).
 * @param {object} [options] Overrides: ringSize, flushIntervalMs, maxBatchEvents, maxBatchBytes,
 *   maxBufferBytes, minBackoffMs, maxBackoffMs, flushTimeoutMs, requestTimeoutMs, spoolDir, spoolMaxBytes,
 *   spoolSegmentBytes, spoolAfterMs, spoolRetryMs, bodyConcurrency (2), bodyMaxAttempts (8),
 *   bodyTimeoutMs (120000), fetch.
 *
 * Full bodies (§X10): an enqueued event carrying capture's full-body descriptors (non-enumerable
 * `Symbol.for('airsim.fullBodies')`) has each spill file uploaded with uploadBody() right after it is queued.
 * @returns {object} { enqueue(event), emit(event), flush(), heartbeat(payload), post(path, body),
 *   uploadBody(eventId, part, filePath, { sha256, size, chunks? }), queueLength(), dropped(), stats(),
 *   spoolStats(), close() }
 */
export function createIngestClient(cfg, options = {}) {
  const fromCfg = {};
  if (cfg?.ringSize) fromCfg.ringSize = cfg.ringSize;
  if (cfg?.spoolDir) fromCfg.spoolDir = cfg.spoolDir;
  if (cfg?.spoolMaxBytes) fromCfg.spoolMaxBytes = cfg.spoolMaxBytes;
  const o = { ...DEFAULTS, ...fromCfg, ...options };
  const doFetch = o.fetch || globalThis.fetch;
  const eventsUrl = ingestEndpoint(cfg, '/events');

  /** @type {Array<{ event?: object, line: string, bytes: number, body: boolean }>} */
  let queue = [];
  let queuedBytes = 0;
  let withBodies = 0;
  // A failed batch taken from the ring while the spool already held newer events: it is resent
  // before the spool so the order is kept (at most about one batch).
  let retry = [];
  let inflight = 0;
  let sending = false;
  let timer = null;
  let backoffMs = 0;
  let backoffUntil = 0;
  let failingSince = 0;
  let spoolPausedUntil = 0;
  let closed = false;
  let stopped = false; // set by close(): no more sends, so a later process can own the spool
  const counters = {
    dropped: 0,
    bodiesDropped: 0,
    sent: 0,
    batches: 0,
    failures: 0,
    spooled: 0,
    spoolDropped: 0,
    lastError: null,
  };
  const waiters = new Set();

  let spool = null;
  if (o.spoolDir) {
    try {
      spool = createSpool({
        dir: o.spoolDir,
        maxBytes: o.spoolMaxBytes,
        segmentBytes: o.spoolSegmentBytes,
        onDropped(n) {
          counters.dropped += n;
          counters.spoolDropped += n;
        },
      });
    } catch (err) {
      spool = null;
      counters.lastError = `spool disabled: ${err?.message || err}`;
    }
  }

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

  /** True when the spool can take events right now. */
  function spoolWritable() {
    return !!spool && Date.now() >= spoolPausedUntil;
  }

  /**
   * Moves the `n` oldest ring entries to the spool tail. Only valid when nothing older than the ring
   * front is waiting outside the spool (always true: the retry slot is sent before the spool).
   * @returns {number} Entries moved.
   */
  function spill(n) {
    if (!spoolWritable() || n <= 0 || !queue.length) return 0;
    const batch = queue.splice(0, Math.min(n, queue.length));
    for (const entry of batch) {
      queuedBytes -= entry.bytes;
      if (entry.body) withBodies -= 1;
    }
    let written = 0;
    try {
      written = spool.append(batch);
    } catch (err) {
      written = err?.written || 0;
      counters.lastError = `spool write failed: ${err?.message || err}`;
      spoolPausedUntil = Date.now() + o.spoolRetryMs;
    }
    if (written < batch.length) {
      const rest = batch.slice(written);
      queue = rest.concat(queue);
      for (const entry of rest) {
        queuedBytes += entry.bytes;
        if (entry.body) withBodies += 1;
      }
    }
    counters.spooled += written;
    return written;
  }

  function spillAll() {
    while (queue.length && spill(Math.max(1, o.maxBatchEvents)) > 0) {
      // keep going in batch-sized chunks
    }
  }

  /** True when the ingest has been failing for longer than spoolAfterMs. */
  function outage() {
    return !!spool && failingSince > 0 && Date.now() - failingSince > o.spoolAfterMs;
  }

  /** Keeps buffered bytes under maxBufferBytes: spill to disk first, then drop the oldest bodies. */
  function enforceByteBudget() {
    if (queuedBytes <= o.maxBufferBytes) return;
    while (queuedBytes > o.maxBufferBytes && queue.length && spill(Math.max(1, o.maxBatchEvents)) > 0) {
      // spilled a chunk
    }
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

  function spoolHasData() {
    return !!spool && spool.hasData();
  }

  function hasPending() {
    return queue.length > 0 || retry.length > 0 || spoolHasData();
  }

  function urgent() {
    return (
      retry.length > 0 || spoolHasData() || queue.length >= o.maxBatchEvents || queuedBytes >= o.maxBatchBytes
    );
  }

  function notifyWaiters() {
    for (const w of [...waiters]) w();
  }

  function schedule() {
    if (stopped || sending || timer || !hasPending()) return;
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
    if (!sending && !stopped) setImmediate(pump);
  }

  function enqueue(event) {
    const bodies = event && typeof event === 'object' && Array.isArray(event[FULL_BODIES]) ? event[FULL_BODIES] : null;
    let queued = false;
    try {
      queued = enqueueEvent(event);
      return queued;
    } finally {
      if (bodies) {
        try {
          delete event[FULL_BODIES];
        } catch {
          // frozen event: harmless, the descriptors are consumed below
        }
        for (const d of bodies) {
          if (!d || !d.file) continue;
          if (queued) uploadBody(event._id, d.part, d.file, { sha256: d.sha256, size: d.size, chunks: d.chunks });
          else discardFile(d.file);
        }
      }
    }
  }

  function enqueueEvent(event) {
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
        // Buffer full: move the oldest events to the spool; without one (or when it fails) the
        // incoming event loses its body and the oldest events are dropped.
        spill(Math.max(1, Math.min(queue.length, o.maxBatchEvents)));
        if (queue.length + 1 > o.ringSize) {
          stripEntry(entry, false);
          makeRoom(1);
        }
      }
      pushEntry(entry);
      enforceByteBudget();
      if (outage() && (queue.length >= o.maxBatchEvents || queuedBytes >= o.maxBatchBytes)) spillAll();
      if (urgent() && Date.now() >= backoffUntil) kickNow();
      else schedule();
      return true;
    } catch {
      return false;
    }
  }

  /** Takes the next batch from the front of `list` within the event and byte limits. */
  function takeFront(list) {
    let n = 0;
    let bytes = 0;
    while (n < list.length && n < o.maxBatchEvents) {
      const b = list[n].bytes;
      if (n > 0 && bytes + b > o.maxBatchBytes) break;
      bytes += b;
      n += 1;
    }
    return list.splice(0, n);
  }

  /** Takes the next batch from the ring queue front. */
  function takeBatch() {
    const batch = takeFront(queue);
    for (const entry of batch) {
      queuedBytes -= entry.bytes;
      if (entry.body) withBodies -= 1;
    }
    return batch;
  }

  function requeue(batch) {
    // Put a failed batch back at the front, keeping the ring capacity (overflow goes to the spool).
    queue = batch.concat(queue);
    for (const entry of batch) {
      queuedBytes += entry.bytes;
      if (entry.body) withBodies += 1;
    }
    if (queue.length > o.ringSize) {
      spill(queue.length - o.ringSize);
      if (queue.length > o.ringSize) {
        stripAllQueued();
        while (queue.length > o.ringSize) evictOldest();
      }
    }
  }

  /** Returns entries of a ring batch that were not sent, keeping them ahead of everything newer. */
  function giveBackRing(entries) {
    if (spoolHasData() || retry.length) retry = entries.concat(retry);
    else requeue(entries);
  }

  async function compress(batch, giveBack) {
    // gzip of NDJSON is normally far below the raw size; split if it still exceeds the limit.
    let gz = await gzip(Buffer.from(batch.map((e) => e.line).join('\n') + '\n'));
    while (gz.length > o.maxBatchBytes && batch.length > 1) {
      const rest = batch.splice(Math.ceil(batch.length / 2));
      giveBack(rest);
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
    if (sending || stopped) return;
    sending = true;
    try {
      // Delivery order: retry slot, then spool segments (oldest first), then the ring buffer.
      while (!stopped && hasPending()) {
        let source;
        let batch;
        let token = null;
        let giveBack;
        if (retry.length) {
          source = 'retry';
          batch = takeFront(retry);
          giveBack = (rest) => {
            retry = rest.concat(retry);
          };
        } else if (spoolHasData()) {
          token = spool.peek(o.maxBatchEvents, o.maxBatchBytes);
          if (!token) continue;
          source = 'spool';
          batch = token.entries;
          giveBack = () => {}; // not consumed until commit
        } else {
          source = 'ring';
          batch = takeBatch();
          giveBack = giveBackRing;
        }
        inflight = source === 'spool' ? 0 : batch.length;
        let outcome;
        try {
          const body = await compress(batch, giveBack);
          inflight = source === 'spool' ? 0 : batch.length;
          outcome = await send(body);
        } catch (err) {
          counters.lastError = err?.message || String(err);
          outcome = 'retry';
        }
        inflight = 0;
        if (outcome === 'ok' || outcome === 'drop') {
          if (token) spool.commit(token, batch.length, true);
          if (outcome === 'ok') {
            counters.sent += batch.length;
            counters.batches += 1;
            backoffMs = 0;
            backoffUntil = 0;
            failingSince = 0;
          } else {
            counters.dropped += batch.length;
          }
        } else {
          counters.failures += 1;
          if (!failingSince) failingSince = Date.now();
          if (source === 'spool') spool.commit(token, batch.length, false);
          else if (source === 'retry') retry = batch.concat(retry);
          else giveBackRing(batch);
          backoffMs = backoffMs ? Math.min(backoffMs * 2, o.maxBackoffMs) : o.minBackoffMs;
          backoffUntil = Date.now() + backoffMs;
          if (outage()) spillAll();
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

  /** Sends everything queued (spool included); resolves when it is empty or flushTimeoutMs passed. */
  async function flush(timeoutMs = o.flushTimeoutMs) {
    try {
      const deadline = Date.now() + timeoutMs;
      if (!hasPending() && !sending && !uploadsPending.size) return;
      if (hasPending() || sending) {
        backoffUntil = 0; // an explicit flush retries right away once
        kickNow();
      }
      while ((hasPending() || sending || uploadsPending.size) && Date.now() < deadline) {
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

  // ---- Full-body uploads (§X10) ----
  const bodyCounters = { uploaded: 0, failed: 0 };
  let uploadsActive = 0;
  /** @type {Array<() => void>} */
  const uploadSlots = [];
  const uploadsPending = new Set();

  function discardFile(file) {
    fs.promises.rm(file, { force: true }).catch(() => {});
  }

  async function acquireUploadSlot() {
    if (uploadsActive < Math.max(1, o.bodyConcurrency)) {
      uploadsActive += 1;
      return;
    }
    await new Promise((resolve) => uploadSlots.push(resolve));
    uploadsActive += 1;
  }

  function releaseUploadSlot() {
    uploadsActive -= 1;
    const next = uploadSlots.shift();
    if (next) next();
  }

  /** @returns {Promise<'ok'|'drop'|'retry'>} */
  async function putBody(url, filePath, { sha256, size, chunks }) {
    let stat;
    try {
      stat = await fs.promises.stat(filePath);
    } catch (err) {
      counters.lastError = `body file missing: ${err?.code || err?.message || err}`;
      return 'drop';
    }
    const length = Number.isInteger(size) && size >= 0 && size === stat.size ? size : stat.size;
    const headers = {
      authorization: `Bearer ${cfg.token}`,
      'content-type': 'application/octet-stream',
      'content-length': String(length),
    };
    if (sha256) headers['x-air-sha256'] = String(sha256);
    if (chunks !== undefined && chunks !== null) {
      headers['x-air-chunks'] = Buffer.from(JSON.stringify(chunks)).toString('base64');
    }
    const stream = fs.createReadStream(filePath);
    try {
      const res = await doFetch(url, {
        method: 'PUT',
        headers,
        body: Readable.toWeb(stream),
        duplex: 'half',
        signal: AbortSignal.timeout(o.bodyTimeoutMs),
      });
      await res.arrayBuffer().catch(() => {});
      if (res.ok) return 'ok';
      counters.lastError = `body upload HTTP ${res.status}`;
      return BODY_PERMANENT.has(res.status) ? 'drop' : 'retry';
    } catch (err) {
      counters.lastError = `body upload: ${err?.cause?.code || err?.message || err}`;
      return 'retry';
    } finally {
      stream.destroy();
    }
  }

  /**
   * Streams a body file to `PUT /ingest/v1/bodies/:eventId/:part` (raw bytes; headers content-length,
   * x-air-sha256 and, for TCP payloads, x-air-chunks = base64 JSON `[{ offset, length, ts }]`).
   * Failures are retried with the event backoff (doubling from minBackoffMs up to maxBackoffMs, never
   * earlier than the event pump's own backoff) up to bodyMaxAttempts; the file is deleted after success
   * or after giving up. Never throws.
   * @returns {Promise<boolean>} true when the server stored the body.
   */
  function uploadBody(eventId, part, filePath, meta = {}) {
    const task = (async () => {
      if (!eventId || !BODY_PARTS.includes(part) || !filePath) {
        counters.lastError = `body upload rejected: invalid part ${part}`;
        bodyCounters.failed += 1;
        return false;
      }
      const url = ingestEndpoint(cfg, `/bodies/${encodeURIComponent(String(eventId))}/${part}`);
      let delay = 0;
      let ok = false;
      try {
        for (let attempt = 1; ; attempt += 1) {
          if (stopped) break;
          await acquireUploadSlot();
          let outcome;
          try {
            outcome = stopped ? 'drop' : await putBody(url, filePath, meta || {});
          } finally {
            releaseUploadSlot();
          }
          if (outcome === 'ok') {
            ok = true;
            break;
          }
          if (outcome === 'drop' || attempt >= o.bodyMaxAttempts || stopped) break;
          delay = delay ? Math.min(delay * 2, o.maxBackoffMs) : o.minBackoffMs;
          const until = Math.max(Date.now() + delay, backoffUntil);
          while (!stopped && Date.now() < until) await waitChange(until - Date.now());
        }
      } catch (err) {
        counters.lastError = `body upload: ${err?.message || err}`;
      } finally {
        await fs.promises.rm(filePath, { force: true }).catch(() => {});
      }
      if (ok) bodyCounters.uploaded += 1;
      else bodyCounters.failed += 1;
      return ok;
    })();
    uploadsPending.add(task);
    task.finally(() => {
      uploadsPending.delete(task);
      notifyWaiters();
    });
    return task;
  }

  /** Spool size for heartbeats ({ bytes, segments }), or null when the spool is off. */
  function spoolStats() {
    return spool ? spool.stats() : null;
  }

  /**
   * Sends a heartbeat (adds `spool: { bytes, segments }` when the spool is on); resolves true on success
   * and false on failure (never throws).
   */
  async function heartbeat(payload) {
    try {
      const body = spool ? { ...(payload || {}), spool: spool.stats() } : payload;
      await post('/heartbeat', body);
      return true;
    } catch (err) {
      counters.lastError = err?.message || String(err);
      return false;
    }
  }

  // Replay segments left by a previous process.
  if (spoolHasData()) schedule();

  return {
    enqueue,
    emit: enqueue,
    flush,
    post,
    heartbeat,
    uploadBody,
    spoolStats,
    queueLength: () => queue.length + inflight + retry.length + (spool ? spool.pending() : 0),
    dropped: () => counters.dropped,
    stats: () => ({
      queue: queue.length + inflight + retry.length,
      queuedBytes,
      dropped: counters.dropped,
      bodiesDropped: counters.bodiesDropped,
      sent: counters.sent,
      batches: counters.batches,
      failures: counters.failures,
      backoffMs,
      lastError: counters.lastError,
      spool: spool
        ? { ...spool.stats(), events: spool.pending(), spooled: counters.spooled, dropped: counters.spoolDropped }
        : null,
      bodies: { pending: uploadsPending.size, uploaded: bodyCounters.uploaded, failed: bodyCounters.failed },
    }),
    async close() {
      if (closed) return;
      closed = true;
      await flush();
      stopped = true;
      notifyWaiters(); // wakes body uploads waiting for a retry: they give up and delete their files
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      // Let a send still in flight settle so its batch is neither lost nor sent twice.
      const deadline = Date.now() + o.requestTimeoutMs;
      while (sending && Date.now() < deadline) await waitChange(deadline - Date.now());
      // Keep undelivered in-memory events on disk so a restarted proxy can replay them.
      if (spool && (retry.length || queue.length)) {
        if (retry.length) {
          requeue(retry);
          retry = [];
        }
        spoolPausedUntil = 0;
        spillAll();
      }
    },
  };
}
