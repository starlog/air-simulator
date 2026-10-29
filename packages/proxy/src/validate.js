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
