// The stored config of a run back as YAML for the New Run editor. A stored config is normalized: built-in defaults merged
// into every service, durations in ms, sizes in bytes. This removes what the parser would add again and writes the units.
import { isDeepStrictEqual } from 'node:util';
import YAML from 'yaml';
import { BUILTIN_DEFAULTS, parseConfig } from '@airsim/shared/config-schema';

const MASK = '****';
const DURATION_KEYS = new Set(['interval', 'timeout', 'startupTimeout', 'stopGracePeriod', 'upstreamTimeout', 'delay', 'ttl', 'idleTimeout', 'fixedMs', 'minMs', 'maxMs']);
const MEMORY_KEYS = new Set(['memory', 'memoryReservation', 'fullBodyMaxBytes', 'maxBytesPerDirection']);
// What people wrote as data: a key named "timeout" in there is theirs.
const OPAQUE_KEYS = new Set(['env', 'secretEnv', 'labels', 'headers', 'query', 'body', 'wsPayload', 'respond', 'match', 'metadata', 'enumMap', 'files', 'payload']);
// Tunables of a service: the parser fills them from the built-in defaults and `defaults`.
const TUNABLE_KEYS = ['resources', 'pidsLimit', 'healthcheck', 'startupTimeout', 'failFast', 'restart', 'stopGracePeriod', 'proxy', 'simulation', 'capture', 'strictMetadata', 'pullPolicy'];
const EMPTY_WHEN_UNSET = ['env', 'files', 'dependsOn', 'expose', 'consumes'];

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Same merge as the parser's: objects merge, anything else replaces. */
function merge(a, b) {
  if (b === undefined) return a;
  if (!isPlain(a) || !isPlain(b)) return b;
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = merge(a[k], v);
  return out;
}

/** What `value` adds to `base`; undefined when nothing. */
function diff(value, base) {
  if (isDeepStrictEqual(value, base)) return undefined;
  if (!isPlain(value) || !isPlain(base)) return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const d = diff(v, base[k]);
    if (d !== undefined) out[k] = d;
  }
  return Object.keys(out).length ? out : undefined;
}

function compactService(service, defaults) {
  const out = { ...service };
  if (out.virtual === false) delete out.virtual;
  if (out.metadataOverride === false) delete out.metadataOverride;
  for (const key of EMPTY_WHEN_UNSET) {
    const v = out[key];
    if (Array.isArray(v) ? !v.length : isPlain(v) && !Object.keys(v).length) delete out[key];
  }
  for (const key of TUNABLE_KEYS) {
    const value = diff(service[key], merge(BUILTIN_DEFAULTS[key], defaults[key]));
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  // The parser replaces these two as a whole, so they stay whole.
  for (const key of ['latency', 'faults']) {
    if (out.simulation?.[key] !== undefined) out.simulation[key] = service.simulation[key];
  }
  if (Array.isArray(out.serves)) {
    out.serves = out.serves.map((sv) => (
      isPlain(sv.capture) ? { ...sv, capture: diff(sv.capture, BUILTIN_DEFAULTS.tcpCapture) ?? {} } : sv));
  }
  return out;
}

function compactConfig(config) {
  const defaults = isPlain(config.defaults) ? config.defaults : {};
  const out = { ...config };
  for (const key of ['protocols', 'compat']) {
    if (Array.isArray(out[key]) && !out[key].length) delete out[key];
  }
  for (const key of ['run', 'conformance']) {
    const value = diff(config[key], BUILTIN_DEFAULTS[key]);
    if (value === undefined) delete out[key];
    else out[key] = value;
  }
  if (Array.isArray(config.services)) out.services = config.services.map((s) => compactService(s, defaults));
  // Services last: the part people read and change most is the longest.
  const { services, ...head } = out;
  return services ? { ...head, services } : head;
}

function fmtDuration(ms) {
  for (const [unit, size] of [['h', 3600000], ['m', 60000], ['s', 1000]]) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${ms}ms`;
}

function fmtMemory(bytes) {
  for (const [unit, size] of [['g', 1024 ** 3], ['m', 1024 ** 2], ['k', 1024]]) {
    if (bytes >= size && bytes % size === 0) return `${bytes / size}${unit}`;
  }
  return bytes;
}

/** Writes durations and sizes the way people do. */
function withUnits(value) {
  if (Array.isArray(value)) return value.map(withUnits);
  if (!isPlain(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => {
    if (OPAQUE_KEYS.has(k)) return [k, v];
    if (typeof v === 'number' && DURATION_KEYS.has(k)) return [k, fmtDuration(v)];
    if (typeof v === 'number' && MEMORY_KEYS.has(k)) return [k, fmtMemory(v)];
    return [k, withUnits(v)];
  }));
}

const stringify = (config) => YAML.stringify(config, { lineWidth: 0 });

/** Values the viewer does not get: masked secrets, file contents left out for someone who cannot control the run. */
function hasHiddenValues(config) {
  return (Array.isArray(config.services) ? config.services : []).some((s) => (
    Object.values(s?.secretEnv ?? {}).includes(MASK) || (s?.files ?? []).some((f) => f?.content === undefined)));
}

/**
 * The YAML of a stored config. The short form is only used when it parses to the same config; otherwise the whole config
 * is written, which is long but means the same.
 * @param {object} config A stored (normalized) config, secrets already decrypted or masked for the viewer.
 * @returns {{ yaml: string, compact: boolean, masked: boolean }}
 */
export function configToYaml(config) {
  // The record of the CLI overlays is not part of the config schema; what they changed is in the config.
  const { overlay: _overlay, ...full } = config;
  const short = stringify(withUnits(compactConfig(structuredClone(full))));
  const masked = hasHiddenValues(full);
  const original = parseConfig(full);
  const again = parseConfig(YAML.parse(short));
  const same = original.ok ? again.ok && isDeepStrictEqual(again.config, original.config) : !again.ok;
  return same ? { yaml: short, compact: true, masked } : { yaml: stringify(full), compact: false, masked };
}
