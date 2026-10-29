// Response synthesis for simulated operations and reject responses.
import { randomUUID } from 'node:crypto';
import { sampleValue } from 'protocol-designer/wire';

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
      target[k] = clone(v);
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

/**
 * Synthesizes a response for a simulated REST operation from the T schema.
 * @param {object} operation Plan operation (decision 'simulate'): { target: endpoint, stubs? }.
 * @param {object} request { method, pathParams, query, body } (body parsed or raw).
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
  const stub = stubs.length ? (stubs[0].respond || stubs[0]) : null;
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
  if (stub) out.stub = 0;
  return out;
}

/**
 * Synthesizes a JSON-RPC single-call response for a simulated method.
 * @param {object} method Designer method { name, result: { schema }, stubs? }.
 * @param {object} requestObject JSON-RPC request object.
 * @param {object} ctx { models, stubs? }.
 * @returns {object|null} JSON-RPC response object, or null for notifications.
 */
export function synthesizeRpc(method, requestObject, ctx = {}) {
  const reqObj = requestObject || {};
  if (!('id' in reqObj) || reqObj.id === undefined) return null;
  const models = modelList(ctx.models);
  const stubs = method?.stubs || ctx.stubs || [];
  const stub = stubs.length ? (stubs[0].respond || stubs[0]) : null;
  const params = reqObj.params;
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
