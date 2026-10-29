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
  rejectResponse: { rest: { status: 410 }, jsonrpc: { code: -32601 }, wsHandshake: { status: 404 } },
  changedClientPolicy: 'forward',
  changedPushPolicy: 'synthesize',
  strictTransform: false,
  enumMap: {},
  wsRejectClose: null,
});

/** Simulation keys that are per-operation inputs rather than plan-wide policies. */
const NON_POLICY_KEYS = new Set(['overrides', 'stubs', 'triggers']);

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

/** classification + policy step. */
function baseDecision(classification, policies, hasSupported) {
  if (!hasSupported) return { decision: 'simulate', decidedBy: 'classification' };
  const fromPolicy = (key) => {
    const value = policies[key] ?? POLICY_DEFAULTS[key];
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
          const policy = policies.changedPolicy ?? POLICY_DEFAULTS.changedPolicy;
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

  const entries = classified.operations.map((op) => {
    const tOp = op.inT ? tIndex.lookup(op, op.key) : null;
    const sOp = op.inS && sIndex ? sIndex.lookup(op, op.renamedFrom ?? op.key) : null;
    const { decision, decidedBy } = baseDecision(op.classification, policies, hasSupported);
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

  return {
    protocolId: proto.protocolId,
    name: proto.name,
    type: proto.type,
    ...(serve.port !== undefined && { port: serve.port }),
    supported: hasSupported ? snapshotRef(S, sBase) : null,
    target: snapshotRef(T, tBase),
    relation: classified.relation,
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
 * @param {object} [input.capture]
 * @param {{ decisionHeader?: boolean, upstreamTimeout?: number }} [input.proxy]
 * @param {object} [input.healthcheck] Merged healthcheck of the service.
 * @param {string} [input.metaEndpoint]
 * @param {string[]} [input.systemPaths]
 * @param {{ ingress?, egress?, peers?, ctlGateway? }} [input.topology] Copied verbatim.
 * @param {Array<{ protocolId: string, name?: string, type?: string, port?: number,
 *   supported: object|null, target: object, basePath?: string, targetBasePath?: string,
 *   targetSpecified?: boolean,
 *   declared?: { kind: 'extra'|'pending', selectors: string[], featuresVersion?: string,
 *     featuresSnapshot?: object, source?: string, declaredBasePath?: string } }>} input.serves
 *   Snapshots: { version, versionDocId, specHash, spec, name, type }. Pass target === supported when
 *   the Run does not specify a target for the protocol (warning target-not-specified).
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
    ingress: topology.ingress ?? [],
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
    capture: input.capture ?? {},
    warnings,
  };
}
