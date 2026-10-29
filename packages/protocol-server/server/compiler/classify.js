// Plan Compiler part 1: attributes Designer diff entries to operations, classifies every
// operation of S (implemented) against T (target) and computes serverImpact per cause.
// See docs/PRD.md FR-5-B (attribution) and FR-5-C (classification, serverImpact table).

import { compareSemver, diffProtocols, modelUsage, operationModelRefs, parseSemver } from 'protocol-designer/versioning';
import { normalizePath } from 'protocol-designer/openapi';
import { restRouteKey, wsRouteKey } from '@airsim/shared/opkey';

const SEP = ' › ';
const GLOBAL_SECTIONS = new Set(['Auth', 'Settings', 'Wire format']);
const IGNORED_SECTIONS = new Set(['Servers', 'Info']);
const OPERATION_SECTIONS = new Set(['Endpoints', 'Methods']);

// ── Operation enumeration ─────────────────────────────────────────────────────

/**
 * Lists the operations of a snapshot with their routing keys and model references.
 * Keys equal Designer diff locations; duplicate keys keep the first definition.
 */
function describeOperations(type, spec, warnings, side) {
  const s = spec || {};
  const refs = new Map();
  for (const r of operationModelRefs(type, s)) if (!refs.has(r.key)) refs.set(r.key, r);
  const out = [];
  const seen = new Set();
  const push = (op) => {
    if (seen.has(op.key)) {
      warnings.push({ code: 'duplicate-operation', message: `Duplicate operation "${op.key}" in ${side}; the first definition is used`, operation: op.key });
      return;
    }
    seen.add(op.key);
    const r = refs.get(op.key);
    out.push({ ...op, input: r?.input ?? [], output: r?.output ?? [] });
  };
  if (type === 'rest') {
    for (const e of s.endpoints || []) {
      const path = normalizePath(e.path);
      push({ key: `${e.method} ${path}`, kind: 'endpoint', routeKey: restRouteKey(e.method, e.path), method: String(e.method).toUpperCase(), path, tags: e.tags || [], source: e });
    }
  } else if (type === 'jsonrpc') {
    for (const m of s.methods || []) push({ key: m.name, kind: 'method', routeKey: m.name, source: m });
  } else if (type === 'websocket') {
    for (const c of s.channels || []) {
      for (const m of c.messages || []) {
        push({
          key: `${c.address}${SEP}${m.name}`,
          kind: 'message',
          routeKey: wsRouteKey(c.address, m.direction, m.name),
          channel: c.address,
          message: m.name,
          direction: m.direction,
          source: m,
        });
      }
    }
  }
  return out;
}

// ── Location index (io, slot, required-ness) ──────────────────────────────────

/**
 * Maps every diff location of a spec to { slot, io, field, required }.
 * slot: param | requestBody | response | result | error | payload | model.
 * io: 'input' | 'output' (null for models — resolved through modelUsage).
 * field: true for object properties (locations ending in ".name").
 */
function buildIndex(type, spec) {
  const s = spec || {};
  const idx = new Map();
  const set = (loc, info) => {
    if (!idx.has(loc)) idx.set(loc, info);
  };
  const walk = (node, loc, slot, io) => {
    if (!node) return;
    if (node.type === 'object') {
      for (const p of node.properties || []) {
        const l = `${loc}.${p.name}`;
        set(l, { slot, io, field: true, required: !!p.required });
        walk(p.schema, l, slot, io);
      }
    } else if (node.type === 'array') {
      const l = `${loc}[]`;
      set(l, { slot, io, field: false });
      walk(node.items, l, slot, io);
    }
  };
  const slot = (loc, slotName, io, node, required) => {
    set(loc, { slot: slotName, io, field: false, ...(required !== undefined && { required }) });
    walk(node, loc, slotName, io);
  };

  for (const m of s.models || []) slot(m.name, 'model', null, m.schema);
  if (type === 'rest') {
    for (const e of s.endpoints || []) {
      const k = `${e.method} ${normalizePath(e.path)}`;
      for (const p of e.parameters || []) slot(`${k}${SEP}${p.in} param ${p.name}`, 'param', 'input', p.schema, !!p.required || p.in === 'path');
      if (e.requestBody) slot(`${k}${SEP}request body`, 'requestBody', 'input', e.requestBody.schema, !!e.requestBody.required);
      for (const r of e.responses || []) slot(`${k}${SEP}response ${r.status}`, 'response', 'output', r.schema);
    }
  } else if (type === 'jsonrpc') {
    for (const m of s.methods || []) {
      for (const p of m.params || []) slot(`${m.name}${SEP}param ${p.name}`, 'param', 'input', p.schema, !!p.required);
      if (m.result && !m.notification) slot(`${m.name}${SEP}result`, 'result', 'output', m.result.schema);
      for (const e of m.errors || []) slot(`${m.name}${SEP}error ${e.code}`, 'error', 'output');
    }
  } else if (type === 'websocket') {
    for (const c of s.channels || []) {
      for (const m of c.messages || []) {
        slot(`${c.address}${SEP}${m.name}${SEP}payload`, 'payload', m.direction === 'client' ? 'input' : 'output', m.payload);
      }
    }
  }
  return idx;
}

const mergeInto = (target, source) => {
  for (const [k, v] of source) if (!target.has(k)) target.set(k, v);
  return target;
};

const mergeUsage = (x, y) => {
  const out = new Map();
  for (const m of [x, y]) for (const [k, v] of m) out.set(k, new Set([...(out.get(k) || []), ...v]));
  return out;
};

/** Fallback slot detection from the location suffix when the location is in neither index. */
function slotFromSuffix(tail) {
  if (/^ › request body/.test(tail)) return { slot: 'requestBody', io: 'input' };
  if (/^ › params$/.test(tail)) return { slot: 'order', io: 'input' };
  if (/^ › (?:[A-Za-z]+ )?param /.test(tail)) return { slot: 'param', io: 'input' };
  if (/^ › response /.test(tail)) return { slot: 'response', io: 'output' };
  if (/^ › result/.test(tail)) return { slot: 'result', io: 'output' };
  if (/^ › error /.test(tail)) return { slot: 'error', io: 'output' };
  if (/^ › payload/.test(tail)) return { slot: 'payload', io: null };
  return { slot: 'other', io: null };
}

/** Resolves where a change lives: { io: 'input'|'output'|'both', slot, field, sRequired }. */
function locate(change, opKey, ctx) {
  const loc = change.location;
  const sEntry = ctx.sIdx.get(loc);
  const entry = sEntry ?? ctx.tIdx.get(loc);
  const sRequired = sEntry?.required;
  if (change.section === 'Models') {
    const model = loc.split(/[.[]/)[0];
    const usage = ctx.usage.get(model);
    const io = usage?.size === 1 ? [...usage][0] : 'both';
    return { io, slot: 'model', field: entry ? entry.field : loc !== model, sRequired };
  }
  if (loc === opKey) return { io: 'both', slot: 'op', field: false, sRequired };
  if (entry) return { io: entry.io || 'both', slot: entry.slot, field: entry.field, sRequired };
  const guess = slotFromSuffix(loc.slice(opKey.length));
  let io = guess.io;
  if (guess.slot === 'payload') io = ctx.directionOf(opKey) === 'client' ? 'input' : 'output';
  // Unknown sub-locations below a slot (e.g. "… › request body.x") are fields.
  const field = /\.[^.[\]]+$/.test(loc.slice(opKey.length)) && guess.slot !== 'param';
  return { io: io || 'both', slot: guess.slot, field, sRequired };
}

// ── serverImpact ──────────────────────────────────────────────────────────────

/** Whether S fails to satisfy T clients because of this change, for one io side. */
function impactSide(change, side, info) {
  const input = side === 'input';
  switch (change.code) {
    case 'text':
      return false;
    case 'requiredField':
      return true;
    case 'optionalField':
      return input;
    case 'nowRequired':
      return !input;
    case 'nowOptional':
      return input;
    case 'enum':
      return change.kind === 'added' ? input : !input;
    case 'nullable':
      return input;
    case 'notNullable':
      return !input;
    case 'type':
    case 'contentType':
    case 'schema':
    case 'order':
      return true;
    case 'nowAuth':
      return false;
    case 'nowPublic':
    case 'nowNotification':
    case 'nowRequest':
    case 'reply':
    case 'directionChange':
      return true;
    default:
      break;
  }
  if (!change.code && change.kind === 'removed') {
    // Field / parameter / request body removed in T: S only fails if it still requires it.
    if (info.field || info.slot === 'param' || info.slot === 'requestBody') return input ? info.sRequired !== false : false;
    // Response status, JSON-RPC error, result or model removed: S may still produce it.
    return true;
  }
  if (!change.code && change.kind === 'added') {
    // New response status / JSON-RPC error: T clients cope when S never returns it.
    if (info.slot === 'response' || info.slot === 'error') return false;
    return true;
  }
  return true;
}

function serverImpactOf(change, opKey, ctx) {
  const info = locate(change, opKey, ctx);
  const sides = info.io === 'both' ? ['input', 'output'] : [info.io];
  return sides.some((side) => impactSide(change, side, info));
}

function makeCause(change, { via, opKey, ctx }) {
  const cosmetic = change.code === 'text';
  let serverImpact;
  if (cosmetic) serverImpact = false;
  else if (ctx.reverse) serverImpact = !!change.breaking;
  else if (via === 'global') serverImpact = true;
  else serverImpact = serverImpactOf(change, opKey ?? change.location, ctx);
  return { ...change, ...(via !== undefined && { via }), cosmetic, serverImpact };
}

// ── Classification ────────────────────────────────────────────────────────────

function classificationOf(causes, sensitivity) {
  const functional = causes.filter((c) => !c.cosmetic);
  const changed = sensitivity === 'impact' ? functional.some((c) => c.serverImpact) : functional.length > 0;
  if (changed) return 'changed';
  if (causes.length && causes.every((c) => c.cosmetic)) return 'cosmetic';
  return 'unchanged';
}

function relationOf(S, T, warnings) {
  const sv = String(S.version ?? '').trim().replace(/^[vV]/, '');
  const tv = String(T.version ?? '').trim().replace(/^[vV]/, '');
  if (!parseSemver(sv) || !parseSemver(tv)) {
    warnings.push({ code: 'invalid-version', message: `Cannot compare versions "${S.version}" and "${T.version}" as semver` });
    return sv === tv ? 'equal' : 'upgrade';
  }
  const c = compareSemver(sv, tv);
  if (c === 0) return 'equal';
  return c < 0 ? 'upgrade' : 'server-ahead';
}

function publicOperation(entry, fields) {
  const op = entry.t || entry.s;
  return {
    key: op.key,
    routeKey: op.routeKey,
    kind: op.kind,
    ...(op.direction !== undefined && { direction: op.direction }),
    ...fields,
    inS: !!entry.s,
    inT: !!entry.t,
    ...(op.kind === 'endpoint' && { method: op.method, path: op.path, tags: op.tags }),
    ...(op.kind === 'message' && { channel: op.channel, message: op.message }),
    ...(entry.renamedFrom && { renamedFrom: entry.renamedFrom }),
    ...(entry.serverAhead && { serverAhead: true }),
  };
}

/** Copy of an S endpoint moved to the T path, with path parameters renamed by position. */
function renameEndpoint(sEp, tPath) {
  const names = (p) => [...normalizePath(p).matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
  const from = names(sEp.path);
  const to = names(tPath);
  const map = new Map(from.map((n, i) => [n, to[i] ?? n]));
  const copy = structuredClone(sEp);
  copy.path = tPath;
  copy.parameters = (copy.parameters || []).map((p) => (p.in === 'path' && map.has(p.name) ? { ...p, name: map.get(p.name) } : p));
  return copy;
}

// ── Main ──────────────────────────────────────────────────────────────────────

/**
 * Classifies every operation of S (implemented) against T (target).
 * @param {{ name?: string, type: string, version: string, spec: object } | null} S
 *   Snapshot the module implements (null = nothing implemented).
 * @param {{ name?: string, type: string, version: string, spec: object }} T Target snapshot.
 * @param {{ changeSensitivity?: 'any'|'impact' }} [options]
 * @returns {{
 *   relation: 'equal'|'upgrade'|'server-ahead'|'none',
 *   operations: Array<{ key: string, routeKey: string, kind: 'endpoint'|'method'|'message', direction?: string,
 *     classification: 'unchanged'|'cosmetic'|'added'|'changed'|'removed',
 *     causes: Array<object>, inS: boolean, inT: boolean, tags?: string[], method?: string, path?: string,
 *     channel?: string, message?: string, renamedFrom?: string, serverAhead?: boolean }>,
 *   globalCauses: Array<object>,
 *   warnings: Array<{ code: string, message: string, operation?: string }>
 * }}
 *   causes are Designer diff changes plus { via?: model name | 'global', cosmetic, serverImpact }.
 *   Operations present on both sides carry the causes their classification is based on; added /
 *   removed operations carry the structural change(s) that made them so (if any).
 *   Operations are listed in T order, followed by S-only operations (omitted when server-ahead).
 */
export function classifyOperations(S, T, options = {}) {
  if (!T || typeof T !== 'object') throw new TypeError('classifyOperations: target snapshot T is required');
  const sensitivity = options?.changeSensitivity === 'impact' ? 'impact' : 'any';
  const warnings = [];
  const tOps = describeOperations(T.type, T.spec, warnings, 'T');

  if (!S) {
    return {
      relation: 'none',
      operations: tOps.map((t) => publicOperation({ t, s: null }, { classification: 'added', causes: [] })),
      globalCauses: [],
      warnings,
    };
  }

  if (S.type !== T.type) {
    warnings.push({ code: 'type-mismatch', message: `Protocol types differ: S is "${S.type}", T is "${T.type}"` });
  }
  const relation = relationOf(S, T, warnings);
  if (relation === 'equal') {
    return {
      relation,
      operations: tOps.map((t) => publicOperation({ t, s: t }, { classification: 'unchanged', causes: [] })),
      globalCauses: [],
      warnings,
    };
  }

  const reverse = relation === 'server-ahead';
  if (reverse) {
    const sMajor = parseSemver(String(S.version).trim().replace(/^[vV]/, ''))?.major;
    const tMajor = parseSemver(String(T.version).trim().replace(/^[vV]/, ''))?.major;
    if (sMajor !== undefined && tMajor !== undefined && sMajor !== tMajor) {
      warnings.push({ code: 'server-ahead-major', message: `Module implements ${S.version}, newer major than target ${T.version}` });
    }
  }

  const sOps = describeOperations(S.type, S.spec, warnings, 'S');
  const sByKey = new Map(sOps.map((o) => [o.key, o]));
  const tByKey = new Map(tOps.map((o) => [o.key, o]));
  const sameOp = (a, b) => a.kind === b.kind && (a.kind !== 'message' || a.direction === b.direction);

  // Pair operations. A WS direction change splits into removed (old) + added (new direction).
  let entries = [];
  for (const t of tOps) {
    const s = sByKey.get(t.key);
    entries.push({ t, s: s && sameOp(s, t) ? s : null, structural: [], causes: [] });
  }
  for (const s of sOps) {
    const t = tByKey.get(s.key);
    if (!t || !sameOp(s, t)) entries.push({ t: null, s, structural: [], causes: [] });
  }

  // Path parameter renames: a removed + added REST endpoint pair with the same routeKey.
  const merged = [];
  if (S.type === 'rest' && T.type === 'rest') {
    const removedByRoute = new Map();
    for (const e of entries) {
      if (e.t || e.s.kind !== 'endpoint') continue;
      if (!removedByRoute.has(e.s.routeKey)) removedByRoute.set(e.s.routeKey, []);
      removedByRoute.get(e.s.routeKey).push(e);
    }
    const consumed = new Set();
    for (const e of entries) {
      if (e.s || !e.t || e.t.kind !== 'endpoint') continue;
      const candidates = removedByRoute.get(e.t.routeKey);
      if (!candidates?.length) continue;
      const r = candidates.shift();
      consumed.add(r);
      e.s = r.s;
      e.renamedFrom = r.s.key;
      merged.push(e);
    }
    entries = entries.filter((e) => !consumed.has(e));
  }

  // Lookup tables for attribution.
  const byKey = new Map();
  const index = (key, e) => {
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(e);
  };
  const byChannel = new Map();
  for (const e of entries) {
    const op = e.t || e.s;
    index(op.key, e);
    if (e.renamedFrom) index(e.renamedFrom, e);
    if (op.kind === 'message') {
      if (!byChannel.has(op.channel)) byChannel.set(op.channel, []);
      byChannel.get(op.channel).push(e);
    }
  }
  const common = (e) => !!(e.s && e.t);

  const sIdx = buildIndex(S.type, S.spec);
  const tIdx = buildIndex(T.type, T.spec);
  const ctx = {
    reverse,
    sIdx,
    tIdx,
    usage: mergeUsage(modelUsage(S.type, S.spec || {}), modelUsage(T.type, T.spec || {})),
    directionOf: (key) => {
      const list = byKey.get(key) || [];
      const e = list.find(common) || list[0];
      return (e?.t || e?.s)?.direction;
    },
  };

  const unattributed = (change) =>
    warnings.push({ code: 'unattributed-change', message: `Diff entry "${change.section} › ${change.location}" matches no operation`, operation: change.location });

  const attachStructural = (list, cause) => {
    for (const e of list) if (!common(e)) e.structural.push({ ...cause });
  };
  /** Adds a cause to operations on both sides; falls back to split / one-sided operations. */
  const attachCause = (list, cause) => {
    const both = list.filter(common);
    for (const e of both.length ? both : list) (both.length ? e.causes : e.structural).push({ ...cause });
  };

  const attributeOperationChange = (change, opKey) => {
    const list = byKey.get(opKey);
    if (!list?.length) return unattributed(change);
    if ((change.kind === 'added' || change.kind === 'removed') && change.location === opKey) {
      return attachStructural(list, makeCause(change, { opKey, ctx }));
    }
    if (change.code === 'directionChange') {
      return attachStructural(list, makeCause(change, { opKey, ctx }));
    }
    attachCause(list, makeCause(change, { opKey, ctx }));
  };

  const globalCauses = [];
  const changes = reverse ? diffProtocols(T, S) : diffProtocols(S, T);
  for (const change of changes) {
    const { section, location } = change;
    if (IGNORED_SECTIONS.has(section)) continue;
    if (GLOBAL_SECTIONS.has(section)) {
      globalCauses.push(makeCause(change, { via: 'global', ctx }));
      continue;
    }
    if (OPERATION_SECTIONS.has(section)) {
      attributeOperationChange(change, location.split(SEP)[0]);
      continue;
    }
    if (section === 'Channels') {
      const segments = location.split(SEP);
      if (segments.length === 1) {
        const list = byChannel.get(location) || [];
        if (change.kind === 'added' || change.kind === 'removed') {
          // Channel added / removed: expands into all of its messages (one-sided entries).
          if (!list.length) unattributed(change);
          attachStructural(list, makeCause(change, { opKey: location, ctx }));
        } else {
          const both = list.filter(common);
          for (const e of both) e.causes.push(makeCause(change, { opKey: location, ctx }));
        }
        continue;
      }
      attributeOperationChange(change, segments.slice(0, 2).join(SEP));
      continue;
    }
    if (section === 'Models') {
      const model = location.split(/[.[]/)[0];
      // A brand-new model shows up through the operations that reference it.
      if (change.kind === 'added' && location === model && !change.code) continue;
      const cause = makeCause(change, { via: model, ctx });
      for (const e of entries) {
        if (!common(e)) continue;
        const refs = [e.s.input, e.s.output, e.t.input, e.t.output];
        if (refs.some((r) => r.includes(model))) e.causes.push({ ...cause });
      }
      continue;
    }
    warnings.push({ code: 'unknown-diff-section', message: `Ignoring diff entry in unknown section "${section}" at "${location}"` });
  }

  // Renamed endpoints: diff S (moved to the T path, path params renamed) against T.
  for (const e of merged) {
    const renamed = renameEndpoint(e.s.source, e.t.source.path);
    mergeInto(sIdx, buildIndex('rest', { endpoints: [renamed] }));
    const auth = T.spec?.auth;
    const a = { type: 'rest', spec: { endpoints: [renamed], auth } };
    const b = { type: 'rest', spec: { endpoints: [e.t.source], auth } };
    for (const change of reverse ? diffProtocols(b, a) : diffProtocols(a, b)) {
      if (change.section !== 'Endpoints') continue;
      e.causes.push(makeCause(change, { opKey: e.t.key, ctx }));
    }
  }

  const operations = [];
  for (const e of entries) {
    if (common(e)) {
      const causes = [...e.causes, ...globalCauses.map((c) => ({ ...c }))];
      operations.push(publicOperation(e, { classification: classificationOf(causes, sensitivity), causes }));
    } else if (e.t) {
      if (reverse) e.serverAhead = true;
      operations.push(publicOperation(e, { classification: 'added', causes: e.structural }));
    } else if (!reverse) {
      // S-only operations are unknown to T clients when the server is ahead, so they are skipped.
      operations.push(publicOperation(e, { classification: 'removed', causes: e.structural }));
    }
  }

  return { relation, operations, globalCauses, warnings };
}
