// Traffic event helpers shared by proxy, ingest and query.

/**
 * Latency histogram bucket upper bounds in milliseconds.
 * @type {readonly number[]}
 */
export const LATENCY_BUCKETS = Object.freeze([1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000]);

/**
 * Generates a UUIDv7 (time-ordered) string.
 * @returns {string}
 */
export function uuidv7() {
  throw new Error('not implemented: uuidv7');
}

/**
 * Maps a latency to its histogram bucket index.
 * @param {number} ms Latency in milliseconds.
 * @returns {number} Index into LATENCY_BUCKETS, or LATENCY_BUCKETS.length for overflow.
 */
export function bucketIndex(ms) {
  throw new Error('not implemented: bucketIndex');
}

/**
 * Classifies an event's outcome (docs/PRD.md statusClass table).
 * @param {object} event Traffic event.
 * @returns {string} http: '1xx'..'5xx' | 'proxy-error'; jsonrpc: 'ok' | 'rpc-error' | 'proxy-error';
 *   ws-message: 'ok' | 'parse-error'; ws-connection: 'ws-normal' | 'ws-abnormal';
 *   tcp: 'ok' | 'tcp-error'; dns: 'blocked'.
 */
export function statusClass(event) {
  throw new Error('not implemented: statusClass');
}
