// Config variable substitution, inheritance merge and CLI overlays.

const PLAIN_PROTOCOLS = new Set(['http', 'tcp']);

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const clone = (v) => (v === undefined ? v : structuredClone(v));
const isDesigner = (s) => !!s && typeof s.protocol === 'string' && !PLAIN_PROTOCOLS.has(s.protocol);

/**
 * Substitutes ${VAR} / ${VAR:-default} references in text. "$${" yields a literal "${".
 * @param {string} text Source text.
 * @param {Record<string, string | undefined>} vars Variable values.
 * @returns {{ text: string, missing: string[] }} Substituted text and names of unresolved variables.
 */
export function substituteVars(text, vars = {}) {
  const missing = [];
  const out = String(text).replace(/\$\$\{|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (m, name, def) => {
    if (m === '$${') return '${';
    const v = vars[name];
    if (v !== undefined && v !== null && v !== '') return String(v);
    if (def !== undefined) return def;
    if (!missing.includes(name)) missing.push(name);
    return '';
  });
  return { text: out, missing };
}

function deepMerge(a, b) {
  if (isObj(a) && isObj(b)) {
    const out = { ...a };
    for (const k of Object.keys(b)) out[k] = k in a ? deepMerge(a[k], b[k]) : clone(b[k]);
    return out;
  }
  return clone(b);
}

function mergeKeyed(baseList, childList, keyFn, { removable = false, merge = true } = {}) {
  const out = (baseList || []).map(clone);
  for (const item of childList || []) {
    const key = keyFn(item);
    const idx = out.findIndex((x) => keyFn(x) === key);
    if (removable && item.remove === true) {
      if (idx >= 0) out.splice(idx, 1);
      continue;
    }
    if (idx >= 0) out[idx] = merge ? deepMerge(out[idx], item) : clone(item);
    else out.push(clone(item));
  }
  return out;
}

/**
 * Deep-merges a child config onto a base config (child wins; arrays replaced,
 * except services by id, protocols by ref and compat by serverName/protocol/releaseRange).
 * @param {object} base
 * @param {object} child
 * @returns {object} New merged config.
 */
export function mergeConfigs(base, child) {
  base = base || {};
  child = child || {};
  const result = deepMerge(
    Object.fromEntries(Object.entries(base).filter(([k]) => !['services', 'protocols', 'compat'].includes(k))),
    Object.fromEntries(Object.entries(child).filter(([k]) => !['services', 'protocols', 'compat'].includes(k))),
  );
  delete result.extends;
  if (base.services || child.services) {
    result.services = mergeKeyed(base.services, child.services, (s) => s.id, { removable: true });
  }
  if (base.protocols || child.protocols) {
    result.protocols = mergeKeyed(base.protocols, child.protocols, (p) => p.ref, { merge: false });
  }
  if (base.compat || child.compat) {
    result.compat = mergeKeyed(
      base.compat,
      child.compat,
      (c) => `${c.serverName}\u0000${c.protocol}\u0000${c.releaseRange}`,
    );
  }
  return result;
}

/**
 * Applies a CLI/API overlay to a config.
 * @param {object} config Parsed config.
 * @param {{ images?: Record<string,string>, virtual?: string[], only?: string[]|null,
 *   declare?: Array<{serviceId: string, sign: '+'|'-', selector: string}> }} options
 * @returns {{ config: object, overlay: object, errors: Array<{ path: string, message: string }> }}
 */
export function applyOverlay(config, { images = {}, virtual = [], only = null, declare = [] } = {}) {
  const cfg = clone(config) || {};
  const services = Array.isArray(cfg.services) ? cfg.services : [];
  const byId = new Map(services.map((s) => [s.id, s]));
  const errors = [];
  const warnings = [];
  const unknown = (id, path) => {
    if (byId.has(id)) return false;
    errors.push({ path, message: `unknown service ${id}` });
    return true;
  };

  for (const id of Object.keys(images || {})) unknown(id, `images.${id}`);
  (virtual || []).forEach((id, i) => unknown(id, `virtual[${i}]`));
  (only || []).forEach((id, i) => unknown(id, `only[${i}]`));
  (declare || []).forEach((d, i) => unknown(d.serviceId, `declare[${i}].serviceId`));

  const overlay = {
    images: { ...(images || {}) },
    virtual: [...(virtual || [])],
    only: only ? [...only] : null,
    declare: (declare || []).map((d) => ({ ...d })),
    warnings,
  };
  if (errors.length) return { config: cfg, overlay, errors };

  // only: keep closure real, virtualize or remove the rest (explicit options win)
  if (only) {
    const keep = new Set();
    const visit = (id) => {
      if (keep.has(id) || !byId.has(id)) return;
      keep.add(id);
      // Config dependsOn entries are { service, condition }; plain ids are accepted too.
      for (const dep of byId.get(id).dependsOn || []) visit(typeof dep === 'string' ? dep : dep?.service ?? dep?.id);
    };
    only.forEach(visit);
    const kept = [];
    for (const s of services) {
      if (keep.has(s.id) || s.id in overlay.images || overlay.virtual.includes(s.id)) {
        kept.push(s);
        continue;
      }
      const designer = (s.serves || []).filter(isDesigner);
      if (designer.length) {
        s.virtual = true;
        delete s.image;
        s.serves = designer;
        kept.push(s);
      } else {
        warnings.push(`excluded ${s.id}`);
        byId.delete(s.id);
      }
    }
    cfg.services = kept;
  }

  for (const [id, ref] of Object.entries(overlay.images)) {
    const s = byId.get(id);
    s.image = ref;
    if (s.virtual) s.virtual = false;
  }
  for (const id of overlay.virtual) {
    const s = byId.get(id);
    s.virtual = true;
    delete s.image;
  }

  overlay.declare.forEach((d, i) => {
    const s = byId.get(d.serviceId);
    if (!s) {
      errors.push({ path: `declare[${i}].serviceId`, message: `service ${d.serviceId} was excluded` });
      return;
    }
    const entry = (s.serves || []).find(isDesigner);
    if (!entry) {
      errors.push({ path: `declare[${i}].serviceId`, message: `service ${d.serviceId} has no Designer protocol` });
      return;
    }
    const field = d.sign === '-' ? 'pendingFeatures' : 'extraFeatures';
    if (field === 'extraFeatures' && entry.featuresVersion === undefined) {
      // CLI-declared extra features are features of the Run's target version of that protocol.
      const ref = (cfg.protocols || []).find((p) => p && p.ref === entry.protocol);
      if (!ref || !ref.version || ref.version === 'latest') {
        errors.push({
          path: `declare[${i}]`,
          message: `cannot infer featuresVersion for ${d.serviceId}: pin protocols[].version for "${entry.protocol}" or set featuresVersion in the config`,
        });
        return;
      }
      entry.featuresVersion = ref.version;
    }
    entry[field] = [...(entry[field] || []), d.selector];
    entry.declaredSource = 'cli';
  });

  return { config: cfg, overlay, errors };
}
