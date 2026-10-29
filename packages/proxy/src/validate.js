// JSON Schema validation of requests and responses (ajv).
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { toJsonSchema } from 'protocol-designer/schema';

const REF_BASE = '#/components/schemas/';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function makeAjv(coerce) {
  const ajv = new Ajv2020({ allErrors: true, strict: false, coerceTypes: coerce ? 'array' : false, validateFormats: true });
  addFormats(ajv);
  return ajv;
}

/** Converts model definitions (designer array, or name -> node/JSON Schema map) to JSON Schemas by name. */
function buildSchemas(models) {
  const out = {};
  const put = (name, node) => {
    if (!name) return;
    const jsonLike = isObj(node) && isObj(node.properties) && node.type !== 'ref';
    out[name] = jsonLike ? node : toJsonSchema(node, REF_BASE);
  };
  if (Array.isArray(models)) for (const m of models) put(m && m.name, m && m.schema);
  else if (isObj(models)) for (const [name, node] of Object.entries(models)) put(name, node);
  return out;
}

function endpointOf(operation) {
  const op = operation || {};
  return op.target || op.endpoint || op;
}

function opKey(operation) {
  const ep = endpointOf(operation);
  return (operation && operation.key) || `${ep.method || ''} ${ep.path || ''}`;
}

function isJsonType(ct) {
  return /(^|[/+])json\b/i.test(String(ct || '').split(';')[0]);
}

function errorsOf(errs) {
  return (errs || []).map((e) => {
    let path = e.instancePath || '';
    if (e.keyword === 'required' && e.params && e.params.missingProperty) path += `/${e.params.missingProperty}`;
    return { path, message: e.message || 'invalid' };
  });
}

function lookup(source, name, ci) {
  if (!isObj(source)) return undefined;
  if (name in source) return source[name];
  if (ci) {
    const l = name.toLowerCase();
    for (const [k, v] of Object.entries(source)) if (k.toLowerCase() === l) return v;
  }
  return undefined;
}

/**
 * JSON Schema validation of requests and responses (ajv).
 * @param {Array|object} models Designer models ([{name, schema}]) or a name -> schema map.
 * @returns {object} { validateRequest, validateResponse, validate(schemaRef, value) }
 */
export function createValidator(models) {
  const schemas = buildSchemas(models);
  const strictAjv = makeAjv(false);
  const coerceAjv = makeAjv(true);
  const cache = new Map();

  /** Compiles lazily; node is a designer schema node. Cached per (operation key, slot). */
  function compiled(key, slot, node, coerce) {
    const ck = `${key}\u0000${slot}`;
    if (cache.has(ck)) return cache.get(ck);
    let fn = null;
    try {
      const js = toJsonSchema(node, REF_BASE);
      fn = (coerce ? coerceAjv : strictAjv).compile({ ...js, components: { schemas } });
    } catch {
      fn = null;
    }
    cache.set(ck, fn);
    return fn;
  }

  function validateRequest(operation, { pathParams, query, headers, body } = {}) {
    const ep = endpointOf(operation);
    const key = opKey(operation);
    const out = [];
    const sources = { path: [pathParams, false], query: [query, false], header: [headers, true] };
    for (const p of ep.parameters || []) {
      const [src, ci] = sources[p.in] || [];
      if (!src) continue;
      const where = `/${p.in}/${p.name}`;
      let value = lookup(src, p.name, ci);
      if (value === undefined || value === null) {
        if (p.required || p.in === 'path') out.push({ where: 'request', path: where, message: `${p.in} parameter "${p.name}" is required` });
        continue;
      }
      const fn = compiled(key, `param:${p.in}:${p.name}`, p.schema, true);
      if (!fn) continue;
      if (Array.isArray(value) && (!p.schema || p.schema.type !== 'array')) value = value[0];
      if (!fn(value)) {
        for (const e of errorsOf(fn.errors)) out.push({ where: 'request', path: where + e.path, message: e.message });
      }
    }
    const rb = ep.requestBody;
    if (rb && rb.schema) {
      const jsonish = isJsonType(rb.contentType);
      let data = body;
      const empty = data === undefined || data === null || (typeof data === 'string' && data.trim() === '') || (Buffer.isBuffer(data) && data.length === 0);
      if (empty) {
        if (rb.required) out.push({ where: 'request', path: '', message: 'request body is required' });
      } else if (jsonish) {
        if (Buffer.isBuffer(data) || typeof data === 'string') {
          try {
            data = JSON.parse(data.toString('utf8'));
          } catch {
            out.push({ where: 'request', path: '', message: 'request body is not valid JSON' });
            data = undefined;
            return out;
          }
        }
        const fn = compiled(key, 'requestBody', rb.schema, false);
        if (fn && !fn(data)) for (const e of errorsOf(fn.errors)) out.push({ where: 'request', ...e });
      }
    }
    return out;
  }

  function validateResponse(operation, status, contentType, bodyBuffer, { maxBytes, truncated } = {}) {
    const ep = endpointOf(operation);
    const key = opKey(operation);
    const def = (ep.responses || []).find((r) => String(r.status) === String(status));
    if (!def) return [{ where: 'response', path: '', message: `status ${status} not defined` }];
    if (truncated || (maxBytes && bodyBuffer && bodyBuffer.length > maxBytes)) return [{ skipped: true, reason: 'truncated' }];
    if (!isJsonType(contentType)) return [{ skipped: true, reason: 'not-json' }];
    if (!def.schema) return [];
    const text = bodyBuffer === undefined || bodyBuffer === null ? '' : Buffer.from(bodyBuffer).toString('utf8');
    if (!text.trim()) return [{ where: 'response', path: '', message: 'response body is empty' }];
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return [{ where: 'response', path: '', message: 'response body is not valid JSON' }];
    }
    const fn = compiled(key, `response:${def.status}`, def.schema, false);
    if (!fn || fn(data)) return [];
    return errorsOf(fn.errors).map((e) => ({ where: 'response', ...e }));
  }

  /** Validates a value against a model by name. */
  function validate(schemaRef, value) {
    const name = String(schemaRef).replace(REF_BASE, '');
    const fn = compiled('$model', name, { type: 'ref', ref: name }, false);
    if (!fn) return { ok: false, errors: [{ path: '', message: `unknown model ${name}` }] };
    const ok = fn(value);
    return { ok: !!ok, errors: ok ? [] : errorsOf(fn.errors) };
  }

  return { validateRequest, validateResponse, validate };
}

// ── JSON-RPC (FR-6.8) ────────────────────────────────────────────────────────

const NO_MODELS = Object.freeze([]);
/** Per model list: { ajv, schemas, methods: WeakMap(method spec -> compiled validators) }. */
const rpcCaches = new WeakMap();

function rpcCacheFor(models) {
  const key = models && typeof models === 'object' ? models : NO_MODELS;
  let c = rpcCaches.get(key);
  if (!c) {
    c = { ajv: makeAjv(false), schemas: buildSchemas(key), methods: new WeakMap() };
    rpcCaches.set(key, c);
  }
  return c;
}

function compileRpcNode(c, node) {
  if (!node || typeof node !== 'object') return null;
  try {
    const js = toJsonSchema(node, REF_BASE);
    return c.ajv.compile({ ...js, components: { schemas: c.schemas } });
  } catch {
    return null;
  }
}

/** Compiled validators of one Designer method spec (params by name and position, result). */
function rpcMethodFns(method, models) {
  const c = rpcCacheFor(models);
  let fns = c.methods.get(method);
  if (!fns) {
    const defs = Array.isArray(method.params) ? method.params.filter((p) => p && typeof p.name === 'string') : [];
    fns = {
      defs,
      params: defs.map((p) => compileRpcNode(c, p.schema)),
      result: method.result && method.result.schema ? compileRpcNode(c, method.result.schema) : null,
    };
    c.methods.set(method, fns);
  }
  return fns;
}

const pointer = (seg) => String(seg).replace(/~/g, '~0').replace(/\//g, '~1');

/**
 * Validates JSON-RPC params (by name or by position) against a Designer method spec
 * { name, params: [{ name, required, schema }] }.
 * @param {object} method Designer method spec (T, or S for legacy calls).
 * @param {*} params The request's `params` member (undefined when absent).
 * @param {object} [ctx] { models } Designer models of the version the spec belongs to.
 * @returns {Array<{ where: 'request', path: string, message: string }>}
 */
export function validateRpcParams(method, params, ctx = {}) {
  if (!method || typeof method !== 'object') return [];
  const { defs, params: fns } = rpcMethodFns(method, ctx.models);
  const out = [];
  const check = (def, i, value, seg) => {
    const where = `/params/${pointer(seg)}`;
    if (value === undefined) {
      if (def.required) out.push({ where: 'request', path: where, message: `param "${def.name}" is required` });
      return;
    }
    const fn = fns[i];
    if (fn && !fn(value)) for (const e of errorsOf(fn.errors)) out.push({ where: 'request', path: where + e.path, message: e.message });
  };
  if (params === undefined || params === null) {
    if (params === null) out.push({ where: 'request', path: '/params', message: 'params must be an object or an array' });
    defs.forEach((def, i) => check(def, i, undefined, def.name));
    return out;
  }
  if (Array.isArray(params)) {
    defs.forEach((def, i) => check(def, i, params[i], i));
    if (params.length > defs.length) {
      out.push({ where: 'request', path: '/params', message: `expected at most ${defs.length} params, got ${params.length}` });
    }
    return out;
  }
  if (!isObj(params)) return [{ where: 'request', path: '/params', message: 'params must be an object or an array' }];
  defs.forEach((def, i) => check(def, i, Object.prototype.hasOwnProperty.call(params, def.name) ? params[def.name] : undefined, def.name));
  return out;
}

/**
 * Validates a JSON-RPC `result` against a Designer method spec { result: { schema } }.
 * @param {object} method Designer method spec.
 * @param {*} result The response's `result` member.
 * @param {object} [ctx] { models } Designer models of the version the spec belongs to.
 * @returns {Array<{ where: 'response', path: string, message: string }>}
 */
export function validateRpcResult(method, result, ctx = {}) {
  if (!method || typeof method !== 'object') return [];
  const { result: fn } = rpcMethodFns(method, ctx.models);
  if (!fn || fn(result)) return [];
  return errorsOf(fn.errors).map((e) => ({ where: 'response', path: `/result${e.path}`, message: e.message }));
}
