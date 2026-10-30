// Plan Compiler part 2: turns classified operations into per-operation decisions, applies
// feature declarations (FR-2.9) and overrides, resolves base paths (FR-5-E) and assembles
// the Routing Plan document (docs/PRD.md §6.3, FR-5-C).

import { compareSemver, parseSemver } from 'protocol-designer/versioning';
import { normalizePath } from 'protocol-designer/openapi';
import { wireSettings } from 'protocol-designer/wire';
import { compileSelector, pathPattern } from '@airsim/shared/opkey';
import { HttpError } from '../errors.js';
import { classifyOperations } from './classify.js';

const SEP = ' › ';

/** Policy defaults (mirror BUILTIN_DEFAULTS.simulation in @airsim/shared/config-schema). */
const POLICY_DEFAULTS = Object.freeze({
  changeSensitivity: 'any',
  addedPolicy: 'simulate',
  changedPolicy: 'simulate',
  removedPolicy: 'reject',
  unknownPolicy: 'bypass',
  legacyPathPolicy: 'bypass',
  pendingPolicy: 'simulate',
  validateRequests: 'log',
  enforceAuth: false,
  scopePolicy: 'reject',
  stateful: false,
  rejectResponse: { rest: { status: 410 }, jsonrpc: { code: -32601 }, wsHandshake: { status: 404 } },
  changedClientPolicy: 'forward',
  changedPushPolicy: 'synthesize',
  strictTransform: false,
  enumMap: {},
  wsRejectClose: null,
});

/** Simulation keys that are per-operation inputs rather than plan-wide policies. */
const NON_POLICY_KEYS = new Set(['overrides', 'stubs', 'triggers', 'latency', 'faults', 'operationSettings']);

/** Protocol types whose changed operations may be adapted (docs/m3-contracts.md §P1). */
const ADAPT_TYPES = new Set(['rest', 'jsonrpc']);

/** Fault defaults (mirror BUILTIN_DEFAULTS.faults in @airsim/shared/config-schema). */
const FAULT_DEFAULTS = Object.freeze({ status: 503, rpcError: Object.freeze({ code: -32000, message: 'injected fault' }) });

/** Default share of load-mode events kept (mirror BUILTIN_DEFAULTS.capture.loadSampleRate, M4 §P). */
const LOAD_SAMPLE_RATE_DEFAULT = 0.01;

/** Capture defaults (M3 keys + M4 loadSampleRate), used when no capture settings are passed (§P4, M4 §P). */
const CAPTURE_DEFAULTS = Object.freeze({
  bodySampleRate: 1,
  fullBody: false,
  fullBodyMaxBytes: 10485760,
  loadSampleRate: LOAD_SAMPLE_RATE_DEFAULT,
});

/** tcp serves[].capture defaults (mirror BUILTIN_DEFAULTS.tcpCapture, incl. the M4 decoder). */
const TCP_CAPTURE_DEFAULTS = Object.freeze({ payload: false, maxBytesPerDirection: 65536, decoder: null });

/** serves[].tls modes carried by non-tcp ingress listeners (M4 §P). */
const SERVE_TLS_MODES = new Set(['terminate', 'passthrough']);

/** True for a tcp serves[] entry (protocol 'tcp', case-insensitive). */
const isTcpServe = (sv) => sv.protocol !== undefined && String(sv.protocol).toLowerCase() === 'tcp';

// ── Helpers ───────────────────────────────────────────────────────────────────

const cleanVersion = (v) => String(v ?? '').trim().replace(/^[vV]/, '');

/** Compares two versions: -1 | 0 | 1, or null when either is not semver and they differ. */
function compareVersions(a, b) {
  const x = cleanVersion(a);
  const y = cleanVersion(b);
  if (parseSemver(x) && parseSemver(y)) return Math.sign(compareSemver(x, y));
  return x === y ? 0 : null;
}

/** Normalizes a base path: leading '/', no trailing '/', '' for root / empty. */
export function normalizeBasePath(path) {
  if (path === undefined || path === null) return '';
  let p = String(path).trim().split(/[?#]/)[0];
  if (p === '' || p === '/') return '';
  if (!p.startsWith('/')) p = `/${p}`;
  return p.replace(/\/+$/, '');
}

/** Path part of servers[0].url of a spec ('' when there is none). */
export function specBasePath(spec) {
  const url = spec?.servers?.[0]?.url;
  if (typeof url !== 'string' || url.trim() === '') return '';
  const u = url.trim();
  const abs = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(.*)$/i.exec(u);
  if (abs) return normalizeBasePath(abs[1]);
  if (u.startsWith('/')) return normalizeBasePath(u);
  // Host without scheme ("api.example.com/v1") or a template ("{base}/v1"): drop the first segment.
  const i = u.indexOf('/');
  return i < 0 ? '' : normalizeBasePath(u.slice(i));
}

/** Indexes the operation spec objects of a snapshot by operation routeKey-like identity. */
function indexSpecOps(type, spec) {
  const s = spec || {};
  const rest = new Map();
  const rpc = new Map();
  const ws = new Map();
  if (type === 'rest') {
    for (const e of s.endpoints || []) {
      const key = `${String(e.method).toUpperCase()} ${normalizePath(e.path)}`;
      if (!rest.has(key)) rest.set(key, e);
    }
  } else if (type === 'jsonrpc') {
    for (const m of s.methods || []) if (!rpc.has(m.name)) rpc.set(m.name, m);
  } else if (type === 'websocket') {
    for (const c of s.channels || []) {
      for (const m of c.messages || []) {
        const key = `${c.address}${SEP}${m.name}|${m.direction}`;
        if (!ws.has(key)) ws.set(key, m);
      }
    }
  }
  return {
    lookup(op, key) {
      if (op.kind === 'endpoint') return rest.get(key) ?? null;
      if (op.kind === 'method') return rpc.get(key) ?? null;
      if (op.kind === 'message') return ws.get(`${key}|${op.direction}`) ?? null;
      return null;
    },
  };
}

/** Whether a config entry with an optional `protocol` field applies to this protocol. */
const appliesTo = (entry, proto) =>
  entry?.protocol === undefined || entry.protocol === null || entry.protocol === proto.protocolId || entry.protocol === proto.name;

function safeSelector(selector, onError) {
  try {
    return compileSelector(selector);
  } catch (err) {
    onError(err);
    return null;
  }
}

/** Operation view handed to selector predicates. */
const selectorView = (op) => ({
  key: op.key,
  kind: op.kind,
  tags: op.tags || [],
  ...(op.kind === 'method' && { method: op.key }),
  ...(op.channel !== undefined && { channel: op.channel }),
  ...(op.message !== undefined && { message: op.message }),
  ...(op.direction !== undefined && { direction: op.direction }),
});

function matchOf(op, tSpecOp, sSpecOp) {
  if (op.kind === 'endpoint') {
    const path = tSpecOp?.path ?? sSpecOp?.path ?? op.path;
    const pp = pathPattern(path);
    return { method: op.method, pattern: pp.regex.source, literalSegments: pp.literalSegments };
  }
  if (op.kind === 'method') return { rpcMethod: op.key };
  const pp = pathPattern(op.channel);
  return {
    pattern: pp.regex.source,
    literalSegments: pp.literalSegments,
    channel: op.channel,
    message: op.message,
    direction: op.direction,
  };
}

function snapshotRef(snap, basePath) {
  return { version: snap.version, versionDocId: snap.versionDocId ?? null, specHash: snap.specHash ?? null, basePath };
}

/**
 * WebSocket channel list of a protocol: T channels (definition order) then S-only channels,
 * classified added | removed | present and ordered by literalSegments desc (stable).
 */
function channelsOf(S, T) {
  const addresses = (snap) => {
    const out = [];
    for (const c of snap?.spec?.channels || []) {
      if (typeof c?.address === 'string' && !out.includes(c.address)) out.push(c.address);
    }
    return out;
  };
  const tList = addresses(T);
  const sList = S ? addresses(S) : [];
  const sSet = new Set(sList);
  const tSet = new Set(tList);
  const list = [
    ...tList.map((address) => ({ address, classification: sSet.has(address) ? 'present' : 'added' })),
    ...sList.filter((a) => !tSet.has(a)).map((address) => ({ address, classification: 'removed' })),
  ].map(({ address, classification }) => {
    const pp = pathPattern(address);
    return { address, pattern: pp.regex.source, literalSegments: pp.literalSegments, classification };
  });
  return list.sort((a, b) => b.literalSegments - a.literalSegments);
}

// ── Triggers (FR-5-F, simulation.triggers) ────────────────────────────────────

const DURATION_UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000 };

/** Milliseconds of a normalized (number) or raw ("5s") duration; null when invalid. */
function durationMs(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  if (typeof v !== 'string') return null;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(v.trim());
  return m ? Math.round(Number(m[1]) * DURATION_UNITS[m[2]]) : null;
}

/** Splits "<channel> › <message>" at the last separator; null when malformed. */
function splitMessageKey(key) {
  if (typeof key !== 'string') return null;
  const i = key.lastIndexOf(SEP);
  if (i <= 0 || i + SEP.length >= key.length) return null;
  return { channel: key.slice(0, i), message: key.slice(i + SEP.length) };
}

/** Whether a config `protocol` value names this compiled protocol (id or case-insensitive name). */
const namesProtocol = (value, proto) =>
  value === proto.protocolId || String(value).toLowerCase() === String(proto.name ?? '').toLowerCase();

/**
 * Validates simulation.triggers and attaches them to the server-direction WebSocket operations
 * of the compiled protocols. Throws HttpError 422 config-invalid on the first invalid trigger.
 */
function attachTriggers(triggers, protocols, serviceIndex) {
  const fail = (j, message) => {
    const path = `services[${serviceIndex}].simulation.triggers[${j}]`;
    throw new HttpError(422, 'config-invalid', `${path}: ${message}`, { path, message });
  };
  triggers.forEach((raw, j) => {
    const t = raw && typeof raw === 'object' ? raw : {};
    const target = splitMessageKey(t.message);
    if (!target) return fail(j, `message must be "<channel>${SEP}<message>" (got ${JSON.stringify(t.message)})`);
    const hasProtocol = t.protocol !== undefined && t.protocol !== null && t.protocol !== '';

    // Protocol selection: required when the service serves several Designer protocols.
    let candidates;
    if (hasProtocol) {
      candidates = protocols.filter((p) => namesProtocol(t.protocol, p));
      if (!candidates.length) return fail(j, `protocol "${t.protocol}" is not served by this service`);
    } else {
      if (protocols.length > 1) {
        return fail(j, 'protocol is required because the service serves several Designer protocols');
      }
      candidates = protocols;
    }
    const proto = candidates[0];
    if (!proto) return fail(j, 'the service serves no Designer protocol');

    // Trigger form: exactly one of onConnect | interval | after (delay only with after).
    const intervalRaw = t.intervalMs ?? t.interval;
    const delayRaw = t.delayMs ?? t.delay;
    const forms = [t.onConnect !== undefined, intervalRaw !== undefined, t.after !== undefined]
      .filter(Boolean).length;
    if (forms !== 1) return fail(j, 'exactly one of onConnect, interval or after is required');
    if (delayRaw !== undefined && t.after === undefined) return fail(j, 'delay is only allowed together with after');

    // Target message: in T, server direction, classification added.
    const label = `"${t.message}"`;
    const inT = proto.operations.filter((o) => o.kind === 'message' && o.key === t.message && o.target);
    if (proto.type === 'websocket' && !inT.length && proto.scope?.outOfScope?.includes(t.message)) {
      return fail(j, `message ${label} is out of scope (serves[].scope of "${proto.name}")`);
    }
    if (proto.type !== 'websocket' || !inT.length) {
      return fail(j, `message ${label} is not a message of the target version of "${proto.name}"`);
    }
    const op = inT.find((o) => o.direction === 'server');
    if (!op) return fail(j, `message ${label} is a client -> server message; triggers are only allowed for server -> client messages`);
    if (op.classification !== 'added') {
      return fail(j, `message ${label} is ${op.classification}; triggers are only allowed for added server -> client messages`);
    }

    let normalized;
    if (t.onConnect !== undefined) {
      if (t.onConnect !== true) return fail(j, 'onConnect must be true');
      normalized = { onConnect: true };
    } else if (intervalRaw !== undefined) {
      const ms = durationMs(intervalRaw);
      if (ms === null || ms <= 0) return fail(j, `interval must be a positive duration (got ${JSON.stringify(intervalRaw)})`);
      normalized = { intervalMs: ms };
    } else {
      const after = splitMessageKey(t.after);
      if (!after) return fail(j, `after must be "<channel>${SEP}<message>" (got ${JSON.stringify(t.after)})`);
      if (after.channel !== target.channel) {
        return fail(j, `after "${t.after}" must be a client -> server message of channel "${target.channel}"`);
      }
      const client = proto.operations.find((o) => o.kind === 'message' && o.key === t.after && o.target && o.direction === 'client');
      if (!client) {
        return fail(j, `after "${t.after}" is not a client -> server message of channel "${target.channel}" in the target version`);
      }
      const ms = delayRaw === undefined ? 0 : durationMs(delayRaw);
      if (ms === null) return fail(j, `delay must be a duration (got ${JSON.stringify(delayRaw)})`);
      normalized = { after: t.after, delayMs: ms };
    }
    if (!Array.isArray(op.triggers)) op.triggers = [];
    op.triggers.push(normalized);
  });
}

// ── Decisions ─────────────────────────────────────────────────────────────────

/**
 * Effective changedPolicy of a protocol type: 'adapt' applies to REST and JSON-RPC only
 * (WebSocket operations never adapt and fall back to 'simulate').
 */
function changedDecision(policies, type) {
  const value = policies.changedPolicy ?? POLICY_DEFAULTS.changedPolicy;
  return value === 'adapt' && !ADAPT_TYPES.has(type) ? POLICY_DEFAULTS.changedPolicy : value;
}

/** classification + policy step. */
function baseDecision(classification, policies, hasSupported, type) {
  if (!hasSupported) return { decision: 'simulate', decidedBy: 'classification' };
  const fromPolicy = (key) => {
    const value = key === 'changedPolicy' ? changedDecision(policies, type) : policies[key] ?? POLICY_DEFAULTS[key];
    return { decision: value, decidedBy: value === POLICY_DEFAULTS[key] ? 'classification' : 'policy' };
  };
  switch (classification) {
    case 'unchanged':
    case 'cosmetic':
      return { decision: 'bypass', decidedBy: 'classification' };
    case 'added':
      return fromPolicy('addedPolicy');
    case 'changed':
      return fromPolicy('changedPolicy');
    case 'removed':
      return fromPolicy('removedPolicy');
    default:
      return { decision: 'simulate', decidedBy: 'classification' };
  }
}

/** Applies an extra/pending declaration to the operations of one protocol. */
function applyDeclaration(ctx) {
  const { proto, decl, ops, T, policies, warn } = ctx;
  const selectors = Array.isArray(decl.selectors) ? decl.selectors : decl.selectors ? [decl.selectors] : [];
  const source = decl.source ?? 'config';
  const declaredBasePath = decl.declaredBasePath !== undefined && decl.declaredBasePath !== null
    ? normalizeBasePath(decl.declaredBasePath)
    : undefined;

  if (!ctx.hasSupported) {
    warn({ code: 'declared-ignored', message: `Feature declaration for "${proto.name}" ignored: the service implements no version of it` });
    return;
  }
  if (decl.kind !== 'extra' && decl.kind !== 'pending') {
    warn({ code: 'declared-invalid', message: `Unknown feature declaration kind "${decl.kind}" for "${proto.name}"` });
    return;
  }

  // Candidate operations: extra -> T operations, pending -> operations of the declared version (S).
  const candidates = ops.filter((o) => (decl.kind === 'extra' ? o.inT : o.inS));

  let vsT = null;
  let featureOps = null;
  let aheadWarned = false;
  if (decl.kind === 'extra') {
    vsT = compareVersions(decl.featuresVersion, T.version);
    if (vsT === null) {
      warn({ code: 'invalid-version', message: `Cannot compare featuresVersion "${decl.featuresVersion}" with target ${T.version} as semver` });
    }
    if (vsT === -1 || vsT === null) {
      if (decl.featuresSnapshot) {
        const r = classifyOperations(decl.featuresSnapshot, T, { changeSensitivity: policies.changeSensitivity });
        featureOps = new Map(r.operations.filter((o) => o.inT).map((o) => [o.key, o]));
      } else {
        warn({ code: 'declared-snapshot-missing', message: `featuresVersion ${decl.featuresVersion} of "${proto.name}" is not available; declared operations are bypassed without a staleness check` });
      }
    }
  }

  for (const selector of selectors) {
    const pred = safeSelector(selector, (err) =>
      warn({ code: 'selector-invalid', message: `Invalid feature selector ${JSON.stringify(selector)}: ${err.message}`, selector }),
    );
    if (!pred) continue;
    const matched = candidates.filter((o) => pred(selectorView(o.source)));
    if (!matched.length) {
      warn({ code: 'selector-unmatched', message: `Feature selector "${selector}" (${decl.kind}) matches no operation of "${proto.name}"`, selector });
      continue;
    }
    for (const entry of matched) {
      const op = entry.plan;
      if (op.declared) continue; // first matching selector wins
      const declared = {
        kind: decl.kind,
        selector,
        source,
        ...(decl.kind === 'extra' && { featuresVersion: decl.featuresVersion }),
        ...(declaredBasePath !== undefined && { basePath: declaredBasePath }),
      };
      op.declared = declared;
      op.decidedBy = 'declared';

      if (decl.kind === 'pending') {
        // Not implemented yet: synthesize from T (operations missing in T cannot be synthesized).
        op.decision = entry.inT ? policies.pendingPolicy ?? POLICY_DEFAULTS.pendingPolicy : 'reject';
        op.validateAgainst = op.target ? 'target' : 'supported';
        continue;
      }

      if (vsT === 1) {
        op.decision = 'bypass';
        op.validateAgainst = 'target';
        declared.ahead = true;
        if (!aheadWarned) {
          aheadWarned = true;
          warn({ code: 'declared-ahead', message: `featuresVersion ${decl.featuresVersion} of "${proto.name}" is newer than target ${T.version}; declared operations are bypassed` });
        }
        continue;
      }
      if ((vsT === -1 || vsT === null) && featureOps) {
        const v = featureOps.get(op.key);
        const functional = !v || v.classification === 'changed' || v.classification === 'added';
        if (functional) {
          const policy = changedDecision(policies, proto.type);
          op.classification = 'changed';
          op.causes = v?.causes ?? [];
          op.decision = policy;
          op.validateAgainst = 'target';
          declared.stale = true;
          warn({
            code: 'declared-stale',
            message: `"${op.key}" was declared as of ${decl.featuresVersion} but changed before target ${T.version}; applying changedPolicy (${policy})`,
            operation: op.key,
          });
          continue;
        }
      }
      op.decision = 'bypass';
      op.validateAgainst = 'target';
    }
  }
}

function applyOverrides({ proto, overrides, plannedOps, hasSupported, warn }) {
  for (const ov of overrides) {
    if (!appliesTo(ov, proto)) continue;
    const pred = safeSelector(ov.operation, (err) =>
      warn({ code: 'override-invalid', message: `Invalid override operation ${JSON.stringify(ov.operation)}: ${err.message}`, operation: String(ov.operation) }),
    );
    if (!pred) continue;
    const matched = plannedOps.filter((o) => pred(selectorView(o.view)));
    if (!matched.length) {
      // With several protocols an override without `protocol` may legitimately belong to another one.
      if (ov.protocol !== undefined) {
        warn({ code: 'override-unmatched', message: `Override "${ov.operation}" matches no operation of "${proto.name}"`, operation: ov.operation });
      }
      continue;
    }
    for (const { plan: op } of matched) {
      if (ov.decision === 'bypass' && !hasSupported) {
        warn({ code: 'override-ignored', message: `Override "${ov.operation}" -> bypass ignored: the service implements no version of "${proto.name}"`, operation: op.key });
        continue;
      }
      op.decision = ov.decision;
      op.decidedBy = 'override';
      if (ov.decision === 'bypass') {
        op.validateAgainst = op.declared?.kind === 'extra' || !op.supported ? 'target' : 'supported';
      } else {
        op.validateAgainst = op.target ? 'target' : 'supported';
      }
    }
  }
}

// ── Scope (§P2) ───────────────────────────────────────────────────────────────

/** serves[].scope as a plain { include, exclude } object, or null when it is not set. */
function scopeOf(serve) {
  const sc = serve?.scope;
  if (!sc || typeof sc !== 'object' || Array.isArray(sc)) return null;
  const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : typeof v === 'string' ? [v] : []);
  return { include: list(sc.include), exclude: list(sc.exclude) };
}

/**
 * Splits the operation entries of one protocol into in-scope and out-of-scope ones.
 * An operation is in scope when it matches any `include` selector (or `include` is empty) and
 * no `exclude` selector. Invalid selectors are warned about and match nothing.
 * @returns {{ inScope: Array, outOfScope: string[] }}
 */
function applyScope({ proto, scope, entries, warn }) {
  const compile = (list, field) => list
    .map((selector) => ({
      selector,
      field,
      hits: 0,
      pred: safeSelector(selector, (err) =>
        warn({ code: 'scope-selector-invalid', message: `Invalid scope.${field} selector ${JSON.stringify(selector)} for "${proto.name}": ${err.message}`, selector }),
      ),
    }));
  const include = compile(scope.include, 'include');
  const exclude = compile(scope.exclude, 'exclude');
  const hit = (sels, view) => {
    let any = false;
    for (const s of sels) {
      if (s.pred && s.pred(view)) {
        s.hits += 1;
        any = true;
      }
    }
    return any;
  };

  const inScope = [];
  const outOfScope = [];
  for (const entry of entries) {
    const view = selectorView(entry.view);
    const included = scope.include.length === 0 || hit(include, view);
    const excluded = hit(exclude, view);
    if (included && !excluded) inScope.push(entry);
    else if (!outOfScope.includes(entry.plan.key)) outOfScope.push(entry.plan.key);
  }
  for (const s of [...include, ...exclude]) {
    if (s.pred && s.hits === 0) {
      warn({ code: 'scope-selector-unmatched', message: `scope.${s.field} selector "${s.selector}" matches no operation of "${proto.name}"`, selector: s.selector });
    }
  }
  if (!inScope.length && entries.length) {
    warn({ code: 'scope-empty', message: `serves[].scope of "${proto.name}" leaves no operation in scope` });
  }
  return { inScope, outOfScope };
}

// ── Latency / faults (§P1, simulation.latency|faults|operationSettings) ───────

/** Normalized latency ({ fixedMs } | { minMs, maxMs }) or null when invalid. */
function normalizeLatency(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.fixedMs !== undefined) {
    const fixedMs = durationMs(raw.fixedMs);
    return fixedMs === null ? null : { fixedMs };
  }
  const minMs = durationMs(raw.minMs);
  const maxMs = durationMs(raw.maxMs);
  if (minMs === null || maxMs === null || minMs > maxMs) return null;
  return { minMs, maxMs };
}

/** Normalized faults ({ rate, status, rpcError } with defaults) or null when invalid. */
function normalizeFaults(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rate = raw.rate;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1) return null;
  const status = Number.isInteger(raw.status) && raw.status >= 100 && raw.status <= 599 ? raw.status : FAULT_DEFAULTS.status;
  const rpcError = raw.rpcError && typeof raw.rpcError === 'object' && Number.isInteger(raw.rpcError.code)
    ? { code: raw.rpcError.code, message: String(raw.rpcError.message ?? FAULT_DEFAULTS.rpcError.message) }
    : { ...FAULT_DEFAULTS.rpcError };
  return { rate, status, rpcError };
}

/**
 * Sets op.latency / op.faults: for each field the first matching operationSettings entry that
 * defines it wins, otherwise the service-level simulation.latency / simulation.faults applies.
 */
function applyOperationSettings({ proto, simulation, entries, warn }) {
  const settings = (Array.isArray(simulation.operationSettings) ? simulation.operationSettings : [])
    .map((setting, index) => ({ setting, index }))
    .filter(({ setting }) => setting && typeof setting === 'object' && appliesTo(setting, proto))
    .map((c) => ({
      ...c,
      hits: 0,
      pred: safeSelector(c.setting.operation, (err) =>
        warn({ code: 'operation-setting-invalid', message: `Invalid operationSettings[${c.index}].operation ${JSON.stringify(c.setting.operation)}: ${err.message}`, operation: String(c.setting.operation) }),
      ),
    }))
    .filter((c) => c.pred);

  const checked = (value, normalize, label) => {
    if (value === undefined || value === null) return undefined;
    const n = normalize(value);
    if (n === null) warn({ code: `${label}-invalid`, message: `Invalid ${label} ${JSON.stringify(value)} ignored` });
    return n ?? undefined;
  };
  const serviceLatency = checked(simulation.latency, normalizeLatency, 'latency');
  const serviceFaults = checked(simulation.faults, normalizeFaults, 'faults');

  for (const entry of entries) {
    const view = selectorView(entry.view);
    let latency;
    let faults;
    for (const c of settings) {
      if (!c.pred(view)) continue;
      c.hits += 1;
      if (latency === undefined && c.setting.latency !== undefined) latency = checked(c.setting.latency, normalizeLatency, 'latency');
      if (faults === undefined && c.setting.faults !== undefined) faults = checked(c.setting.faults, normalizeFaults, 'faults');
    }
    latency ??= serviceLatency;
    faults ??= serviceFaults;
    if (latency) entry.plan.latency = structuredClone(latency);
    if (faults) entry.plan.faults = structuredClone(faults);
  }
  for (const c of settings) {
    // With several protocols an entry without `protocol` may legitimately belong to another one.
    if (c.hits === 0 && c.setting.protocol !== undefined) {
      warn({ code: 'operation-setting-unmatched', message: `operationSettings "${c.setting.operation}" matches no operation of "${proto.name}"`, operation: c.setting.operation });
    }
  }
}

// ── Protocol compilation ──────────────────────────────────────────────────────

function compileProtocol(serve, simulation, policies, planWarnings) {
  const T = serve.target;
  if (!T) throw new TypeError(`compilePlan: serve "${serve.name ?? serve.protocolId}" has no target snapshot`);
  const S = serve.supported ?? null;
  const proto = { protocolId: serve.protocolId, name: serve.name ?? T.name, type: serve.type ?? T.type };
  const warn = (w) => planWarnings.push({ ...w, protocol: proto.protocolId });
  const hasSupported = !!S;

  const targetNotSpecified = hasSupported && (T === S || serve.targetSpecified === false);
  if (targetNotSpecified) {
    warn({ code: 'target-not-specified', message: `"${proto.name}" is not listed in protocols:; target = supported version ${S.version} (everything bypassed)` });
  }

  const sBase = hasSupported
    ? serve.basePath !== undefined && serve.basePath !== null ? normalizeBasePath(serve.basePath) : specBasePath(S.spec)
    : null;
  let tBase;
  if (serve.targetBasePath !== undefined && serve.targetBasePath !== null) tBase = normalizeBasePath(serve.targetBasePath);
  else if (targetNotSpecified) tBase = sBase;
  else tBase = specBasePath(T.spec);

  const classified = classifyOperations(S, T, { changeSensitivity: policies.changeSensitivity });
  for (const w of classified.warnings) warn(w);

  const tIndex = indexSpecOps(T.type, T.spec);
  const sIndex = S ? indexSpecOps(S.type, S.spec) : null;

  const stubs = Array.isArray(simulation.stubs) ? simulation.stubs.filter((s) => appliesTo(s, proto)) : [];

  const allEntries = classified.operations.map((op) => {
    const tOp = op.inT ? tIndex.lookup(op, op.key) : null;
    const sOp = op.inS && sIndex ? sIndex.lookup(op, op.renamedFrom ?? op.key) : null;
    const { decision, decidedBy } = baseDecision(op.classification, policies, hasSupported, proto.type);
    const plan = {
      key: op.key,
      routeKey: op.routeKey,
      displayKey: op.key,
      kind: op.kind,
      ...(op.direction !== undefined && { direction: op.direction }),
      classification: op.classification,
      decision,
      decidedBy,
      causes: op.causes,
      match: matchOf(op, tOp, sOp),
      target: tOp,
      supported: sOp,
      stubs: stubs.filter((s) => s.operation === op.key || (op.renamedFrom && s.operation === op.renamedFrom)),
      validateAgainst: decision === 'bypass' && sOp ? 'supported' : tOp ? 'target' : 'supported',
      ...(op.renamedFrom && { renamedFrom: op.renamedFrom }),
      ...(op.serverAhead && { serverAhead: true }),
      ...(op.kind === 'message' && op.direction === 'server' && { triggers: [] }),
    };
    return { plan, view: op, source: op, inS: op.inS, inT: op.inT };
  });

  // Scope (§P2): out-of-scope operations leave the plan; declarations and policies apply to the rest.
  const scope = scopeOf(serve);
  let entries = allEntries;
  let outOfScope = null;
  if (scope) ({ inScope: entries, outOfScope } = applyScope({ proto, scope, entries: allEntries, warn }));

  if (hasSupported && policies.changedPolicy === 'adapt' && !ADAPT_TYPES.has(proto.type)
    && entries.some((e) => e.plan.classification === 'changed')) {
    warn({ code: 'adapt-unsupported', message: `changedPolicy adapt does not apply to ${proto.type} protocol "${proto.name}"; changed operations are simulated` });
  }

  // Declarations (classification -> policy -> declared -> overrides).
  const declarations = serve.declared ? (Array.isArray(serve.declared) ? serve.declared : [serve.declared]) : [];
  for (const decl of declarations) {
    applyDeclaration({ proto, decl, ops: entries, T, policies, warn, hasSupported });
  }

  applyOverrides({
    proto,
    overrides: Array.isArray(simulation.overrides) ? simulation.overrides : [],
    plannedOps: entries,
    hasSupported,
    warn,
  });

  applyOperationSettings({ proto, simulation, entries, warn });

  return {
    protocolId: proto.protocolId,
    name: proto.name,
    type: proto.type,
    ...(serve.port !== undefined && { port: serve.port }),
    supported: hasSupported ? snapshotRef(S, sBase) : null,
    target: snapshotRef(T, tBase),
    relation: classified.relation,
    ...(scope && { scope: { include: scope.include, exclude: scope.exclude, outOfScope } }),
    ...(proto.type === 'websocket' && { wire: wireSettings(T.spec || {}), channels: channelsOf(S, T) }),
    targetModels: T.spec?.models ?? [],
    supportedModels: S?.spec?.models ?? [],
    operations: entries.map((e) => e.plan),
  };
}

// ── Main ──────────────────────────────────────────────────────────────────────

/**
 * Compiles the Routing Plan of one service (docs/PRD.md §6.3).
 * @param {object} input
 * @param {string} input.runId
 * @param {string} input.serviceId
 * @param {number} [input.serviceIndex] Index of the service in config.services (error paths, default 0).
 * @param {number} [input.revision] Plan revision (default 1).
 * @param {string} [input.designerVersion]
 * @param {object} input.simulation Fully merged simulation settings (policies, overrides, stubs, ...).
 * @param {object} [input.capture] Merged capture settings (copied verbatim; when omitted the plan gets the
 *   defaults { bodySampleRate: 1, fullBody: false, fullBodyMaxBytes: 10485760, loadSampleRate: 0.01 }).
 *   Normalized configs always carry capture.loadSampleRate (BUILTIN_DEFAULTS, default 0.01).
 * @param {{ decisionHeader?: boolean, upstreamTimeout?: number }} [input.proxy]
 * @param {object} [input.healthcheck] Merged healthcheck of the service.
 * @param {string} [input.metaEndpoint]
 * @param {string[]} [input.systemPaths]
 * @param {{ ingress?, egress?, peers?, ctlGateway? }} [input.topology] Copied verbatim, except that tcp
 *   ingress listeners gain `capture: { payload, maxBytesPerDirection, decoder }` (§P4, M4 §P) and, when a
 *   non-tcp serves entry sets `http2` or `tls`, every non-tcp listener gains `http2: boolean` and
 *   `tls: 'terminate'|'passthrough'|null` (M4 §P; listeners keep their own values when already set).
 * @param {Array<{ protocol?: string, port: number, http2?: boolean, tls?: 'terminate'|'passthrough',
 *   capture?: { payload?: boolean, maxBytesPerDirection?: number, decoder?: string|null } }>}
 *   [input.tcpServes] serves[] entries of the service. The `capture` of a tcp entry is attached to the tcp
 *   ingress listener of the same port (defaults { payload: false, maxBytesPerDirection: 65536, decoder: null });
 *   `http2` / `tls` of non-tcp entries become the flags of the non-tcp listener of the same port. A service
 *   whose non-tcp entries set neither key keeps M3 listeners (no http2/tls fields).
 * @param {Array<{ protocolId: string, name?: string, type?: string, port?: number,
 *   supported: object|null, target: object, basePath?: string, targetBasePath?: string,
 *   targetSpecified?: boolean, scope?: { include?: string[], exclude?: string[] },
 *   declared?: { kind: 'extra'|'pending', selectors: string[], featuresVersion?: string,
 *     featuresSnapshot?: object, source?: string, declaredBasePath?: string } }>} input.serves
 *   Snapshots: { version, versionDocId, specHash, spec, name, type }. Pass target === supported when
 *   the Run does not specify a target for the protocol (warning target-not-specified).
 *   `scope` (serves[].scope) removes out-of-scope operations and lists their keys in
 *   protocols[].scope.outOfScope (§P2).
 *   simulation.latency / faults / operationSettings become per-operation `latency` / `faults` fields (§P1).
 * @returns {Promise<object>} Plan document.
 * @throws {HttpError} 422 config-invalid { path: 'services[<i>].simulation.triggers[<j>]', message } for an
 *   invalid trigger (message not in T, not server direction, not added, bad `after`, missing `protocol`).
 */
export async function compilePlan(input) {
  if (!input || typeof input !== 'object') throw new TypeError('compilePlan: input is required');
  const simulation = input.simulation || {};
  const proxy = input.proxy || {};
  const topology = input.topology || {};

  const policies = {};
  for (const [k, v] of Object.entries(POLICY_DEFAULTS)) policies[k] = structuredClone(v);
  for (const [k, v] of Object.entries(simulation)) {
    if (!NON_POLICY_KEYS.has(k) && v !== undefined) policies[k] = v;
  }
  if (proxy.decisionHeader !== undefined) policies.decisionHeader = proxy.decisionHeader;
  if (proxy.upstreamTimeout !== undefined) policies.upstreamTimeout = proxy.upstreamTimeout;

  const warnings = [];
  const protocols = (input.serves || []).map((serve) => compileProtocol(serve, simulation, policies, warnings));

  // Triggers (FR-5-F): validate, attach to server-direction messages, warn about missing ones.
  const serviceIndex = Number.isInteger(input.serviceIndex) ? input.serviceIndex : 0;
  attachTriggers(Array.isArray(simulation.triggers) ? simulation.triggers : [], protocols, serviceIndex);
  for (const proto of protocols) {
    if (proto.type !== 'websocket') continue;
    for (const op of proto.operations) {
      if (op.kind !== 'message' || op.direction !== 'server' || op.classification !== 'added') continue;
      if (op.triggers?.length) continue;
      warnings.push({
        code: 'trigger-missing',
        message: `Added server message "${op.key}" has no trigger in simulation.triggers; it is never sent`,
        operation: op.key,
        protocol: proto.protocolId,
      });
    }
  }

  // tcp ingress capture (§P4, M4 §P): listener.capture, else the tcp serves entry of the same port, over
  // defaults (decoder null). Non-tcp listeners (M4 §P): http2 / tls of the serves entries of the same port.
  const tcpCapture = new Map();
  const httpFlags = new Map(); // port -> { http2, tls }
  let httpFlagsSet = false;
  for (const sv of Array.isArray(input.tcpServes) ? input.tcpServes : []) {
    if (!sv || typeof sv !== 'object') continue;
    if (isTcpServe(sv)) {
      if (!tcpCapture.has(sv.port) && sv.capture && typeof sv.capture === 'object') tcpCapture.set(sv.port, sv.capture);
      continue;
    }
    const tls = SERVE_TLS_MODES.has(sv.tls) ? sv.tls : null;
    if (sv.http2 !== undefined || tls !== null) httpFlagsSet = true;
    const f = httpFlags.get(sv.port) ?? { http2: false, tls: null };
    if (sv.http2 === true) f.http2 = true;
    if (f.tls === null && tls !== null) f.tls = tls;
    httpFlags.set(sv.port, f);
  }
  const ingress = (topology.ingress ?? []).map((l) => {
    if (!l || typeof l !== 'object') return l;
    if (l.mode === 'tcp') {
      return { ...l, capture: { ...TCP_CAPTURE_DEFAULTS, ...(tcpCapture.get(l.port) ?? {}), ...(l.capture ?? {}) } };
    }
    if (!httpFlagsSet) return l;
    const f = httpFlags.get(l.port) ?? { http2: false, tls: null };
    return { ...l, http2: l.http2 ?? f.http2, tls: l.tls ?? f.tls };
  });

  const healthPaths = [];
  const addPath = (p) => {
    if (typeof p === 'string' && p !== '' && !healthPaths.includes(p)) healthPaths.push(p);
  };
  for (const p of input.systemPaths || []) addPath(p);
  addPath(input.healthcheck?.http?.path);

  return {
    runId: input.runId,
    serviceId: input.serviceId,
    revision: input.revision ?? 1,
    compiledAt: new Date().toISOString(),
    designerVersion: input.designerVersion ?? null,
    mode: 'proxy',
    ingress,
    egress: topology.egress ?? [],
    peers: topology.peers ?? {},
    ctlGateway: topology.ctlGateway ?? null,
    system: {
      healthPaths,
      ...(input.metaEndpoint !== undefined && { metaEndpoint: input.metaEndpoint }),
      health: input.healthcheck ?? null,
    },
    protocols,
    policies,
    capture: input.capture ?? { ...CAPTURE_DEFAULTS },
    warnings,
  };
}
