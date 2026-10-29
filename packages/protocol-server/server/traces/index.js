// Cross-service trace assembly from events sharing a traceId (M3 §S2).
import { HttpError } from '../errors.js';

const MAX_TRACE_EVENTS = 5000;
const PAGE = 1000;
// Egress and ingress timestamps come from different containers: tolerate small clock skew.
const SKEW_MS = 2000;

const ms = (v) => {
  if (v === null || v === undefined) return null;
  const t = v instanceof Date ? v.getTime() : Date.parse(v);
  return Number.isFinite(t) ? t : null;
};
const iso = (v) => {
  const t = ms(v);
  return t === null ? null : new Date(t).toISOString();
};

/**
 * Links events into hops and computes depths.
 * A hop is an egress event plus the ingress event it caused (same traceId, egress peer.from/to equal to the
 * ingress peer.from/to, ingress not earlier than the egress). The span id header (parentSpanId) wins when present.
 * Depth: a root ingress has depth 0; a hop's egress and ingress share the depth (containing ingress depth + 1).
 * @param {object[]} events Raw events of one trace.
 * @returns {object[]} Spans sorted by time.
 */
export function buildSpans(events) {
  const evs = events
    .map((e) => ({ e, id: String(e._id ?? e.id), t: ms(e.ts) ?? 0 }))
    .sort((a, b) => a.t - b.t || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const egress = evs.filter((x) => x.e.direction === 'egress');
  const ingress = evs.filter((x) => x.e.direction !== 'egress');
  const peerKey = (e) => `${e.peer?.from ?? ''}>${e.peer?.to ?? ''}`;

  // ingress id -> matching egress item
  const sender = new Map();
  const usedEgress = new Set();
  const bySpan = new Map(egress.filter((x) => x.e.spanId).map((x) => [x.e.spanId, x]));
  for (const ing of ingress) {
    const p = ing.e.parentSpanId && bySpan.get(ing.e.parentSpanId);
    if (p && !usedEgress.has(p.id)) {
      sender.set(ing.id, p);
      usedEgress.add(p.id);
    }
  }
  for (const ing of ingress) {
    if (sender.has(ing.id)) continue;
    const cand = egress.find((x) => !usedEgress.has(x.id) && peerKey(x.e) === peerKey(ing.e) && ing.t >= x.t - SKEW_MS);
    if (cand) {
      sender.set(ing.id, cand);
      usedEgress.add(cand.id);
    }
  }

  // Ingress of the egress' own service that is being served while the egress happens.
  const containing = (x) => {
    if (x.e.parentSpanId) {
      const bySid = ingress.find((i) => i.e.spanId === x.e.parentSpanId);
      if (bySid) return bySid;
    }
    let best = null;
    for (const i of ingress) {
      if (i.e.serviceId !== x.e.serviceId || i === x) continue;
      const end = ms(i.e.endTs);
      if (i.t <= x.t + SKEW_MS && (end === null || end >= x.t - SKEW_MS)) {
        if (!best || i.t > best.t) best = i;
      }
    }
    return best;
  };

  const parentOf = new Map(); // id -> parent item | null
  for (const x of egress) parentOf.set(x.id, containing(x));
  for (const i of ingress) {
    let p = sender.get(i.id) || null;
    if (!p) {
      // Missing egress hop: the ingress still hangs below the ingress of its calling service.
      const from = i.e.peer?.from;
      if (from && from !== 'host' && from !== 'unknown') {
        let best = null;
        for (const c of ingress) {
          if (c === i || c.e.serviceId !== from || c.t > i.t + SKEW_MS) continue;
          const end = ms(c.e.endTs);
          if (end === null || end >= i.t - SKEW_MS) if (!best || c.t > best.t) best = c;
        }
        p = best;
      }
    }
    parentOf.set(i.id, p);
  }

  const depths = new Map();
  const depthOf = (x, guard = new Set()) => {
    if (depths.has(x.id)) return depths.get(x.id);
    if (guard.has(x.id)) return 0;
    guard.add(x.id);
    const p = parentOf.get(x.id);
    let d;
    if (x.e.direction === 'egress') d = p ? depthOf(p, guard) + 1 : 1;
    else if (!p) d = 0;
    else if (p.e.direction === 'egress') d = depthOf(p, guard);
    else d = depthOf(p, guard) + 1;
    depths.set(x.id, d);
    return d;
  };

  return evs.map((x) => {
    const { e } = x;
    const endT = ms(e.endTs);
    const dur = endT !== null ? Math.max(0, endT - x.t) : Number.isFinite(e.timing?.totalMs) ? e.timing.totalMs : null;
    const p = parentOf.get(x.id);
    return {
      eventId: x.id,
      serviceId: e.serviceId ?? null,
      direction: e.direction ?? null,
      peer: e.peer ?? null,
      operationKey: e.operationKey ?? null,
      decision: e.decision ?? null,
      status: e.response?.status ?? null,
      ts: iso(e.ts),
      endTs: iso(e.endTs),
      durationMs: dur,
      depth: depthOf(x),
      parentEventId: p ? p.id : null,
    };
  });
}

/**
 * Creates the traces service.
 * @param {object} ctx Application context (store).
 * @returns {{
 *   getTrace: (runId: string, traceId: string) => Promise<{ traceId: string, spans: Array<{ eventId: string,
 *     serviceId: string, direction: string, peer: object, operationKey: string|null, decision: string|null,
 *     status: number|null, ts: string, endTs: string|null, durationMs: number|null, depth: number,
 *     parentEventId: string|null }> }>
 * }}
 */
export function createTraces(ctx) {
  return {
    async getTrace(runId, traceId) {
      const events = [];
      let cursor;
      do {
        const r = await ctx.store.events.find({ runId, traceId }, { limit: PAGE, cursor });
        events.push(...r.items);
        cursor = r.nextCursor;
      } while (cursor && events.length < MAX_TRACE_EVENTS);
      if (!events.length) throw new HttpError(404, 'not_found', `trace not found: ${traceId}`);
      return { traceId, spans: buildSpans(events) };
    },
  };
}
