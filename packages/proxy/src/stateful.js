// Stateful simulation store (docs/m3-contracts.md §X3, enabled by plan.policies.stateful).
//
// One store lives per proxy process. Items are kept per protocol and collection path: the
// operation's T path up to and excluding a trailing `{param}` (`/orders` for `POST /orders` and
// `GET /orders/{orderId}`, `/orders/{orderId}/payments` for payments). Path parameters before the
// collection are substituted with the request values, so the payments of two orders are kept
// apart (`/orders/o1/payments`, `/orders/o2/payments`).
//
// apply(op, request, synthesized) post-processes the response produced by synth.synthesize() for a
// simulated REST operation:
//   POST collection   stores the synthesized body under its `id` (or `<param>` field) and returns it;
//                     an id already stored in the collection is replaced by a fresh one.
//   GET item          returns the stored item; 404 { code: 'not-found' } when the collection has
//                     items but not this id; otherwise the synthesized sample.
//   GET collection    stored items in the synthesized list shape (array, or the `items` / first
//                     array property of an object).
//   PUT/PATCH item    merges the request body into the stored item (keys of the item only).
//   DELETE item       removes the item (the synthesized answer is kept).
// Non-2xx synthesized answers (stub errors) and JSON-RPC are left untouched.

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
const PARAM_RE = /^\{([^{}/]*)\}$/;
const COUNT_KEYS = ['total', 'totalCount', 'count'];

function parseJson(body) {
  if (body === undefined || body === null) return { ok: false };
  if (Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === 'string') {
    const text = Buffer.isBuffer(body) ? body.toString('utf8') : typeof body === 'string' ? body : Buffer.from(body).toString('utf8');
    if (!text.trim()) return { ok: false };
    try {
      return { ok: true, value: JSON.parse(text) };
    } catch {
      return { ok: false };
    }
  }
  return { ok: true, value: body };
}

/** T path template of an operation ('/orders/{orderId}'), from target.path, match or key. */
function templateOf(op) {
  if (typeof op?.target?.path === 'string') return op.target.path;
  const key = op?.key || op?.displayKey || '';
  const i = key.indexOf(' ');
  return i >= 0 ? key.slice(i + 1).trim() : '';
}

function methodOf(op, request) {
  const m = String(request?.method || op?.target?.method || op?.match?.method || '').toUpperCase();
  return m === 'HEAD' ? 'GET' : m;
}

const segmentsOf = (path) => String(path || '').split('/').filter((s) => s !== '');
const paramOf = (seg) => {
  const m = PARAM_RE.exec(seg);
  return m ? m[1] : null;
};

function is2xx(status) {
  const n = Number(status);
  return n >= 200 && n < 300;
}

function headersWithJson(headers) {
  const out = { ...(headers || {}) };
  for (const k of Object.keys(out)) if (k.toLowerCase() === 'content-length') delete out[k];
  if (!Object.keys(out).some((k) => k.toLowerCase() === 'content-type')) out['content-type'] = 'application/json';
  return out;
}

/** Merges src into dst for keys dst already has (objects recursively, other values replace). */
function mergeKnown(dst, src, keep) {
  const out = clone(dst);
  if (!isPlainObject(src)) return out;
  for (const [k, v] of Object.entries(src)) {
    if (!Object.prototype.hasOwnProperty.call(out, k) || k === keep) continue;
    out[k] = isPlainObject(out[k]) && isPlainObject(v) ? mergeKnown(out[k], v, null) : clone(v);
  }
  return out;
}

/** Array slot of a list response: the body itself, `items`, or the first array property. */
function listSlot(body) {
  if (Array.isArray(body)) return { set: (items) => items };
  if (!isPlainObject(body)) return null;
  const key = Array.isArray(body.items) ? 'items' : Object.keys(body).find((k) => Array.isArray(body[k]));
  if (key === undefined) return null;
  return {
    set(items) {
      const out = { ...body, [key]: items };
      for (const c of COUNT_KEYS) if (typeof out[c] === 'number') out[c] = items.length;
      return out;
    },
  };
}

/**
 * Creates the per-process stateful store (§X3).
 * @returns {{ apply: Function, items: Function, clear: Function, size: Function }}
 */
export function createStatefulStore() {
  /** `${protocolId}\n${collectionPath}` → Map(String(id) → item). */
  const collections = new Map();
  /** `${protocolId}\n${collectionTemplate}` → item param name learned from item operations. */
  const itemParams = new Map();

  function itemParamFromProtocol(protocol, collectionTemplate) {
    for (const op of protocol?.operations || []) {
      const segs = segmentsOf(templateOf(op));
      if (!segs.length) continue;
      const p = paramOf(segs[segs.length - 1]);
      if (p && `/${segs.slice(0, -1).join('/')}` === collectionTemplate) return p;
    }
    return null;
  }

  function freshId(coll, id) {
    if (typeof id === 'number') {
      let max = id;
      for (const k of coll.keys()) {
        const n = Number(k);
        if (Number.isFinite(n) && n > max) max = n;
      }
      return Math.floor(max) + 1;
    }
    let n = coll.size + 1;
    while (coll.has(`${id}-${n}`)) n += 1;
    return `${id}-${n}`;
  }

  /**
   * Applies the stateful behaviour of a simulated REST operation to its synthesized answer.
   * @param {object} op Plan operation ({ key, target: { method, path }, match }).
   * @param {object} request { method, pathParams, body (parsed, JSON string or Buffer), protocolId? }.
   * @param {{ status: number, headers: object, body: (Buffer|undefined) }} synthesized synth.synthesize() output.
   * @param {object} [ctx] { protocol } Plan protocol (protocolId and the operations used to find
   *   the item parameter of a collection).
   * @returns {{ status: number, headers: object, body: (Buffer|undefined), stateful?: { action, collection, id? } }}
   *   The synthesized object itself when nothing applies.
   */
  function apply(op, request = {}, synthesized = {}, ctx = {}) {
    if (!op || !synthesized) return synthesized;
    const protocolId = String(ctx.protocol?.protocolId ?? request?.protocolId ?? '');
    const method = methodOf(op, request);
    const segs = segmentsOf(templateOf(op));
    const lastParam = segs.length ? paramOf(segs[segs.length - 1]) : null;
    const collSegs = lastParam ? segs.slice(0, -1) : segs;
    const collectionTemplate = `/${collSegs.join('/')}`;
    const pathParams = request?.pathParams || request?.params || {};
    const collectionPath = `/${collSegs
      .map((s) => {
        const p = paramOf(s);
        return p !== null && pathParams[p] !== undefined && pathParams[p] !== null ? encodeURIComponent(String(pathParams[p])) : s;
      })
      .join('/')}`;
    const collKey = `${protocolId}\n${collectionPath}`;
    const paramKey = `${protocolId}\n${collectionTemplate}`;
    if (lastParam) itemParams.set(paramKey, lastParam);

    if (!is2xx(synthesized.status)) return synthesized;

    const respond = (status, value, action, id) => ({
      ...synthesized,
      status,
      headers: headersWithJson(synthesized.headers),
      body: Buffer.from(JSON.stringify(value === undefined ? null : value)),
      stateful: { action, collection: collectionPath, ...(id !== undefined && { id }) },
    });
    const notFound = (id) => ({
      status: 404,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ code: 'not-found', message: `${collectionPath}/${id} not found` })),
      stateful: { action: 'not-found', collection: collectionPath, id },
    });
    const annotate = (action, id) => ({ ...synthesized, stateful: { action, collection: collectionPath, ...(id !== undefined && { id }) } });

    if (lastParam) {
      const rawId = pathParams[lastParam];
      if (rawId === undefined || rawId === null) return synthesized;
      const id = String(rawId);
      const coll = collections.get(collKey);
      const stored = coll ? coll.get(id) : undefined;
      const missing = () => (coll && coll.size > 0 ? notFound(id) : synthesized);

      if (method === 'GET') {
        if (stored === undefined) return missing();
        return respond(synthesized.status === 204 ? 200 : synthesized.status, clone(stored), 'found', id);
      }
      if (method === 'PUT' || method === 'PATCH') {
        if (stored === undefined) return missing();
        const patch = parseJson(request?.body);
        const idField = Object.prototype.hasOwnProperty.call(stored, 'id') ? 'id' : lastParam;
        const merged = patch.ok ? mergeKnown(stored, patch.value, idField) : clone(stored);
        coll.set(id, merged);
        return respond(synthesized.status === 204 ? 200 : synthesized.status, clone(merged), 'updated', id);
      }
      if (method === 'DELETE') {
        if (stored === undefined) return missing();
        coll.delete(id);
        return annotate('deleted', id);
      }
      return synthesized;
    }

    if (method === 'POST') {
      const parsed = parseJson(synthesized.body);
      if (!parsed.ok || !isPlainObject(parsed.value)) return synthesized;
      const body = parsed.value;
      const param = itemParams.get(paramKey) || itemParamFromProtocol(ctx.protocol, collectionTemplate);
      let idField = null;
      if (Object.prototype.hasOwnProperty.call(body, 'id')) idField = 'id';
      else if (param && Object.prototype.hasOwnProperty.call(body, param)) idField = param;
      if (!idField) return synthesized;
      let idValue = body[idField];
      if (idValue === undefined || idValue === null || typeof idValue === 'object') return synthesized;
      let coll = collections.get(collKey);
      if (!coll) {
        coll = new Map();
        collections.set(collKey, coll);
      }
      if (coll.has(String(idValue))) {
        idValue = freshId(coll, idValue);
        body[idField] = idValue;
      }
      coll.set(String(idValue), clone(body));
      return respond(synthesized.status, body, 'stored', String(idValue));
    }

    if (method === 'GET') {
      const coll = collections.get(collKey);
      if (!coll) return synthesized;
      const parsed = parseJson(synthesized.body);
      const slot = parsed.ok ? listSlot(parsed.value) : null;
      if (!slot) return synthesized;
      return respond(synthesized.status, slot.set([...coll.values()].map(clone)), 'listed');
    }

    return synthesized;
  }

  return {
    apply,
    /** Stored items of a collection (copies), e.g. items('store-api', '/orders'). */
    items(protocolId, collectionPath) {
      const coll = collections.get(`${protocolId ?? ''}\n${collectionPath}`);
      return coll ? [...coll.values()].map(clone) : [];
    },
    /** Number of stored items across all collections. */
    size() {
      let n = 0;
      for (const coll of collections.values()) n += coll.size;
      return n;
    },
    clear() {
      collections.clear();
      itemParams.clear();
    },
  };
}
