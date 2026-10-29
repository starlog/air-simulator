// Read-side queries over events and metrics for the GUI, CLI and API.
import { percentileFromBuckets } from '@airsim/shared/events';
import { HttpError } from '../errors.js';
import { createBodies } from '../bodies/index.js';

export const MAX_LIST_LIMIT = 500;
export const SEARCH_MAX_RANGE_MS = 3600 * 1000;
export const SEARCH_MAX_SCAN = 100000;
export const EXPORT_MAX_EVENTS = 1000000;
const PAGE = 1000;
const HAR_KINDS = ['http', 'jsonrpc', 'jsonrpc-batch'];
const STEPS = { '5s': 5, '1m': 60, '5m': 300 };
const GROUP_FIELDS = {
  service: 'serviceId',
  serviceId: 'serviceId',
  peer: 'peer',
  operation: 'operationKey',
  operationKey: 'operationKey',
  decision: 'decision',
  statusClass: 'statusClass',
  direction: 'direction',
};
const BODYLESS = { 'request.body': 0, 'response.body': 0 };

function bad(message, code = 'bad_request') {
  return new HttpError(400, code, message);
}

function parseDate(v, name) {
  if (v === undefined || v === null || v === '') return null;
  const d = new Date(/^\d+$/.test(String(v)) ? Number(v) : v);
  if (Number.isNaN(d.getTime())) throw bad(`invalid ${name}`);
  return d;
}

function str(v) {
  return v === undefined || v === null || v === '' ? null : String(v);
}

/** Exact kind, or a comma list of kinds ("jsonrpc,jsonrpc-batch") -> { $in }. */
function kindFilter(spec) {
  const list = [...new Set(String(spec).split(',').map((s) => s.trim()).filter(Boolean))];
  if (!list.length) return null;
  return list.length === 1 ? list[0] : { $in: list };
}

function statusFilter(spec) {
  const s = String(spec).trim();
  let m = /^([1-5])xx$/i.exec(s);
  if (m) return { $gte: Number(m[1]) * 100, $lte: Number(m[1]) * 100 + 99 };
  m = /^(\d{3})-(\d{3})$/.exec(s);
  if (m) return { $gte: Number(m[1]), $lte: Number(m[2]) };
  m = /^(\d{3})$/.exec(s);
  if (m) return Number(m[1]);
  throw bad('invalid status filter');
}

function headerList(h) {
  if (!h) return [];
  if (Array.isArray(h)) return h.map((x) => ({ name: String(x.name ?? x[0]), value: String(x.value ?? x[1] ?? '') }));
  const out = [];
  for (const [name, v] of Object.entries(h)) {
    if (Array.isArray(v)) for (const x of v) out.push({ name, value: String(x) });
    else out.push({ name, value: v === undefined || v === null ? '' : String(v) });
  }
  return out;
}

function headerValue(h, name) {
  const lower = name.toLowerCase();
  const found = headerList(h).find((x) => x.name.toLowerCase() === lower);
  return found ? found.value : undefined;
}

function bodyText(body) {
  if (body === undefined || body === null) return '';
  return typeof body === 'string' ? body : JSON.stringify(body);
}

/** Full-body parts exported with `fullBodies=true` (§S1). */
const FULL_BODY_PARTS = ['request', 'response'];

function isTextualMime(mime) {
  const m = String(mime || '').toLowerCase();
  return !m || m.startsWith('text/') || /json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|csv/.test(m);
}

/**
 * Full stored body of a part for HAR (§S1): `{ text, encoding?, size }` from `e.fullBody[part]` (base64), or
 * null when the event has none. Textual content types are decoded as UTF-8, others stay base64.
 */
function harFullBody(e, part, mime) {
  const b64 = e.fullBody?.[part];
  if (typeof b64 !== 'string') return null;
  const buf = Buffer.from(b64, 'base64');
  if (isTextualMime(mime)) return { text: buf.toString('utf8'), size: buf.length };
  return { text: b64, encoding: 'base64', size: buf.length };
}

/** True when the event references a stored full body of `part`. */
export function hasStoredBody(e, part) {
  return !!e?.[part]?.bodyRef?.fileId;
}

/** Converts a traffic event into a HAR 1.2 entry (masked values stay masked; full bodies when attached). */
export function toHarEntry(e) {
  const req = e.request || {};
  const res = e.response || {};
  const host = headerValue(req.headers, 'host') || e.peer?.to || 'localhost';
  let query = [];
  let qs = '';
  if (typeof req.query === 'string') {
    qs = req.query.replace(/^\?/, '');
    query = [...new URLSearchParams(qs)].map(([name, value]) => ({ name, value }));
  } else if (req.query && typeof req.query === 'object') {
    for (const [name, v] of Object.entries(req.query)) {
      for (const x of Array.isArray(v) ? v : [v]) query.push({ name, value: String(x) });
    }
    qs = query.map((q) => `${encodeURIComponent(q.name)}=${encodeURIComponent(q.value)}`).join('&');
  }
  const url = `http://${host}${req.path || '/'}${qs ? `?${qs}` : ''}`;
  const reqMime = headerValue(req.headers, 'content-type') || 'application/json';
  const resMime = headerValue(res.headers, 'content-type') || 'application/json';
  const reqFull = harFullBody(e, 'request', reqMime);
  const resFull = harFullBody(e, 'response', resMime);
  const reqText = reqFull ? reqFull.text : bodyText(req.body);
  const resText = resFull ? resFull.text : bodyText(res.body);
  const total = Number(e.timing?.totalMs);
  const upstream = Number(e.timing?.upstreamMs);
  const wait = Number.isFinite(upstream) ? upstream : 0;
  const totalMs = Number.isFinite(total) ? total : 0;
  const request = {
    method: req.method || 'POST',
    url,
    httpVersion: 'HTTP/1.1',
    cookies: [],
    headers: headerList(req.headers),
    queryString: query,
    headersSize: -1,
    bodySize: reqFull ? reqFull.size : Number.isFinite(req.bodySize) ? req.bodySize : reqText.length,
  };
  if (reqText) {
    request.postData = { mimeType: reqMime, text: reqText };
    if (reqFull?.encoding) request.postData._encoding = reqFull.encoding;
  }
  return {
    startedDateTime: new Date(e.ts).toISOString(),
    time: totalMs,
    request,
    response: {
      status: Number.isInteger(res.status) ? res.status : 0,
      statusText: '',
      httpVersion: 'HTTP/1.1',
      cookies: [],
      headers: headerList(res.headers),
      content: {
        size: resFull ? resFull.size : Number.isFinite(res.bodySize) ? res.bodySize : resText.length,
        mimeType: resMime,
        text: resText,
        ...(resFull?.encoding ? { encoding: resFull.encoding } : {}),
      },
      redirectURL: '',
      headersSize: -1,
      bodySize: resFull ? resFull.size : Number.isFinite(res.bodySize) ? res.bodySize : resText.length,
    },
    cache: {},
    timings: { send: 0, wait, receive: Math.max(0, totalMs - wait) },
    _air: {
      decision: e.decision ?? null,
      classification: e.classification ?? null,
      operationKey: e.operationKey ?? null,
      traceId: e.traceId ?? null,
      serviceId: e.serviceId ?? null,
      direction: e.direction ?? null,
      peer: e.peer ?? null,
      validation: e.validation ?? [],
    },
  };
}

/**
 * Creates the query service.
 * @param {object} ctx { store, ... }.
 * @returns {object} Query API (listEvents, searchEvents, getEvent, iterateEvents, metricsSeries, coverage, ...).
 */
export function createQuery(ctx) {
  const store = () => ctx.store;

  /** Builds a MongoDB filter for the events collection from query-string style params. */
  function buildFilter(runId, p = {}) {
    const f = { runId };
    const and = [];
    if (str(p.service)) f.serviceId = String(p.service);
    if (str(p.direction)) f.direction = String(p.direction);
    if (str(p.decision)) f.decision = String(p.decision);
    if (str(p.kind)) {
      const kind = kindFilter(p.kind);
      if (kind !== null) f.kind = kind;
    }
    if (str(p.status)) f['response.status'] = statusFilter(p.status);
    if (str(p.op)) f.operationKey = String(p.op);
    if (str(p.trace)) f.traceId = String(p.trace);
    if (str(p.phase)) f.phase = String(p.phase);
    // JSON-RPC batch elements (batchId = the 'jsonrpc-batch' event _id) and WebSocket connection
    // events/messages (connectionId = the 'ws-connection' event _id): exact match.
    if (str(p.batchId)) f.batchId = String(p.batchId);
    if (str(p.connectionId)) f.connectionId = String(p.connectionId);
    if (String(p.violations) === 'true') f.validation = { $elemMatch: { skipped: { $ne: true } } };
    if (String(p.system) !== 'true') f.system = { $ne: true };
    if (str(p.peer)) and.push({ $or: [{ 'peer.from': String(p.peer) }, { 'peer.to': String(p.peer) }] });
    const from = parseDate(p.from, 'from');
    const to = parseDate(p.to, 'to');
    if (from || to) {
      f.ts = {};
      if (from) f.ts.$gte = from;
      if (to) f.ts.$lte = to;
    }
    if (and.length) f.$and = and;
    return f;
  }

  async function listEvents(runId, p = {}) {
    const limit = Math.max(1, Math.min(Number(p.limit) || 100, MAX_LIST_LIMIT));
    const r = await store().events.find(buildFilter(runId, p), { limit, cursor: p.cursor, projection: BODYLESS });
    return { items: r.items, nextCursor: r.nextCursor };
  }

  /** Streams events matching the filter, newest first, without buffering. */
  async function* iterateEvents(runId, p = {}, max = EXPORT_MAX_EVENTS, extra = null) {
    const filter = buildFilter(runId, p);
    if (extra) Object.assign(filter, extra(filter));
    let cursor = null;
    let n = 0;
    for (;;) {
      const r = await store().events.find(filter, { limit: Math.min(PAGE, max - n), cursor });
      for (const e of r.items) {
        yield e;
        n += 1;
      }
      if (!r.nextCursor || n >= max) return;
      cursor = r.nextCursor;
    }
  }

  async function searchEvents(runId, p = {}) {
    const from = parseDate(p.from, 'from');
    const to = parseDate(p.to, 'to');
    if (!from || !to || to - from > SEARCH_MAX_RANGE_MS || to < from) {
      throw new HttpError(400, 'search-range', 'search requires from/to spanning at most 1 hour');
    }
    const q = String(p.q ?? '').toLowerCase();
    if (!q) throw bad('q is required');
    const items = [];
    let scanned = 0;
    let truncated = false;
    const filter = buildFilter(runId, { ...p, from: from.toISOString(), to: to.toISOString() });
    let cursor = null;
    outer: for (;;) {
      const r = await store().events.find(filter, { limit: PAGE, cursor });
      for (const e of r.items) {
        if (scanned >= SEARCH_MAX_SCAN) {
          truncated = true;
          break outer;
        }
        scanned += 1;
        const hay = [e.request?.path, bodyText(e.request?.body), bodyText(e.response?.body)].join('\n').toLowerCase();
        if (hay.includes(q)) {
          if (items.length >= MAX_LIST_LIMIT) {
            truncated = true;
            break outer;
          }
          const { body: _a, ...request } = e.request || {};
          const { body: _b, ...response } = e.response || {};
          items.push({ ...e, request, response });
        }
      }
      if (!r.nextCursor) break;
      cursor = r.nextCursor;
    }
    return { items, scanned, truncated };
  }

  let ownBodies = null;
  const bodies = () => ctx.bodies || (ownBodies ??= createBodies(ctx));

  /**
   * Returns the event with `fullBody: { request?: base64, response?: base64 }` holding the stored full bodies
   * (§S1); events without a stored body are returned unchanged. A body that cannot be read is skipped.
   */
  async function withFullBodies(e) {
    if (!e || !FULL_BODY_PARTS.some((p) => hasStoredBody(e, p))) return e;
    const fullBody = {};
    for (const part of FULL_BODY_PARTS) {
      if (!hasStoredBody(e, part)) continue;
      try {
        const buf = await bodies().read(e.runId, e._id ?? e.id, part);
        if (buf) fullBody[part] = buf.toString('base64');
      } catch (err) {
        ctx.log?.warn?.({ err: err?.message, eventId: e._id ?? e.id, part }, 'full body read failed');
      }
    }
    return Object.keys(fullBody).length ? { ...e, fullBody } : e;
  }

  async function getEvent(runId, eventId) {
    const e = await store().events.get(eventId);
    return e && (!runId || e.runId === runId) ? e : null;
  }

  async function metricsSeries(runId, p = {}) {
    const stepName = p.step ? String(p.step) : '1m';
    if (!STEPS[stepName]) throw bad('invalid step');
    const names = String(p.groupBy || '').split(',').map((s) => s.trim()).filter(Boolean);
    const fields = [];
    for (const n of names) {
      if (!GROUP_FIELDS[n]) throw bad(`invalid groupBy: ${n}`);
      fields.push(GROUP_FIELDS[n]);
    }
    const from = parseDate(p.from, 'from');
    const to = parseDate(p.to, 'to');
    const rows = await store().metrics.series({ runId, from, to, step: STEPS[stepName], groupBy: fields });
    return {
      runId,
      step: stepName,
      groupBy: fields,
      series: rows.map((r) => decorateRow(r)),
    };
  }

  function decorateRow(r) {
    const lat = r.latency || [];
    return {
      ...r,
      p50: percentileFromBuckets(lat, 50),
      p95: percentileFromBuckets(lat, 95),
      p99: percentileFromBuckets(lat, 99),
      errorRate: r.count > 0 ? r.errors / r.count : 0,
    };
  }

  async function coverage(runId) {
    const services = await store().services.listByRun(runId);
    const totals = await store().metrics.series({
      runId,
      step: 0,
      groupBy: ['serviceId', 'operationKey', 'direction'],
    });
    const stats = new Map();
    for (const r of totals) {
      if (r.group.direction && r.group.direction !== 'ingress') continue;
      const key = `${r.group.serviceId}\u0000${r.group.operationKey}`;
      const s = stats.get(key) || { count: 0, errors: 0, latency: [] };
      s.count += r.count;
      s.errors += r.errors;
      (r.latency || []).forEach((v, i) => {
        s.latency[i] = (s.latency[i] || 0) + (v || 0);
      });
      stats.set(key, s);
    }
    const violations = new Map();
    let cursor = null;
    let scanned = 0;
    for (;;) {
      const r = await store().events.find(
        { runId, system: { $ne: true }, validation: { $elemMatch: { skipped: { $ne: true } } } },
        { limit: PAGE, cursor, projection: { serviceId: 1, operationKey: 1, ts: 1 } },
      );
      for (const e of r.items) {
        const k = `${e.serviceId}\u0000${e.operationKey}`;
        violations.set(k, (violations.get(k) || 0) + 1);
      }
      scanned += r.items.length;
      if (!r.nextCursor || scanned >= 100000) break;
      cursor = r.nextCursor;
    }
    const items = [];
    for (const svc of services) {
      const plan = await store().plans.latest(runId, svc.serviceId);
      if (!plan) continue;
      for (const proto of plan.protocols || []) {
        for (const op of proto.operations || []) {
          const s = stats.get(`${svc.serviceId}\u0000${op.key}`);
          const causes = op.causes || [];
          items.push({
            serviceId: svc.serviceId,
            protocolId: proto.protocolId ?? null,
            operationKey: op.key,
            classification: op.classification ?? null,
            decision: op.decision ?? null,
            decidedBy: op.decidedBy ?? null,
            causes: {
              count: causes.length,
              cosmetic: causes.filter((c) => c.cosmetic).length,
              serverImpact: causes.filter((c) => c.serverImpact).length,
              summary: causes.slice(0, 5).map((c) => c.message || c.path || c.code || c.kind || c.type || null),
            },
            calls: s ? s.count : 0,
            errorRate: s && s.count > 0 ? s.errors / s.count : 0,
            p95: s ? percentileFromBuckets(s.latency, 95) : 0,
            violations: violations.get(`${svc.serviceId}\u0000${op.key}`) || 0,
          });
        }
      }
    }
    return { runId, items };
  }

  return {
    buildFilter,
    listEvents,
    iterateEvents,
    searchEvents,
    getEvent,
    withFullBodies,
    metricsSeries,
    coverage,
    toHarEntry,
    harKinds: HAR_KINDS,
  };
}
