// Cumulative (monotonic) counters reported in heartbeats.
import { randomUUID } from 'node:crypto';
import { LATENCY_BUCKETS, bucketIndex, isError, statusClass } from '@airsim/shared/events';

const BUCKETS = LATENCY_BUCKETS.length + 1; // last entry is +Inf

function peerOf(event) {
  const p = event?.peer;
  if (p && typeof p === 'object') return { from: p.from ?? null, to: p.to ?? null };
  return { from: null, to: null };
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function bytesOf(event) {
  if (event.tcp && (event.tcp.bytesIn !== undefined || event.tcp.bytesOut !== undefined)) {
    return { bytesIn: num(event.tcp.bytesIn), bytesOut: num(event.tcp.bytesOut) };
  }
  return { bytesIn: num(event.request?.bodySize), bytesOut: num(event.response?.bodySize) };
}

function latencyOf(event) {
  const t = event.timing?.totalMs ?? event.tcp?.durationMs ?? event.latencyMs;
  const n = Number(t);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Cumulative (monotonic) counters reported in heartbeats (FR-7.6).
 *
 * - epoch: random UUID generated when the metrics object is created (proxy process start).
 * - record(event): increments the counter keyed by { direction, peer, operationKey, decision, statusClass }
 *   with count, errors, bytesIn, bytesOut, latency bucket counts and violations { request, response }
 *   (number of events with at least one non-skipped violation on that side). Events with system: true,
 *   'open' phases (counted once on 'closed') and 'jsonrpc-batch' envelopes (their elements are
 *   counted as 'jsonrpc' events) are skipped.
 * - gauge(name, value) / adjust(name, delta): gauges (wsConnections is always present).
 * - snapshot(): { epoch, seq, counters: [{ key, count, errors, bytesIn, bytesOut, latency, violations }], gauges };
 *   seq increases with every snapshot.
 * @returns {object} { epoch, record(event), gauge(name, value), adjust(name, delta), snapshot() }
 */
export function createMetrics() {
  const epoch = randomUUID();
  let seq = 0;
  const counters = new Map();
  const gauges = { wsConnections: 0 };

  function record(event) {
    try {
      if (!event || typeof event !== 'object') return false;
      if (event.system === true) return false;
      if (event.phase === 'open') return false;
      // Batch envelopes are not counted: their elements are recorded as 'jsonrpc' events.
      if (event.kind === 'jsonrpc-batch') return false;
      const cls = statusClass(event);
      const key = {
        direction: event.direction ?? null,
        peer: peerOf(event),
        operationKey: event.operationKey ?? null,
        decision: event.decision ?? null,
        statusClass: cls,
      };
      const id = JSON.stringify([key.direction, key.peer.from, key.peer.to, key.operationKey, key.decision, key.statusClass]);
      let c = counters.get(id);
      if (!c) {
        c = {
          key,
          count: 0,
          errors: 0,
          bytesIn: 0,
          bytesOut: 0,
          latency: new Array(BUCKETS).fill(0),
          violations: { request: 0, response: 0 },
        };
        counters.set(id, c);
      }
      c.count += 1;
      if (isError(cls)) c.errors += 1;
      const { bytesIn, bytesOut } = bytesOf(event);
      c.bytesIn += bytesIn;
      c.bytesOut += bytesOut;
      const lat = latencyOf(event);
      if (lat !== null) c.latency[bucketIndex(lat)] += 1;
      if (Array.isArray(event.validation)) {
        let req = false;
        let res = false;
        for (const v of event.validation) {
          if (!v || v.skipped) continue;
          if (v.where === 'request') req = true;
          else if (v.where === 'response') res = true;
        }
        if (req) c.violations.request += 1;
        if (res) c.violations.response += 1;
      }
      return true;
    } catch {
      return false;
    }
  }

  function gauge(name, value) {
    const n = Number(value);
    gauges[name] = Number.isFinite(n) ? n : 0;
  }

  function adjust(name, delta = 1) {
    gauges[name] = Math.max(0, (gauges[name] || 0) + Number(delta || 0));
  }

  function snapshot() {
    seq += 1;
    return {
      epoch,
      seq,
      counters: [...counters.values()].map((c) => ({
        key: { ...c.key, peer: { ...c.key.peer } },
        count: c.count,
        errors: c.errors,
        bytesIn: c.bytesIn,
        bytesOut: c.bytesOut,
        latency: [...c.latency],
        violations: { ...c.violations },
      })),
      gauges: { ...gauges },
    };
  }

  return { epoch, record, gauge, adjust, snapshot };
}
