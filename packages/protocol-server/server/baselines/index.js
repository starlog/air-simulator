// Server baselines: named, revisioned, fully inlined simulation configs.
// Stored configs keep their YAML text (with ${VAR} placeholders); every revision records the image id
// each services[].image ref resolved to when it was saved, so Run creation can detect (and pin) drift.
import YAML from 'yaml';
import { parseConfig } from '@airsim/shared/config-schema';
import { substituteVars, applyOverlay, mergeConfigs } from '@airsim/shared/overlay';
import { HttpError } from '../errors.js';

/** Baseline names: letters, digits, '.', '_' and '-' (no '@', which separates the revision). */
export const BASELINE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** Run statuses that keep a baseline "in use". */
export const ACTIVE_RUN_STATUSES = ['pending', 'preparing', 'starting', 'running', 'degraded', 'stopping'];

const VAR_RE = /\$\$\{|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;
const EXACT_VAR_RE = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}$/;
const DUMMY = 'x';
const MAX_EXTENDS_DEPTH = 8;
const BASELINE_PREFIX = 'baseline:';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const arr = (v) => (Array.isArray(v) ? v : []);

function configInvalid(errors, extra) {
  return new HttpError(400, 'config-invalid', 'Baseline config is invalid', { errors, ...(extra || {}) });
}

/**
 * Parses "name", "name@rev" or "baseline:name[@rev]".
 * @param {string|{ name: string, revision?: number }} ref
 * @returns {{ name: string, revision: number|undefined }}
 */
export function parseBaselineRef(ref) {
  if (isObj(ref) && typeof ref.name === 'string') {
    const revision = ref.revision === undefined || ref.revision === null ? undefined : Number(ref.revision);
    if (revision !== undefined && !(Number.isInteger(revision) && revision > 0)) {
      throw new HttpError(400, 'invalid-baseline-ref', `invalid baseline revision: ${ref.revision}`);
    }
    return { name: ref.name, revision };
  }
  let s = typeof ref === 'string' ? ref.trim() : '';
  if (s.startsWith(BASELINE_PREFIX)) s = s.slice(BASELINE_PREFIX.length);
  const at = s.lastIndexOf('@');
  const name = at < 0 ? s : s.slice(0, at);
  const revText = at < 0 ? undefined : s.slice(at + 1);
  if (!BASELINE_NAME_RE.test(name)) throw new HttpError(400, 'invalid-baseline-ref', `invalid baseline reference: ${String(ref)}`);
  if (revText !== undefined && !/^[1-9][0-9]*$/.test(revText)) {
    throw new HttpError(400, 'invalid-baseline-ref', `invalid baseline revision: ${revText}`);
  }
  return { name, revision: revText === undefined ? undefined : Number(revText) };
}

/** Names of every ${VAR} reference in text (with or without default). */
export function variableNames(text) {
  const names = [];
  String(text).replace(VAR_RE, (m, name) => {
    if (m !== '$${' && !names.includes(name)) names.push(name);
    return m;
  });
  return names;
}

/** Replaces each ${VAR} with its default, or with dummy when it has none. */
function fillVars(text, dummy) {
  return String(text).replace(VAR_RE, (m, name, def) => {
    if (m === '$${') return '${';
    return def !== undefined ? def : dummy;
  });
}

/** A YAML scalar as text substitution would have produced it (e.g. "8080" -> 8080). */
function yamlScalar(s) {
  try {
    const v = YAML.parse(s);
    return v === null || typeof v !== 'object' ? v : s;
  } catch {
    return s;
  }
}

function joinPath(path, key) {
  if (typeof key === 'number') return `${path}[${key}]`;
  return path ? `${path}.${key}` : String(key);
}

/**
 * Fills ${VAR} placeholders inside a parsed tree for validation only. A string that is exactly one
 * placeholder without default becomes a dummy and is recorded as a "hole" (its type is unknown).
 */
function fillTree(node, path, keys, holes) {
  if (typeof node === 'string') {
    if (!variableNames(node).length) return node.includes('$${') ? fillVars(node, DUMMY) : node;
    const exact = EXACT_VAR_RE.exec(node);
    if (exact) {
      if (exact[2] !== undefined) return yamlScalar(exact[2]);
      holes.set(path, keys);
      return DUMMY;
    }
    return fillVars(node, DUMMY);
  }
  if (Array.isArray(node)) return node.map((v, i) => fillTree(v, joinPath(path, i), [...keys, i], holes));
  if (isObj(node)) {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      const key = variableNames(k).length ? fillVars(k, DUMMY) : k;
      out[key] = fillTree(v, joinPath(path, key), [...keys, key], holes);
    }
    return out;
  }
  return node;
}

function setAt(root, keys, value) {
  let cur = root;
  for (let i = 0; i < keys.length - 1; i++) cur = cur?.[keys[i]];
  if (cur && typeof cur === 'object') cur[keys[keys.length - 1]] = value;
}

/**
 * Validates a config tree that may still contain ${VAR} placeholders: each variable is replaced by its
 * default or a dummy value; placeholders whose dummy string fails validation are retried as a number.
 * @param {object} tree Parsed (merged) config with placeholders.
 * @returns {{ ok: boolean, errors: Array<{ path: string, message: string }> }}
 */
export function validateTemplate(tree) {
  const holes = new Map();
  const filled = fillTree(tree, '', [], holes);
  let res = parseConfig(filled);
  if (!res.ok && holes.size) {
    const retry = res.errors.filter((e) => holes.has(e.path));
    if (retry.length) {
      for (const e of retry) setAt(filled, holes.get(e.path), 1);
      res = parseConfig(filled);
    }
  }
  return { ok: res.ok, errors: res.errors };
}

/**
 * Lists local file references that a stored (fully inlined) config must not contain.
 * @param {object} tree Parsed config.
 * @returns {Array<{ path: string, message: string }>}
 */
export function localReferenceErrors(tree) {
  const errors = [];
  if (!isObj(tree)) return errors;
  const inline = 'local file references are not allowed in a baseline; inline the content (airsim baseline push does this)';
  if (tree.compatFile !== undefined) errors.push({ path: 'compatFile', message: `compatFile: ${inline}` });
  if (tree.envFile !== undefined) errors.push({ path: 'envFile', message: `envFile: ${inline}` });
  if (tree.extends !== undefined) {
    const refs = Array.isArray(tree.extends) ? tree.extends : [tree.extends];
    refs.forEach((r, i) => {
      if (typeof r !== 'string' || !r.startsWith(BASELINE_PREFIX)) {
        const path = Array.isArray(tree.extends) ? `extends[${i}]` : 'extends';
        errors.push({ path, message: `local extends ${JSON.stringify(r)} is not allowed in a baseline; only "baseline:<name>[@rev]" may be extended` });
      }
    });
  }
  arr(tree.services).forEach((s, i) => {
    if (!isObj(s)) return;
    const base = `services[${i}]`;
    if (s.compatFile !== undefined) errors.push({ path: `${base}.compatFile`, message: `compatFile: ${inline}` });
    if (s.envFile !== undefined) errors.push({ path: `${base}.envFile`, message: `envFile: ${inline}` });
    arr(s.files).forEach((f, k) => {
      if (isObj(f) && f.from !== undefined) errors.push({ path: `${base}.files[${k}].from`, message: `files[].from: ${inline}` });
    });
  });
  return errors;
}

function extendsRefs(tree) {
  if (!isObj(tree) || tree.extends === undefined) return [];
  return Array.isArray(tree.extends) ? tree.extends : [tree.extends];
}

function toItem(doc) {
  return {
    name: doc._id,
    description: doc.description ?? '',
    maintainers: doc.maintainers ?? [],
    latestRevision: doc.latestRevision ?? 0,
    createdBy: doc.createdBy ?? null,
    createdAt: doc.createdAt ?? null,
    updatedAt: doc.updatedAt ?? null,
  };
}

/**
 * Line diff of two texts using a small LCS table.
 * @param {string} a Old text.
 * @param {string} b New text.
 * @returns {Array<{ op: ' '|'+'|'-', text: string }>}
 */
export function diffLines(a, b) {
  const x = String(a ?? '').split('\n');
  const y = String(b ?? '').split('\n');
  if (x.length && x[x.length - 1] === '') x.pop();
  if (y.length && y[y.length - 1] === '') y.pop();
  let pre = 0;
  while (pre < x.length && pre < y.length && x[pre] === y[pre]) pre++;
  let suf = 0;
  while (suf < x.length - pre && suf < y.length - pre && x[x.length - 1 - suf] === y[y.length - 1 - suf]) suf++;
  const xm = x.slice(pre, x.length - suf);
  const ym = y.slice(pre, y.length - suf);
  const n = xm.length;
  const m = ym.length;
  const w = m + 1;
  const t = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      t[i * w + j] = xm[i] === ym[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
    }
  }
  const lines = x.slice(0, pre).map((text) => ({ op: ' ', text }));
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (xm[i] === ym[j]) {
      lines.push({ op: ' ', text: xm[i] });
      i++;
      j++;
    } else if (t[(i + 1) * w + j] >= t[i * w + j + 1]) {
      lines.push({ op: '-', text: xm[i++] });
    } else {
      lines.push({ op: '+', text: ym[j++] });
    }
  }
  while (i < n) lines.push({ op: '-', text: xm[i++] });
  while (j < m) lines.push({ op: '+', text: ym[j++] });
  for (const text of x.slice(x.length - suf)) lines.push({ op: ' ', text });
  return lines;
}

function normEmail(e) {
  return String(e ?? '').trim().toLowerCase();
}

/**
 * Creates the baselines service.
 * @param {object} ctx Application context (team, docker, store, config, log).
 * @returns {object} { resolveRunConfig, parseRef, list, get, create, save, update, remove, canMaintain, inUseBy, prepareConfig }
 */
export function createBaselines(ctx) {
  function team() {
    const b = ctx.team?.baselines;
    if (!b) throw new HttpError(503, 'unavailable', 'team store is not available');
    return b;
  }

  async function loadDoc(name) {
    const doc = await team().get(name);
    if (!doc) throw new HttpError(404, 'baseline-not-found', `baseline not found: ${name}`);
    return doc;
  }

  async function loadRevision(name, revision) {
    const rev = await team().getRevision(name, revision);
    if (!rev) {
      throw new HttpError(404, 'baseline-not-found', `baseline not found: ${name}${revision !== undefined ? `@${revision}` : ''}`);
    }
    return rev;
  }

  /** Current image id of a ref via docker image inspect (null when missing). */
  async function imageId(ref) {
    if (typeof ctx.docker?.imageInspect !== 'function') return undefined;
    const info = await ctx.docker.imageInspect(ref);
    return info?.Id ?? info?.id ?? null;
  }

  /** Parses stored YAML text without substituting variables (raw tree, placeholders kept). */
  function parseRaw(text) {
    try {
      return YAML.parse(text);
    } catch {
      // Placeholders can break YAML in flow context: retry with defaults/dummy values.
      try {
        return YAML.parse(fillVars(text, DUMMY));
      } catch (err) {
        throw configInvalid([{ path: '', message: `YAML parse error: ${err.message}` }]);
      }
    }
  }

  /**
   * Merges "extends: baseline:<name>[@rev]" parents of a raw tree (placeholders kept; used on save).
   * @returns {Promise<{ tree: object, errors: object[] }>}
   */
  async function mergeRawParents(tree, seen, depth) {
    const refs = extendsRefs(tree);
    if (!refs.length) return { tree, errors: [] };
    const errors = [];
    if (depth >= MAX_EXTENDS_DEPTH) return { tree, errors: [{ path: 'extends', message: 'baseline extends chain is too deep' }] };
    let base = {};
    for (const r of refs) {
      if (typeof r !== 'string' || !r.startsWith(BASELINE_PREFIX)) continue; // reported by localReferenceErrors
      let ref;
      try {
        ref = parseBaselineRef(r);
      } catch (err) {
        errors.push({ path: 'extends', message: err.message });
        continue;
      }
      if (seen.includes(ref.name)) {
        errors.push({ path: 'extends', message: `baseline extends cycle: ${[...seen, ref.name].join(' -> ')}` });
        continue;
      }
      const rev = await team().getRevision(ref.name, ref.revision);
      if (!rev) {
        errors.push({ path: 'extends', message: `baseline not found: ${r.slice(BASELINE_PREFIX.length)}` });
        continue;
      }
      const parent = await mergeRawParents(parseRaw(rev.config), [...seen, ref.name], depth + 1);
      errors.push(...parent.errors);
      base = mergeConfigs(base, parent.tree);
    }
    return { tree: mergeConfigs(base, tree), errors };
  }

  /**
   * Prepares a config for storage: keeps (or produces) the YAML text, rejects local references,
   * validates with ${VAR} placeholders intact and records image ids of concrete image refs.
   * @param {unknown} input YAML text or config object.
   * @param {{ name?: string }} [opts] Baseline being saved (extends cycle detection).
   * @returns {Promise<{ text: string, imageIds: Record<string, string> }>}
   */
  async function prepareConfig(input, { name } = {}) {
    let text;
    if (typeof input === 'string') text = input;
    else if (isObj(input)) text = YAML.stringify(input);
    else throw configInvalid([{ path: 'config', message: 'config is required (YAML text or object)' }]);
    if (!text.trim()) throw configInvalid([{ path: 'config', message: 'config is required (YAML text or object)' }]);

    const tree = parseRaw(text);
    if (!isObj(tree)) throw configInvalid([{ path: '', message: 'config must be a mapping' }]);
    const localErrors = localReferenceErrors(tree);
    if (localErrors.length) throw configInvalid(localErrors);

    const merged = await mergeRawParents(tree, name ? [name] : [], 0);
    if (merged.errors.length) throw configInvalid(merged.errors);
    const res = validateTemplate(merged.tree);
    if (!res.ok) throw configInvalid(res.errors);

    const imageIds = {};
    for (const s of arr(merged.tree.services)) {
      if (!isObj(s) || s.virtual === true || typeof s.image !== 'string' || !s.image) continue;
      if (variableNames(s.image).length || s.image in imageIds) continue;
      let id;
      try {
        id = await imageId(s.image);
      } catch (err) {
        ctx.log?.warn?.({ err: err.message, ref: s.image }, 'baseline image inspect failed');
        id = null;
      }
      if (id) imageIds[s.image] = id;
    }
    return { text, imageIds };
  }

  /** Is the user an admin or a maintainer of the baseline? */
  function canMaintain(user, doc) {
    if (!user) return false;
    if (user.role === 'admin') return true;
    const email = normEmail(user.email);
    return !!email && (doc?.maintainers || []).some((m) => normEmail(m) === email);
  }

  async function list() {
    const docs = await team().list();
    return docs.map(toItem);
  }

  /** GET view of a revision (latest when the ref has no revision). */
  async function get(ref) {
    const { name, revision } = parseBaselineRef(ref);
    const doc = await loadDoc(name);
    const rev = await loadRevision(name, revision);
    return {
      name,
      description: doc.description ?? '',
      maintainers: doc.maintainers ?? [],
      revision: rev.revision,
      latestRevision: doc.latestRevision ?? rev.revision,
      config: rev.config,
      note: rev.note ?? '',
      author: rev.author ?? null,
      createdAt: rev.createdAt ?? null,
      imageIds: rev.imageIds ?? {},
    };
  }

  /** Revision list (oldest first) without config bodies. */
  async function listRevisions(name) {
    const doc = await loadDoc(name);
    const out = [];
    for (let r = 1; r <= (doc.latestRevision ?? 0); r++) {
      const rev = await team().getRevision(name, r);
      if (rev) out.push({ revision: rev.revision, note: rev.note ?? '', author: rev.author ?? null, createdAt: rev.createdAt ?? null });
    }
    return { doc, items: out };
  }

  /** Line diff between two revisions' stored texts; `transform` maps each text first (secret masking). */
  async function diff(name, from, to, transform) {
    const doc = await loadDoc(name);
    const parse = (v, label) => {
      const n = Number(v);
      if (v === undefined || v === '' || !Number.isInteger(n) || n < 1) {
        throw new HttpError(400, 'invalid-request', `${label} must be a positive revision number`);
      }
      return n;
    };
    const f = parse(from, 'from');
    const t = parse(to, 'to');
    const a = await loadRevision(name, f);
    const b = await loadRevision(name, t);
    const fn = transform || ((x) => x);
    return { doc, result: { from: f, to: t, lines: diffLines(fn(a.config), fn(b.config)) } };
  }

  async function create({ name, description, config, note } = {}, user = {}) {
    if (typeof name !== 'string' || !BASELINE_NAME_RE.test(name)) {
      throw new HttpError(400, 'invalid-baseline-name', 'name must match ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$');
    }
    if (description !== undefined && typeof description !== 'string') throw new HttpError(400, 'invalid-request', 'description must be a string');
    if (note !== undefined && typeof note !== 'string') throw new HttpError(400, 'invalid-request', 'note must be a string');
    if (await team().get(name)) throw new HttpError(409, 'baseline-exists', `baseline already exists: ${name}`);
    const prepared = await prepareConfig(config, { name });
    const email = normEmail(user.email);
    try {
      await team().create({ name, description: description ?? '', maintainers: email ? [email] : [], createdBy: email || user.id || null });
    } catch (err) {
      if (err?.code === 11000) throw new HttpError(409, 'baseline-exists', `baseline already exists: ${name}`);
      throw err;
    }
    const { revision } = await team().addRevision(name, {
      config: prepared.text,
      note: note ?? '',
      author: email || user.id || null,
      imageIds: prepared.imageIds,
    });
    return { name, revision };
  }

  async function save(name, { config, note } = {}, user = {}) {
    if (note !== undefined && typeof note !== 'string') throw new HttpError(400, 'invalid-request', 'note must be a string');
    await loadDoc(name);
    const prepared = await prepareConfig(config, { name });
    const { revision } = await team().addRevision(name, {
      config: prepared.text,
      note: note ?? '',
      author: normEmail(user.email) || user.id || null,
      imageIds: prepared.imageIds,
    });
    return { name, revision };
  }

  async function update(name, { description, maintainers } = {}) {
    const patch = {};
    if (description !== undefined) {
      if (typeof description !== 'string') throw new HttpError(400, 'invalid-request', 'description must be a string');
      patch.description = description;
    }
    if (maintainers !== undefined) {
      if (!Array.isArray(maintainers) || maintainers.some((m) => typeof m !== 'string' || !m.trim())) {
        throw new HttpError(400, 'invalid-request', 'maintainers must be an array of e-mail addresses');
      }
      patch.maintainers = [...new Set(maintainers.map(normEmail))];
    }
    const doc = await team().update(name, patch);
    if (!doc) throw new HttpError(404, 'baseline-not-found', `baseline not found: ${name}`);
    return toItem(doc);
  }

  /** Ids of active runs created from the baseline. */
  async function inUseBy(name) {
    const runs = ctx.store?.runs;
    if (typeof runs?.list !== 'function') return [];
    const ids = [];
    let cursor;
    for (let page = 0; page < 100; page++) {
      const res = await runs.list({ status: ACTIVE_RUN_STATUSES, limit: 1000, cursor });
      const items = Array.isArray(res) ? res : res?.items || [];
      for (const r of items) if (r?.baseline?.name === name) ids.push(r._id ?? r.id);
      cursor = Array.isArray(res) ? null : res?.nextCursor;
      if (!cursor) break;
    }
    return ids;
  }

  async function remove(name) {
    await loadDoc(name);
    const runs = await inUseBy(name);
    if (runs.length) throw new HttpError(409, 'baseline-in-use', `baseline ${name} is used by active runs`, { runs });
    const ok = await team().delete(name);
    if (!ok) throw new HttpError(404, 'baseline-not-found', `baseline not found: ${name}`);
  }

  /**
   * Loads a revision with variables substituted and baseline parents merged.
   * @returns {Promise<{ tree: object, imageIds: Record<string,string>, revision: number }>}
   */
  async function loadResolved(name, revision, vars, missing, seen) {
    if (seen.includes(name)) throw configInvalid([{ path: 'extends', message: `baseline extends cycle: ${[...seen, name].join(' -> ')}` }]);
    if (seen.length >= MAX_EXTENDS_DEPTH) throw configInvalid([{ path: 'extends', message: 'baseline extends chain is too deep' }]);
    if (!seen.length) await loadDoc(name);
    const rev = await loadRevision(name, revision);
    const sub = substituteVars(rev.config, vars);
    for (const n of sub.missing) if (!missing.includes(n)) missing.push(n);
    let tree;
    try {
      tree = YAML.parse(sub.text);
    } catch (err) {
      throw configInvalid([{ path: '', message: `YAML parse error: ${err.message}` }]);
    }
    if (!isObj(tree)) throw configInvalid([{ path: '', message: 'config must be a mapping' }]);
    const localErrors = localReferenceErrors(tree);
    if (localErrors.length) throw configInvalid(localErrors);
    let imageIds = { ...(rev.imageIds || {}) };
    const refs = extendsRefs(tree);
    if (refs.length) {
      let base = {};
      let parentIds = {};
      for (const r of refs) {
        const p = parseBaselineRef(r);
        const parent = await loadResolved(p.name, p.revision, vars, missing, [...seen, name]);
        base = mergeConfigs(base, parent.tree);
        parentIds = { ...parentIds, ...parent.imageIds };
      }
      tree = mergeConfigs(base, tree);
      imageIds = { ...parentIds, ...imageIds };
    }
    return { tree, imageIds, revision: rev.revision };
  }

  return {
    parseRef: parseBaselineRef,
    prepareConfig,
    canMaintain,
    list,
    get,
    listRevisions,
    diff,
    create,
    save,
    update,
    remove,
    inUseBy,

    /**
     * Resolves a baseline (plus --set values and overlay) to a validated Run config.
     * @param {{ ref: string, set?: Record<string, string>, overlay?: object, pin?: boolean }} opts
     * @returns {Promise<{ config: object, baseline: { name: string, revision: number }, warnings: object[] }>}
     */
    async resolveRunConfig({ ref, set, overlay, pin } = {}) {
      const { name, revision } = parseBaselineRef(ref);
      if (set !== undefined && set !== null && !isObj(set)) throw configInvalid([{ path: 'set', message: 'set must be an object of variable values' }]);
      const vars = {};
      for (const [k, v] of Object.entries(set || {})) {
        if (v !== undefined && v !== null) vars[k] = typeof v === 'object' ? JSON.stringify(v) : String(v);
      }
      const missing = [];
      const resolved = await loadResolved(name, revision, vars, missing, []);
      if (missing.length) {
        throw configInvalid(
          missing.map((n) => ({ path: '', message: `undefined variable "${n}" (set it with --set ${n}=<value> or use \${${n}:-default})` })),
          { missing },
        );
      }

      let tree = resolved.tree;
      delete tree.extends;
      const warnings = [];
      let overlayRecord = null;
      if (overlay !== undefined && overlay !== null) {
        if (!isObj(overlay)) throw configInvalid([{ path: 'overlay', message: 'overlay must be an object' }]);
        const opts = {
          images: isObj(overlay.images) ? overlay.images : {},
          virtual: Array.isArray(overlay.virtual) ? overlay.virtual : [],
          only: Array.isArray(overlay.only) ? overlay.only : null,
          declare: Array.isArray(overlay.declare) ? overlay.declare : [],
        };
        const ov = applyOverlay(tree, opts);
        if (ov.errors?.length) throw configInvalid(ov.errors.map((e) => ({ ...e, path: e.path ? `overlay.${e.path}` : 'overlay' })));
        tree = ov.config;
        overlayRecord = ov.overlay;
        for (const w of ov.overlay.warnings || []) warnings.push({ code: 'overlay', message: String(w) });
      }

      // Image drift: compare the recorded image id of each baseline ref with what it resolves to now.
      const overridden = new Set(Object.keys(overlayRecord?.images || {}));
      const current = new Map();
      const warned = new Set();
      for (const s of arr(tree.services)) {
        if (!isObj(s) || s.virtual === true || typeof s.image !== 'string' || overridden.has(s.id)) continue;
        const recordedId = resolved.imageIds[s.image];
        if (!recordedId) continue;
        const ref = s.image;
        if (!current.has(ref)) {
          let id;
          try {
            id = await imageId(ref);
          } catch (err) {
            ctx.log?.warn?.({ err: err.message, ref }, 'baseline image inspect failed');
            id = undefined;
          }
          current.set(ref, id);
        }
        const currentId = current.get(ref);
        if (currentId === recordedId) continue;
        if (currentId !== undefined && !warned.has(ref)) {
          warned.add(ref);
          const now = currentId ? `now resolves to ${currentId}` : 'is no longer available';
          warnings.push({
            code: 'baseline-image-drift',
            message: `image ${ref} ${now} (baseline ${name}@${resolved.revision} recorded ${recordedId}); ${pin ? 'using the recorded image id (pin)' : 'using the current image'}`,
            ref,
            recordedId,
            currentId: currentId ?? null,
          });
        }
        if (pin) s.image = recordedId;
      }

      const res = parseConfig(tree);
      if (!res.ok) throw configInvalid(res.errors);
      const config = res.config;
      if (overlayRecord) config.overlay = overlayRecord;
      return { config, baseline: { name, revision: resolved.revision }, warnings };
    },
  };
}
