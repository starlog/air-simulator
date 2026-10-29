// Loads a simulation config file: YAML parsing, variable substitution, extends, local file inlining.
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import YAML from 'yaml';
import { substituteVars, mergeConfigs } from '@airsim/shared/overlay';

const MAX_FILE = 1024 * 1024;
const MAX_SERVICE = 10 * 1024 * 1024;

function toVars(set) {
  if (Array.isArray(set)) {
    const o = {};
    for (const s of set) {
      const i = s.indexOf('=');
      if (i > 0) o[s.slice(0, i)] = s.slice(i + 1);
    }
    return o;
  }
  return set || {};
}

const isLocalRef = (ref) => typeof ref === 'string' && !/^baseline:/.test(ref);

async function loadOne(path, vars, seen, files, errors, warnings) {
  const abs = resolve(path);
  if (seen.includes(abs)) {
    errors.push({ path: abs, message: `extends cycle: ${[...seen, abs].join(' -> ')}` });
    return null;
  }
  let raw;
  try {
    raw = await readFile(abs, 'utf8');
  } catch (e) {
    errors.push({ path: abs, message: `cannot read file: ${e.message}` });
    return null;
  }
  files.push(abs);
  // vars === null: keep ${VAR} placeholders untouched (inlineConfigFile).
  const { text, missing } = vars ? substituteVars(raw, vars) : { text: raw, missing: [] };
  if (missing.length) {
    errors.push({ path: abs, message: `missing variables: ${missing.join(', ')}` });
    return null;
  }
  let doc;
  try {
    doc = YAML.parse(text); // JSON is valid YAML
  } catch (e) {
    errors.push({ path: abs, message: `parse error: ${e.message}` });
    return null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    errors.push({ path: abs, message: 'config must be a mapping' });
    return null;
  }
  const dir = dirname(abs);

  let result = doc;
  const ext = doc.extends;
  if (ext !== undefined) {
    const refs = Array.isArray(ext) ? ext : [ext];
    const local = refs.filter(isLocalRef);
    const remote = refs.filter((r) => !isLocalRef(r));
    let base = {};
    for (const ref of local) {
      const parent = await loadOne(resolve(dir, ref), vars, [...seen, abs], files, errors, warnings);
      if (parent) base = mergeConfigs(base, parent);
    }
    result = mergeConfigs(base, doc);
    if (remote.length) result.extends = remote.length === 1 && !Array.isArray(ext) ? remote[0] : remote;
  }

  // compat rules are top-level (config.compat); compatFile is inlined into that list.
  const compat = [];
  if (typeof doc.compatFile === 'string') {
    const list = await readCompatFile(resolve(dir, doc.compatFile), errors, 'compatFile');
    if (list) compat.push(...list);
  }
  delete result.compatFile;

  // Inline local files relative to this file's directory (only for the file's own services).
  for (const svc of doc.services || []) {
    const target = (result.services || []).find((s) => s.id === svc.id);
    if (target) await inlineService(target, dir, errors, compat);
  }
  if (compat.length) result.compat = [...(result.compat || []), ...compat];
  return result;
}

async function readCompatFile(file, errors, where) {
  const buf = await readLimited(file, MAX_FILE, errors, where);
  if (!buf) return null;
  try {
    const list = YAML.parse(buf.toString('utf8'));
    if (Array.isArray(list)) return list;
    errors.push({ path: where, message: 'compat file must be a YAML list' });
  } catch (e) {
    errors.push({ path: where, message: `parse error: ${e.message}` });
  }
  return null;
}

async function readLimited(file, limit, errors, where) {
  try {
    const buf = await readFile(file);
    if (buf.length > limit) {
      errors.push({ path: where, message: `file too large (${buf.length} bytes, max ${limit}): ${file}` });
      return null;
    }
    return buf;
  } catch (e) {
    errors.push({ path: where, message: `cannot read ${file}: ${e.message}` });
    return null;
  }
}

async function inlineService(svc, dir, errors, compat) {
  const where = `services[${svc.id}]`;
  let total = 0;
  if (Array.isArray(svc.files)) {
    for (const f of svc.files) {
      if (f && f.from !== undefined && f.content === undefined) {
        const buf = await readLimited(resolve(dir, f.from), MAX_FILE, errors, `${where}.files`);
        if (!buf) continue;
        total += buf.length;
        f.content = buf.toString('utf8');
        delete f.from;
      } else if (f && typeof f.content === 'string') {
        total += Buffer.byteLength(f.content);
      }
    }
    if (total > MAX_SERVICE) errors.push({ path: `${where}.files`, message: `service files exceed ${MAX_SERVICE} bytes` });
  }
  if (typeof svc.compatFile === 'string') {
    // Rules carry serverName, so a service-level compatFile is hoisted into the top-level compat list.
    const list = await readCompatFile(resolve(dir, svc.compatFile), errors, `${where}.compatFile`);
    if (list) compat.push(...list);
    delete svc.compatFile;
  }
  if (typeof svc.envFile === 'string') {
    const buf = await readLimited(resolve(dir, svc.envFile), MAX_FILE, errors, `${where}.envFile`);
    if (buf) {
      const env = {};
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith('#')) continue;
        const i = t.indexOf('=');
        if (i <= 0) continue;
        let v = t.slice(i + 1).trim();
        if (/^(".*"|'.*')$/.test(v)) v = v.slice(1, -1);
        env[t.slice(0, i).replace(/^export\s+/, '').trim()] = v;
      }
      svc.env = { ...env, ...(svc.env || {}) };
      delete svc.envFile;
    }
  }
}

/**
 * Loads a simulation config file.
 * @param {string} path Config file path.
 * @param {{ env?: Record<string, string | undefined>, cwd?: string, set?: string[] | Record<string, string> }} [options]
 * @returns {Promise<{ config: object | null, sourceDir: string, errors: Array<{ path: string, message: string }>, warnings: string[], files: string[] }>}
 */
export async function loadConfigFile(path, options = {}) {
  const { env = process.env, cwd = process.cwd(), set } = options;
  const vars = { ...env, ...toVars(set) };
  const abs = resolve(cwd, path);
  const errors = [];
  const warnings = [];
  const files = [];
  const config = await loadOne(abs, vars, [], files, errors, warnings);
  return { config: errors.length ? null : config, sourceDir: dirname(abs), errors, warnings, files };
}

/**
 * Inlines compatFile, envFile, files[].from and local extends like loadConfigFile, but keeps ${VAR}
 * placeholders (no variable substitution). Used to store baselines.
 * @param {string} path Config file path.
 * @param {{ cwd?: string }} [options]
 * @returns {Promise<{ text: string, errors: Array<{ path: string, message: string }> }>}
 */
export async function inlineConfigFile(path, options = {}) {
  const { cwd = process.cwd() } = options;
  const errors = [];
  const config = await loadOne(resolve(cwd, path), null, [], [], errors, []);
  if (errors.length || !config) return { text: '', errors };
  return { text: YAML.stringify(config), errors };
}
