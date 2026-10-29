// Traffic event helpers shared by proxy, ingest and query.

/**
 * Latency histogram bucket upper bounds in milliseconds.
 * @type {readonly number[]}
 */
export const LATENCY_BUCKETS = Object.freeze([1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000]);

import { randomBytes } from 'node:crypto';

let lastMs = -1;
let lastSeq = 0; // 12-bit rand_a counter, monotonic within one millisecond

/**
 * Generates a UUIDv7 (RFC 9562): 48-bit unix ms timestamp, version 7, variant 10,
 * and random bits. Strictly increasing within one process.
 * @returns {string}
 */
export function uuidv7() {
  let ms = Date.now();
  const rnd = randomBytes(10);
  if (ms <= lastMs) {
    // Same millisecond (or clock went backwards): keep ordering via the counter.
    ms = lastMs;
    lastSeq += 1;
    if (lastSeq > 0xfff) {
      ms += 1;
      lastSeq = rnd.readUInt16BE(8) & 0x3ff;
    }
  } else {
    lastSeq = rnd.readUInt16BE(8) & 0x3ff; // leave headroom for increments
  }
  lastMs = ms;
  const b = Buffer.alloc(16);
  b.writeUIntBE(ms, 0, 6);
  b[6] = 0x70 | (lastSeq >> 8);
  b[7] = lastSeq & 0xff;
  rnd.copy(b, 8, 0, 8);
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/**
 * Maps a latency to its histogram bucket index.
 * @param {number} ms Latency in milliseconds.
 * @returns {number} Index into LATENCY_BUCKETS, or LATENCY_BUCKETS.length for overflow.
 */
export function bucketIndex(ms) {
  const n = Number(ms);
  if (!(n === n)) return LATENCY_BUCKETS.length;
  for (let i = 0; i < LATENCY_BUCKETS.length; i += 1) {
    if (LATENCY_BUCKETS[i] >= n) return i;
  }
  return LATENCY_BUCKETS.length;
}

/**
 * Estimates a percentile from histogram bucket counts using linear interpolation
 * inside the bucket that contains the target rank.
 * @param {number[]} counts Per-bucket counts (LATENCY_BUCKETS.length + 1 entries, last is +Inf).
 * @param {number} p Percentile in [0, 100].
 * @returns {number} Estimated latency in ms (0 when empty). Samples in +Inf report the last bound.
 */
export function percentileFromBuckets(counts, p) {
  const total = counts.reduce((a, c) => a + (c || 0), 0);
  if (total <= 0) return 0;
  const q = Math.min(100, Math.max(0, p));
  const rank = (q / 100) * total;
  const last = LATENCY_BUCKETS[LATENCY_BUCKETS.length - 1];
  let cum = 0;
  for (let i = 0; i < counts.length; i += 1) {
    const c = counts[i] || 0;
    if (c > 0 && cum + c >= rank) {
      if (i >= LATENCY_BUCKETS.length) return last;
      const lower = i === 0 ? 0 : LATENCY_BUCKETS[i - 1];
      const upper = LATENCY_BUCKETS[i];
      return lower + ((rank - cum) / c) * (upper - lower);
    }
    cum += c;
  }
  return last;
}

/**
 * Classifies an event's outcome (docs/PRD.md statusClass table).
 * @param {object} event Traffic event.
 * @returns {string} http: '1xx'..'5xx' | 'proxy-error'; jsonrpc: 'ok' | 'rpc-error' | 'proxy-error';
 *   ws-message: 'ok' | 'parse-error'; ws-connection: 'ws-normal' | 'ws-abnormal';
 *   tcp: 'ok' | 'tcp-error'; dns: 'blocked'.
 */
export function statusClass(event) {
  const e = event || {};
  const status = e.response?.status;
  switch (e.kind) {
    case 'jsonrpc':
    case 'jsonrpc-batch':
      if (e.error && !e.response?.rpcError) return 'proxy-error';
      return e.response?.rpcError ? 'rpc-error' : 'ok';
    case 'ws-message':
      return e.error?.code === 'parse-error' ? 'parse-error' : 'ok';
    case 'ws-connection': {
      const code = e.ws?.closeCode;
      return code === 1000 || code === 1001 ? 'ws-normal' : 'ws-abnormal';
    }
    case 'tcp': {
      const reason = e.tcp?.closeReason;
      return e.error || reason === 'reset' || reason === 'timeout' || reason === 'error' ? 'tcp-error' : 'ok';
    }
    case 'tcp-message':
      return 'ok';
    case 'dns':
      return 'blocked';
    default: {
      if (Number.isInteger(status) && status >= 100 && status <= 599) {
        return `${Math.floor(status / 100)}xx`;
      }
      return e.error ? 'proxy-error' : 'ok';
    }
  }
}

const ERROR_CLASSES = new Set(['5xx', 'proxy-error', 'rpc-error', 'ws-abnormal', 'tcp-error']);

/**
 * Whether a statusClass counts toward the error rate.
 * @param {string} cls
 * @returns {boolean}
 */
export function isError(cls) {
  return ERROR_CLASSES.has(cls);
}
