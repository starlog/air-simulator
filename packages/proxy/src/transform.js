// Shape transform between the S and T schemas of a protocol (PRD FR-5-H).
//
// transformValue() fits a value produced against one version's schema to the Designer schema node of
// the other version and records one entry per field: { path, action, from?, to? } with action
// copied | removed | filled | coerced | failed. Failed fields keep their original value; fillFailed()
// replaces them with target samples (used when simulation.strictTransform is false).
import { sampleValue } from 'protocol-designer/wire';

const MAX_DEPTH = 64;
const NUMERIC_KEYS = ['amount', 'value'];
const IDENT_RE = /^[A-Za-z_$][\w$-]*$/;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));

/** Models as the [{ name, schema }] list protocol-designer expects (accepts a { name: schema } map too). */
function modelList(models) {
  if (Array.isArray(models)) return models;
  if (isPlainObject(models)) return Object.entries(models).map(([name, schema]) => ({ name, schema }));
  return [];
}

/** Appends a property name to a dotted JSON path ('a' + 'b' -> 'a.b'; odd names use ["name"]). */
export function joinPath(base, key) {
  const k = String(key);
  if (!IDENT_RE.test(k)) return `${base}[${JSON.stringify(k)}]`;
  return base ? `${base}.${k}` : k;
}

const indexPath = (base, i) => `${base}[${i}]`;

/** Parses a dotted JSON path into segments: strings (property names) and numbers (array indices). */
export function parsePath(path) {
  const out = [];
  const s = String(path || '');
  let i = 0;
  while (i < s.length) {
    if (s[i] === '.') {
      i++;
      continue;
    }
    if (s[i] === '[') {
      const end = s.indexOf(']', i);
      if (s[i + 1] === '"') {
        // JSON-quoted name: find the closing quote that is followed by ']'.
        let j = i + 2;
        while (j < s.length && !(s[j] === '"' && s[j - 1] !== '\\' && s[j + 1] === ']')) j++;
        out.push(JSON.parse(s.slice(i + 1, j + 1)));
        i = j + 2;
      } else {
        const inner = s.slice(i + 1, end < 0 ? s.length : end);
        out.push(/^\d+$/.test(inner) ? Number(inner) : inner);
        i = end < 0 ? s.length : end + 1;
      }
      continue;
    }
    let j = i;
    while (j < s.length && s[j] !== '.' && s[j] !== '[') j++;
    out.push(s.slice(i, j));
    i = j;
  }
  return out;
}

/** Follows `ref` nodes through the models (ref -> ref chains are cycle guarded). */
function resolveNode(node, models) {
  let cur = node;
  let nullable = false;
  const seen = new Set();
  while (cur && cur.type === 'ref') {
    if (cur.nullable) nullable = true;
    if (seen.has(cur.ref)) return { node: null, nullable, unresolved: true };
    seen.add(cur.ref);
    const model = models.find((m) => m.name === cur.ref);
    if (!model) return { node: null, nullable, unresolved: true };
    cur = model.schema;
  }
  return { node: cur || null, nullable: nullable || Boolean(cur?.nullable), unresolved: false };
}

/** The enum values of a primitive node in their JSON types (Designer stores integer enums as text). */
function enumValues(node) {
  if (!Array.isArray(node.enum) || !node.enum.length) return null;
  if (node.type === 'string') return node.enum.map(String);
  return node.enum.map((v) => {
    if (typeof v !== 'string') return v;
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  });
}

const roundHalfAwayFromZero = (n) => Math.sign(n) * Math.round(Math.abs(n)) || 0;

function parseNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v !== 'string' || v.trim() === '') return undefined;
  const n = Number(v.trim());
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Converts a scalar to a primitive target type.
 * Returns { ok: true, value, changed } or { ok: false }.
 */
function convertScalar(v, type) {
  switch (type) {
    case 'string':
      if (typeof v === 'string') return { ok: true, value: v, changed: false };
      if (typeof v === 'number' || typeof v === 'boolean') return { ok: true, value: String(v), changed: true };
      return { ok: false };
    case 'number':
      if (typeof v === 'number') return Number.isFinite(v) ? { ok: true, value: v, changed: false } : { ok: false };
      if (typeof v === 'string') {
        const n = parseNumber(v);
        return n === undefined ? { ok: false } : { ok: true, value: n, changed: true };
      }
      return { ok: false };
    case 'integer': {
      if (typeof v !== 'number' && typeof v !== 'string') return { ok: false };
      const n = parseNumber(v);
      if (n === undefined) return { ok: false };
      const r = roundHalfAwayFromZero(n);
      return { ok: true, value: r, changed: typeof v === 'string' || r !== v };
    }
    case 'boolean':
      if (typeof v === 'boolean') return { ok: true, value: v, changed: false };
      if (typeof v === 'string') {
        const t = v.trim().toLowerCase();
        if (t === 'true') return { ok: true, value: true, changed: true };
        if (t === 'false') return { ok: true, value: false, changed: true };
      }
      return { ok: false };
    default:
      return { ok: true, value: v, changed: false };
  }
}

const PRIMITIVE_TYPES = new Set(['string', 'number', 'integer', 'boolean']);

/** The single numeric `amount` / `value` member of an object, or undefined. */
function numericMember(obj) {
  const hits = NUMERIC_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(obj, k) && parseNumber(obj[k]) !== undefined);
  return hits.length === 1 ? parseNumber(obj[hits[0]]) : undefined;
}

/** The single `amount` / `value` property of a target object node, or null. */
function numericProperty(node) {
  const hits = (node.properties || []).filter((p) => p.name && NUMERIC_KEYS.includes(p.name));
  return hits.length === 1 ? hits[0] : null;
}

/** enumMap lookup: exact path, then indices as '[]', then indices dropped ('items[0].status' -> 'items[].status' -> 'items.status'). */
function enumMapLookup(enumMap, path, value) {
  if (!isPlainObject(enumMap)) return undefined;
  const keys = [path, path.replace(/\[\d+\]/g, '[]'), path.replace(/\[\d+\]/g, '')];
  for (const key of keys) {
    const map = enumMap[key];
    if (isPlainObject(map) && Object.prototype.hasOwnProperty.call(map, String(value))) return map[String(value)];
  }
  return undefined;
}

function typedEnumValue(raw, node) {
  if (node.type === 'string') return String(raw);
  const c = convertScalar(raw, node.type);
  return c.ok ? c.value : raw;
}

class Walker {
  constructor({ models, enumMap }) {
    this.models = modelList(models);
    this.enumMap = enumMap || {};
    this.entries = [];
  }

  record(entry) {
    this.entries.push(entry);
  }

  sample(node, name) {
    return sampleValue(node, this.models, name || '');
  }

  /**
   * Returns the transformed value (failed fields keep the original value). A fully copied subtree below the
   * root collapses into one 'copied' entry at its path, so large unchanged objects and arrays stay compact.
   */
  walk(value, node, path, name, depth) {
    const start = this.entries.length;
    const out = this.walkNode(value, node, path, name, depth);
    if (path !== '' && this.entries.length - start > 1 && this.entries.slice(start).every((e) => e.action === 'copied')) {
      this.entries.length = start;
      this.record({ path, action: 'copied' });
    }
    return out;
  }

  walkNode(value, node, path, name, depth) {
    if (depth > MAX_DEPTH) {
      this.record({ path, action: 'copied' });
      return value;
    }
    const { node: target, nullable, unresolved } = resolveNode(node, this.models);
    // Unknown target (no schema, 'any', unresolvable or cyclic ref): keep the value as it is.
    if (unresolved || !target || !target.type || target.type === 'any') {
      this.record({ path, action: 'copied' });
      return value;
    }
    if (value === null) {
      if (nullable || target.type === 'null') {
        this.record({ path, action: 'copied' });
        return value;
      }
      this.record({ path, action: 'failed', from: null });
      return value;
    }
    if (target.type === 'object') return this.walkObject(value, target, path, name, depth);
    if (target.type === 'array') return this.walkArray(value, target, path, name, depth);
    if (PRIMITIVE_TYPES.has(target.type)) return this.walkPrimitive(value, target, path);
    this.record({ path, action: 'copied' });
    return value;
  }

  walkObject(value, node, path, name, depth) {
    const props = (node.properties || []).filter((p) => p.name);
    if (Array.isArray(value)) {
      this.record({ path, action: 'failed', from: value });
      return value;
    }
    if (!isPlainObject(value)) {
      // primitive -> object: the target's single amount/value field takes the number, other fields come from the sample.
      const prop = numericProperty(node);
      const n = parseNumber(value);
      if (!prop || n === undefined) {
        this.record({ path, action: 'failed', from: value });
        return value;
      }
      const inner = new Walker({ models: this.models, enumMap: this.enumMap });
      const converted = inner.walk(n, prop.schema, joinPath(path, prop.name), prop.name, depth + 1);
      if (inner.entries.some((e) => e.action === 'failed')) {
        this.record({ path, action: 'failed', from: value });
        return value;
      }
      const sample = this.sample(node, name);
      const out = isPlainObject(sample) ? sample : {};
      out[prop.name] = converted;
      this.record({ path, action: 'coerced', from: value, to: clone(out) });
      return out;
    }
    // Free-form object (no declared properties): nothing to fit against.
    if (!props.length) {
      this.record({ path, action: 'copied' });
      return clone(value);
    }
    const byName = new Map(props.map((p) => [p.name, p]));
    const out = {};
    for (const [key, v] of Object.entries(value)) {
      const p = byName.get(key);
      const childPath = joinPath(path, key);
      if (!p) {
        this.record({ path: childPath, action: 'removed', from: v });
        continue;
      }
      if (v === undefined) continue;
      out[key] = this.walk(v, p.schema, childPath, key, depth + 1);
    }
    for (const p of props) {
      if (!p.required || (Object.prototype.hasOwnProperty.call(value, p.name) && value[p.name] !== undefined)) continue;
      const filled = this.sample(p.schema, p.name);
      out[p.name] = filled;
      this.record({ path: joinPath(path, p.name), action: 'filled', to: clone(filled) });
    }
    // Keep the target's property order, then anything left (none: unknown keys were removed).
    const ordered = {};
    for (const p of props) if (Object.prototype.hasOwnProperty.call(out, p.name)) ordered[p.name] = out[p.name];
    return ordered;
  }

  walkArray(value, node, path, name, depth) {
    if (!Array.isArray(value)) {
      this.record({ path, action: 'failed', from: value });
      return value;
    }
    if (!value.length) {
      this.record({ path, action: 'copied' });
      return [];
    }
    const itemName = String(name || '').replace(/s$/, '');
    return value.map((v, i) => this.walk(v, node.items, indexPath(path, i), itemName, depth + 1));
  }

  walkPrimitive(value, node, path) {
    let result;
    let changed = false;
    if (Array.isArray(value)) {
      this.record({ path, action: 'failed', from: value });
      return value;
    }
    if (isPlainObject(value)) {
      // object -> primitive: a single numeric amount/value member becomes the value.
      const n = numericMember(value);
      const c = n === undefined || node.type === 'boolean' ? { ok: false } : convertScalar(n, node.type);
      if (!c.ok) {
        this.record({ path, action: 'failed', from: value });
        return value;
      }
      result = c.value;
      changed = true;
    } else {
      const c = convertScalar(value, node.type);
      if (!c.ok) {
        this.record({ path, action: 'failed', from: value });
        return value;
      }
      result = c.value;
      changed = c.changed;
    }
    const allowed = enumValues(node);
    if (allowed && !allowed.includes(result)) {
      const mapped = enumMapLookup(this.enumMap, path, result);
      if (mapped !== undefined) {
        this.record({ path, action: 'coerced', from: value, to: typedEnumValue(mapped, node) });
        return typedEnumValue(mapped, node);
      }
      const fallback = allowed[0];
      this.record({ path, action: 'coerced', from: value, to: fallback, warning: 'enum-fallback' });
      return fallback;
    }
    if (changed) this.record({ path, action: 'coerced', from: value, to: result });
    else this.record({ path, action: 'copied' });
    return result;
  }
}

/**
 * Fits `value` to the Designer schema node `targetSchema`.
 * ctx: { models: [{ name, schema }] (or { name: schema }), sourceSchema? (informational), enumMap?: { "<path>": { from: to } },
 *        samplePath?: name hint for root-level samples (e.g. the message name) }.
 * Returns { value, transform: [{ path, action, from?, to?, warning? }], failed }.
 */
export function transformValue(value, targetSchema, { models = [], sourceSchema, enumMap = {}, samplePath = '' } = {}) {
  void sourceSchema;
  const walker = new Walker({ models, enumMap });
  let out;
  if (value === undefined) {
    // Nothing to fit: a missing payload becomes the target sample.
    out = targetSchema ? walker.sample(targetSchema, samplePath) : undefined;
    if (out !== undefined) walker.record({ path: '', action: 'filled', to: clone(out) });
  } else {
    out = walker.walk(clone(value), targetSchema, '', samplePath, 0);
  }
  const transform = walker.entries;
  return { value: out, transform, failed: transform.some((e) => e.action === 'failed') };
}

/**
 * Transforms a WebSocket message payload from one Designer message spec ({ name, payload }) to another.
 * A missing target spec or payload schema leaves the payload untouched.
 */
export function transformMessage(payload, fromMessageSpec, toMessageSpec, ctx = {}) {
  if (!toMessageSpec || !toMessageSpec.payload) return { value: payload, transform: [], failed: false };
  return transformValue(payload, toMessageSpec.payload, {
    ...ctx,
    sourceSchema: ctx.sourceSchema ?? fromMessageSpec?.payload,
    samplePath: ctx.samplePath ?? toMessageSpec.name ?? '',
  });
}

/** The schema node at `path` below `root` (refs resolved), with the name of the last property for sample hints. */
function nodeAt(root, path, models) {
  let node = root;
  let name = '';
  for (const seg of parsePath(path)) {
    const { node: resolved } = resolveNode(node, models);
    if (!resolved) return { node: null, name };
    if (typeof seg === 'number' || resolved.type === 'array') {
      if (resolved.type !== 'array') return { node: null, name };
      node = resolved.items;
      name = name.replace(/s$/, '');
      continue;
    }
    if (resolved.type !== 'object') return { node: null, name };
    const prop = (resolved.properties || []).find((p) => p.name === seg);
    if (!prop) return { node: null, name };
    node = prop.schema;
    name = seg;
  }
  return { node, name };
}

/**
 * Replaces every failed field of a transformed value with the target sample of that field.
 * Pure: returns a new value and leaves the inputs untouched.
 */
export function fillFailed(value, transform, targetSchema, models = []) {
  const list = modelList(models);
  let out = clone(value);
  for (const entry of transform || []) {
    if (entry.action !== 'failed') continue;
    const { node, name } = nodeAt(targetSchema, entry.path, list);
    const sample = node ? sampleValue(node, list, name) : null;
    const segs = parsePath(entry.path);
    if (!segs.length) {
      out = sample;
      continue;
    }
    let cur = out;
    for (let i = 0; i < segs.length - 1; i++) {
      if (cur === null || typeof cur !== 'object') break;
      if (cur[segs[i]] === null || typeof cur[segs[i]] !== 'object') cur[segs[i]] = typeof segs[i + 1] === 'number' ? [] : {};
      cur = cur[segs[i]];
    }
    if (cur !== null && typeof cur === 'object') cur[segs[segs.length - 1]] = sample;
  }
  return out;
}
