// Response synthesis for simulated operations and reject responses.
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sampleValue } from '@airsim/shared/sample';

let seqCounter = 0;
const ID_METHODS = new Set(['GET', 'PUT', 'PATCH', 'DELETE']);
const NO_BODY_STATUS = new Set([204, 304]);
const TEMPLATE_RE = /\{\{\s*([^}]+?)\s*\}\}/g;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

function modelList(models) {
  if (Array.isArray(models)) return models;
  if (isPlainObject(models)) return Object.entries(models).map(([name, schema]) => ({ name, schema }));
  return [];
}

/** Deep-merges src over dst (objects merge, arrays and scalars replace). */
function deepMerge(dst, src) {
  if (!isPlainObject(dst) || !isPlainObject(src)) return clone(src);
  const out = { ...dst };
  for (const [k, v] of Object.entries(src)) out[k] = isPlainObject(v) && isPlainObject(dst[k]) ? deepMerge(dst[k], v) : clone(v);
  return out;
}

function parseBody(body) {
  if (body === undefined || body === null) return undefined;
  if (Buffer.isBuffer(body) || typeof body === 'string') {
    const text = body.toString('utf8');
    if (!text.trim()) return undefined;
    try { return JSON.parse(text); } catch { return undefined; }
  }
  return body;
}

function normalizeRequest(request) {
  const r = request || {};
  let query = r.query || {};
  if (typeof URLSearchParams !== 'undefined' && query instanceof URLSearchParams) query = Object.fromEntries(query);
  return {
    method: String(r.method || '').toUpperCase(),
    pathParams: r.pathParams || r.params || {},
    query,
    headers: r.headers || {},
    body: parseBody(r.body),
  };
}

/** Converts a string-typed request value to the type of the sample value, or undefined if incompatible. */
function coerceScalar(value, sample) {
  const v = Array.isArray(value) ? value[0] : value;
  if (v === undefined || v === null) return undefined;
  if (typeof sample === 'string') return typeof v === 'string' ? v : String(v);
  if (typeof sample === 'number') {
    if (typeof v === 'number') return v;
    const n = Number(v);
    return typeof v === 'string' && v.trim() !== '' && Number.isFinite(n) ? n : undefined;
  }
  if (typeof sample === 'boolean') {
    if (typeof v === 'boolean') return v;
    if (v === 'true') return true;
    if (v === 'false') return false;
  }
  return undefined;
}

function echoFlat(target, source) {
  if (!isPlainObject(target) || !isPlainObject(source)) return;
  for (const [k, v] of Object.entries(source)) {
    if (!(k in target)) continue;
    const c = coerceScalar(v, target[k]);
    if (c !== undefined) target[k] = c;
  }
}

function echoBody(target, source, depth) {
  if (!isPlainObject(target) || !isPlainObject(source)) return;
  for (const [k, v] of Object.entries(source)) {
    if (!(k in target)) continue;
    const cur = target[k];
    if (isPlainObject(cur) && isPlainObject(v)) {
      if (depth < 3) echoBody(cur, v, depth + 1);
    } else if (Array.isArray(cur) && Array.isArray(v)) {
      // Echo the request elements onto the sample element shape so required response fields stay present
      // (e.g. OrderInput.items[{productId, quantity}] -> Order.items[{productId, quantity, unitPrice, lineTotal}]).
      const proto = cur.length ? cur[0] : undefined;
      target[k] = v.map((el) => {
        if (isPlainObject(proto) && isPlainObject(el)) {
          const item = clone(proto);
          if (depth < 3) echoBody(item, el, depth + 1);
          return item;
        }
        if (proto !== undefined && proto !== null && typeof proto !== 'object' && typeof proto === typeof el) return el;
        return proto === undefined ? clone(el) : clone(proto);
      });
    } else if (cur !== null && typeof cur !== 'object' && typeof cur === typeof v) {
      target[k] = v;
    }
  }
}

function lastPathParam(path) {
  const m = /\{([^{}/]+)\}\/?$/.exec(path || '');
  return m ? m[1] : null;
}

function lookup(obj, dotPath) {
  let cur = obj;
  for (const part of dotPath.split('.')) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}

function makeResolver(req) {
  const now = new Date().toISOString();
  return (expr) => {
    if (expr === 'uuid') return randomUUID();
    if (expr === 'now') return now;
    if (expr === 'seq') return String(++seqCounter);
    let v;
    if (expr.startsWith('request.path.')) v = req.pathParams[expr.slice(13)];
    else if (expr.startsWith('request.query.')) v = req.query[expr.slice(14)];
    else if (expr.startsWith('request.body.')) v = req.body === undefined ? undefined : lookup(req.body, expr.slice(13));
    else return undefined;
    if (Array.isArray(v)) v = v[0];
    if (v === undefined || v === null) return '';
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  };
}

function applyTemplates(value, resolve) {
  if (typeof value === 'string') {
    return value.replace(TEMPLATE_RE, (whole, expr) => {
      const r = resolve(expr);
      return r === undefined ? whole : r;
    });
  }
  if (Array.isArray(value)) return value.map((v) => applyTemplates(v, resolve));
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, applyTemplates(v, resolve)]));
  return value;
}

function pickResponse(responses) {
  const list = Array.isArray(responses) ? responses : [];
  return list.find((r) => /^2/.test(String(r.status))) || list[0] || null;
}

function parseStatus(status, fallback = 200) {
  const n = Number(status);
  if (Number.isInteger(n) && n >= 100 && n <= 599) return n;
  return fallback;
}

function toBuffer(body) {
  if (body === undefined) return undefined;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body);
  return Buffer.from(JSON.stringify(body));
}

// ── Stub choice (docs/m3-contracts.md §X1) ──────────────────────────────────────

/** Parses a JSON path ('$', '$.a.b', '$.items[0].id', "$['a b']") into segments, or null when invalid. */
function parseJsonPath(path) {
  const s = String(path ?? '');
  if (!s.startsWith('$')) return null;
  const segs = [];
  let i = 1;
  while (i < s.length) {
    if (s[i] === '.') {
      const m = /^[^.[\]]+/.exec(s.slice(i + 1));
      if (!m) return null;
      segs.push(m[0]);
      i += 1 + m[0].length;
    } else if (s[i] === '[') {
      const rest = s.slice(i);
      const num = /^\[\s*(-?\d+)\s*\]/.exec(rest);
      const quoted = /^\[\s*(['"])((?:\\.|(?!\1).)*)\1\s*\]/.exec(rest);
      if (num) {
        segs.push(Number(num[1]));
        i += num[0].length;
      } else if (quoted) {
        segs.push(quoted[2].replace(/\\(.)/g, '$1'));
        i += quoted[0].length;
      } else {
        return null;
      }
    } else {
      return null;
    }
  }
  return segs;
}

/** Value at a JSON path in doc ({ found: false } when absent or the path is invalid). */
function valueAtPath(doc, path) {
  const segs = parseJsonPath(path);
  if (!segs) return { found: false };
  let cur = doc;
  for (const seg of segs) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return { found: false };
    if (typeof seg === 'number') {
      if (!Array.isArray(cur)) return { found: false };
      const idx = seg < 0 ? cur.length + seg : seg;
      if (idx < 0 || idx >= cur.length) return { found: false };
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false };
      cur = cur[seg];
    }
  }
  return { found: true, value: cur };
}

/** Header value by case-insensitive name (undefined when absent). */
function headerOf(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const want = String(name).toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === want) return v;
  }
  return undefined;
}

/** True when a header / query value (string or list of strings) equals the expected scalar. */
function scalarMatches(actual, expected) {
  if (actual === undefined || actual === null) return false;
  const want = String(expected);
  if (Array.isArray(actual)) return actual.some((v) => String(v) === want) || actual.join(', ') === want;
  return String(actual) === want;
}

function queryObject(query) {
  if (!query) return {};
  if (typeof URLSearchParams !== 'undefined' && query instanceof URLSearchParams) {
    const out = {};
    for (const [k, v] of query) out[k] = Object.prototype.hasOwnProperty.call(out, k) ? [].concat(out[k], v) : v;
    return out;
  }
  if (typeof query === 'string') return queryObject(new URLSearchParams(query.startsWith('?') ? query.slice(1) : query));
  return query;
}

/** True when every entry of a stub `match` passes for the request (a stub without `match` always passes). */
export function stubMatches(match, request = {}) {
  if (!match || typeof match !== 'object') return true;
  const headers = request.headers || {};
  for (const [name, value] of Object.entries(match.headers || {})) {
    if (!scalarMatches(headerOf(headers, name), value)) return false;
  }
  const query = queryObject(request.query);
  for (const [name, value] of Object.entries(match.query || {})) {
    const actual = Object.prototype.hasOwnProperty.call(query, name) ? query[name] : undefined;
    if (!scalarMatches(actual, value)) return false;
  }
  const bodyMatch = match.body && typeof match.body === 'object' ? Object.entries(match.body) : [];
  if (bodyMatch.length) {
    const body = parseBody(request.body);
    if (body === undefined) return false;
    for (const [path, value] of bodyMatch) {
      const hit = valueAtPath(body, path);
      if (!hit.found || !isDeepStrictEqual(hit.value, value)) return false;
    }
  }
  return true;
}

/**
 * Picks the stub answering a request (docs/m3-contracts.md §X1): the first stub whose `match`
 * passes (all listed headers / query / body JSON-path entries equal; header names are
 * case-insensitive); a stub without `match` matches everything.
 * @param {object[]} stubs Plan operation stubs in configuration order.
 * @param {{ headers?: object, query?: object|URLSearchParams|string, body?: any }} request
 *   body may be parsed JSON, a JSON string or a Buffer.
 * @returns {object|null} The chosen stub (as configured, with `respond`) or null.
 */
export function chooseStub(stubs, request = {}) {
  if (!Array.isArray(stubs)) return null;
  for (const stub of stubs) {
    if (stub && stubMatches(stub.match, request || {})) return stub;
  }
  return null;
}

// ── Latency / faults (docs/m3-contracts.md §X2) ────────────────────────────────

/**
 * Deterministic pseudo-random generator (mulberry32) for tests and reproducible runs.
 * @param {number} seed
 * @returns {() => number} Values in [0, 1).
 */
export function seededRandom(seed) {
  let a = (Number(seed) >>> 0) || 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const randomOf = (random) => (typeof random === 'function' ? random : Math.random);
const nonNegative = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);

/**
 * Simulated delay of an operation in ms: `latency.fixedMs`, or uniform in [minMs, maxMs]
 * (integers, both ends included); 0 without latency settings.
 * @param {object} op Plan operation ({ latency?: { fixedMs } | { minMs, maxMs } }).
 * @param {() => number} [random] Source of [0, 1) values (default Math.random).
 * @returns {number}
 */
export function delayFor(op, random) {
  const lat = op?.latency;
  if (!lat || typeof lat !== 'object') return 0;
  const fixed = nonNegative(lat.fixedMs);
  if (fixed !== null) return fixed;
  const min = nonNegative(lat.minMs);
  const max = nonNegative(lat.maxMs);
  if (min === null || max === null) return 0;
  if (max <= min) return min;
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  if (hi < lo) return min;
  const r = randomOf(random)();
  return Math.min(hi, lo + Math.floor(r * (hi - lo + 1)));
}

const FAULT_STATUS = 503;
const FAULT_RPC_ERROR = Object.freeze({ code: -32000, message: 'injected fault' });

/**
 * Injected fault of an operation: with probability `faults.rate` the answer is replaced.
 * @param {object} op Plan operation ({ faults?: { rate, status?, rpcError? } }).
 * @param {string} protocolType 'rest' | 'jsonrpc' (other types never fault).
 * @param {() => number} [random] Source of [0, 1) values (default Math.random).
 * @returns {null | { status, headers, body: Buffer, error: { code: 'injected-fault', message } }
 *   | { rpcError: { code, message }, error: { code: 'injected-fault', message } }}
 *   REST: `status` (default 503) + JSON body `{ code: 'injected-fault' }`; JSON-RPC: the element
 *   error `rpcError` (default { code: -32000, message: 'injected fault' }). `error` is the event error.
 */
export function faultFor(op, protocolType, random) {
  const f = op?.faults;
  if (!f || typeof f !== 'object') return null;
  const rate = typeof f.rate === 'number' && Number.isFinite(f.rate) ? f.rate : 0;
  if (rate <= 0) return null;
  if (protocolType !== 'rest' && protocolType !== 'jsonrpc') return null;
  if (rate < 1 && !(randomOf(random)() < rate)) return null;
  const error = { code: 'injected-fault', message: 'injected fault' };
  if (protocolType === 'jsonrpc') {
    const e = f.rpcError && Number.isInteger(f.rpcError.code) ? f.rpcError : FAULT_RPC_ERROR;
    return { rpcError: { code: e.code, message: String(e.message ?? FAULT_RPC_ERROR.message) }, error };
  }
  const status = parseStatus(f.status, FAULT_STATUS);
  return {
    status,
    headers: { 'content-type': 'application/json' },
    body: toBuffer({ code: 'injected-fault', message: 'injected fault' }),
    error,
  };
}

/**
 * Synthesizes a response for a simulated REST operation from the T schema.
 * @param {object} operation Plan operation (decision 'simulate'): { target: endpoint, stubs? }.
 * @param {object} request { method, pathParams, query, headers?, body } (body parsed or raw);
 *   headers / query / body select the stub (chooseStub, §X1).
 * @param {object} ctx { models (T models), protocol, policies }.
 * @returns {{status:number, headers:object, body:(Buffer|undefined), stub?:number}}
 */
export function synthesize(operation, request, ctx = {}) {
  const target = operation?.target || {};
  const req = normalizeRequest(request);
  const method = req.method || String(target.method || '').toUpperCase();
  const models = modelList(ctx.models);
  const chosen = pickResponse(target.responses);
  const stubs = operation?.stubs || [];
  const picked = chooseStub(stubs, req);
  const stub = picked ? (picked.respond || picked) : null;
  const resolve = makeResolver(req);

  const status = parseStatus(stub?.status ?? chosen?.status);
  const headers = {};
  let body;
  const hasSchema = !!chosen?.schema;

  if (hasSchema) {
    body = sampleValue(chosen.schema, models);
    if (isPlainObject(body)) {
      echoFlat(body, req.pathParams);
      echoFlat(body, req.query);
      echoBody(body, req.body, 1);
      const last = lastPathParam(target.path);
      if (last && ID_METHODS.has(method) && 'id' in body && req.pathParams[last] !== undefined) {
        const c = coerceScalar(req.pathParams[last], body.id);
        if (c !== undefined) body.id = c;
      }
    }
  }

  let raw = false;
  if (stub) {
    if (stub.bodyRaw !== undefined) {
      body = applyTemplates(clone(stub.bodyRaw), resolve);
      raw = typeof body === 'string';
    } else if (stub.body !== undefined) {
      body = deepMerge(body, applyTemplates(clone(stub.body), resolve));
    }
    for (const [k, v] of Object.entries(stub.headers || {})) headers[k] = String(applyTemplates(v, resolve));
  }

  const out = { status, headers };
  if (NO_BODY_STATUS.has(status) || body === undefined) {
    out.body = undefined;
  } else {
    out.body = toBuffer(body);
    const hasCt = Object.keys(headers).some((h) => h.toLowerCase() === 'content-type');
    if (!hasCt) headers['content-type'] = (hasSchema && chosen.contentType) || (raw ? 'text/plain' : 'application/json');
  }
  if (stub) out.stub = stubs.indexOf(picked);
  return out;
}

/**
 * Synthesizes a JSON-RPC single-call response for a simulated method.
 * @param {object} method Designer method { name, result: { schema }, stubs? }.
 * @param {object} requestObject JSON-RPC request object.
 * @param {object} ctx { models, stubs?, headers?, query? } (headers / query of the HTTP request
 *   select the stub together with the params; chooseStub, §X1).
 * @returns {object|null} JSON-RPC response object, or null for notifications.
 */
export function synthesizeRpc(method, requestObject, ctx = {}) {
  const reqObj = requestObject || {};
  if (!('id' in reqObj) || reqObj.id === undefined) return null;
  const models = modelList(ctx.models);
  const stubs = method?.stubs || ctx.stubs || [];
  const params = reqObj.params;
  // Stub match `body` paths address the params of the call (like the request.body.* templates).
  const picked = chooseStub(stubs, { headers: ctx.headers || {}, query: ctx.query || {}, body: params });
  const stub = picked ? (picked.respond || picked) : null;
  const req = { pathParams: {}, query: {}, body: isPlainObject(params) ? params : undefined };
  const resolve = makeResolver(req);
  const base = { jsonrpc: '2.0', id: reqObj.id };

  if (stub?.rpcError) {
    return { ...base, error: applyTemplates(clone(stub.rpcError), resolve) };
  }
  let result = method?.result?.schema ? sampleValue(method.result.schema, models) : null;
  if (stub?.bodyRaw !== undefined) result = applyTemplates(clone(stub.bodyRaw), resolve);
  else if (stub?.body !== undefined) result = deepMerge(result, applyTemplates(clone(stub.body), resolve));
  return { ...base, result: result === undefined ? null : result };
}

/**
 * Builds the reject (or method-level) response for a protocol type.
 * REST: 410, JSON-RPC: HTTP 200 + error -32601, WS handshake: 404,
 * 'method-not-allowed': 405 + Allow, 'options': 204 + Allow.
 * @param {string} protocolType
 * @param {object} policy Reject policy { rest:{status}, jsonrpc:{code}, wsHandshake:{status} }.
 * @param {object} ctx { models, version (T version), request, allow }.
 * @returns {{status:number, headers:object, body:(Buffer|undefined)}}
 */
export function rejectResponse(protocolType, policy, ctx = {}) {
  const p = policy || {};
  const allow = Array.isArray(ctx.allow) ? ctx.allow.join(', ') : ctx.allow || '';
  switch (protocolType) {
    case 'method-not-allowed':
      return { status: 405, headers: { Allow: allow }, body: undefined };
    case 'options':
      return { status: 204, headers: { Allow: allow }, body: undefined };
    case 'jsonrpc': {
      const id = ctx.request && ctx.request.id !== undefined ? ctx.request.id : null;
      const body = { jsonrpc: '2.0', id, error: { code: p.jsonrpc?.code ?? -32601, message: 'Method not found' } };
      return { status: 200, headers: { 'content-type': 'application/json' }, body: toBuffer(body) };
    }
    case 'websocket':
      return { status: p.wsHandshake?.status ?? 404, headers: {}, body: undefined };
    default: {
      const models = modelList(ctx.models);
      const errModel = models.find((m) => m.name === 'Error');
      const body = errModel
        ? sampleValue({ type: 'ref', ref: 'Error' }, models)
        : { error: `removed in ${ctx.version ?? ctx.targetVersion ?? 'T'}` };
      return { status: p.rest?.status ?? 410, headers: { 'content-type': 'application/json' }, body: toBuffer(body) };
    }
  }
}
