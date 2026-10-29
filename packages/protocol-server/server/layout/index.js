// Dynamic dashboard layout (FR-8-B, PRD §6.7): builds the Layout document of a run from its
// config, service documents and latest plans, and pushes SSE 'layout.updated' when it changes.
import { HttpError } from '../errors.js';

/** Passthrough serve protocols (no Designer protocol). */
const PASSTHROUGH = new Set(['http', 'tcp']);

/** Header KPI widgets (FR-8.2). */
export const KPI_TYPES = Object.freeze(['rps', 'errorRate', 'p95', 'decisionRatio', 'ingestLag', 'dropped', 'auditViolations']);

/** Default widget sets per protocol type (FR-8.13). */
export const WIDGETS_BY_TYPE = Object.freeze({
  rest: Object.freeze(['statusCodes', 'topOperations', 'decisionDonut']),
  jsonrpc: Object.freeze(['rpcMethods', 'rpcErrors']),
  websocket: Object.freeze(['wsConnections', 'wsRates', 'wsMessages']),
  http: Object.freeze(['statusCodes', 'topPaths']),
  tcp: Object.freeze(['tcpConnections']),
  egress: Object.freeze(['egressTargets']),
});

/** More visible services than this switch the dashboard to the compact list (FR-8.14). */
export const COMPACT_THRESHOLD = 16;

/** Layout events that trigger a recomputation. */
const TRIGGER_TYPES = new Set(['service.status', 'plan.updated']);

const lower = (s) => String(s ?? '').toLowerCase();
const arr = (v) => (Array.isArray(v) ? v : []);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Normalizes the protocol type names used by Designer snapshots / plans. */
function normType(t) {
  const v = lower(t).replace(/[^a-z]/g, '');
  if (v === 'jsonrpc' || v === 'rpc') return 'jsonrpc';
  if (v === 'websocket' || v === 'ws' || v === 'asyncapi') return 'websocket';
  return 'rest';
}

/** Image reference string of a service (never an object). */
function imageString(doc, cfg) {
  const img = doc?.image;
  if (typeof img === 'string') return img;
  if (isObj(img) && typeof img.ref === 'string') return img.ref;
  if (typeof cfg?.image === 'string') return cfg.image;
  return '';
}

/** Turns the `plans` argument (array, Map or object keyed by serviceId) into a Map. */
function planMap(plans) {
  if (plans instanceof Map) return plans;
  const m = new Map();
  if (Array.isArray(plans)) {
    for (const p of plans) if (p && p.serviceId) m.set(p.serviceId, p);
  } else if (isObj(plans)) {
    for (const [k, p] of Object.entries(plans)) if (p) m.set(k, p);
  }
  return m;
}

/**
 * Resolves the served protocols of one service in serve order.
 * @returns {Array<{ kind: 'designer'|'http'|'tcp', name: string, key: string, type: string,
 *   protocol: object|null, record: object|null }>}
 */
function servedProtocols(cfg, doc, plan) {
  const records = arr(doc?.serves);
  const planProtocols = arr(plan?.protocols);
  const serves = arr(cfg?.serves).length ? arr(cfg.serves) : records;
  const usedPlan = new Set();
  const out = [];
  for (const serve of serves) {
    const proto = String(serve?.protocol ?? serve?.name ?? '');
    if (PASSTHROUGH.has(lower(proto))) {
      out.push({ kind: lower(proto), name: lower(proto), key: lower(proto), type: lower(proto), protocol: null, record: null });
      continue;
    }
    const record = records.find((r) => r && !PASSTHROUGH.has(lower(r.protocol)) && (r.protocol === proto || r.name === proto)
      && (serve.port === undefined || r.port === undefined || r.port === serve.port))
      || records.find((r) => r && (r.protocol === proto || r.name === proto)) || null;
    const matches = (p) => p && !usedPlan.has(p)
      && (p.name === proto || p.protocolId === proto || (record && (p.protocolId === record.protocolId || p.name === record.name)));
    const protocol = planProtocols.find((p) => matches(p) && (serve.port === undefined || p.port === undefined || p.port === serve.port))
      || planProtocols.find(matches) || null;
    if (protocol) usedPlan.add(protocol);
    const name = protocol?.name ?? record?.name ?? proto;
    out.push({
      kind: 'designer',
      name,
      key: protocol?.protocolId ?? record?.protocolId ?? name,
      type: normType(protocol?.type ?? record?.type),
      protocol,
      record,
    });
  }
  return out;
}

/** Group of a service (FR-8.11). */
function groupOf(cfg, served) {
  const g = cfg?.ui?.group;
  if (typeof g === 'string' && g !== '') return g;
  const designer = served.find((s) => s.kind === 'designer');
  if (designer) return designer.name;
  if (served.length) return 'infra';
  return 'clients';
}

/** Dependency depth (longest dependsOn chain), used for the topological card order. */
function dependencyDepths(services) {
  const byId = new Map(services.map((s) => [s.id, s]));
  const depth = new Map();
  const visiting = new Set();
  const visit = (id) => {
    if (depth.has(id)) return depth.get(id);
    if (visiting.has(id)) return 0; // cycles are rejected by config validation; be defensive
    visiting.add(id);
    let d = 0;
    for (const dep of arr(byId.get(id)?.dependsOn)) {
      const name = typeof dep === 'string' ? dep : dep?.service;
      if (byId.has(name)) d = Math.max(d, visit(name) + 1);
    }
    visiting.delete(id);
    depth.set(id, d);
    return d;
  };
  for (const s of services) visit(s.id);
  return depth;
}

/** Card size (FR-8.14). */
function sizeOf(cfg, opCount) {
  const s = cfg?.ui?.size;
  if (s === 's' || s === 'm' || s === 'l') return s;
  if (opCount <= 10) return 's';
  if (opCount <= 40) return 'm';
  return 'l';
}

function versionOf(ref) {
  if (ref === null || ref === undefined) return null;
  if (typeof ref === 'string') return ref === 'none' ? null : ref;
  return typeof ref.version === 'string' ? ref.version : null;
}

// Every proxy opens egress listeners towards all other services of the run, so plan.egress says nothing about
// what a service calls; show the egress tab only for services declared to call others (consumes / dependsOn).
function hasEgress(cfg) {
  return arr(cfg?.consumes).length > 0 || arr(cfg?.dependsOn).length > 0;
}

/**
 * Builds the Layout document content of a run (pure; no revision / generatedAt).
 * @param {{ run: object, services?: object[], plans?: object[]|Map<string, object>|Record<string, object>,
 *   overrides?: { cards?: object }|null }} input
 *   run: run document (config.services); services: service documents (status, image, serves, virtual);
 *   plans: latest plan per service; overrides: reusable per-config-name overrides (run.layoutOverrides win).
 * @returns {{ runId: string, kpis: Array<{ type: string }>, topology: object, mode: 'cards'|'compact', groups: object[] }}
 */
export function buildLayout({ run, services = [], plans = [], overrides = null } = {}) {
  const runId = run?.runId ?? run?._id ?? null;
  const docs = new Map(arr(services).filter((d) => d && d.serviceId && d.role !== 'driver' && d.serviceId !== 'driver').map((d) => [d.serviceId, d]));
  const planBy = planMap(plans);

  // Service list: run config order, falling back to the service documents.
  let configs = arr(run?.config?.services).filter((s) => s && typeof s.id === 'string');
  // Layout overrides (§S13) apply after the config `ui` values; the run's own win over the reused ones.
  const cardOverrides = { ...(isObj(overrides?.cards) ? overrides.cards : {}) };
  if (isObj(run?.layoutOverrides?.cards)) {
    for (const [id, o] of Object.entries(run.layoutOverrides.cards)) cardOverrides[id] = { ...cardOverrides[id], ...o };
  }
  configs = configs.map((c) => {
    const o = cardOverrides[c.id];
    if (!isObj(o)) return c;
    const patch = {};
    if (o.size === 's' || o.size === 'm' || o.size === 'l') patch.size = o.size;
    if (typeof o.order === 'number' && Number.isFinite(o.order)) patch.order = o.order;
    if (typeof o.hidden === 'boolean') patch.hidden = o.hidden;
    return Object.keys(patch).length ? { ...c, ui: { ...c.ui, ...patch } } : c;
  });
  if (!configs.length) {
    configs = [...docs.values()].map((d) => ({ id: d.serviceId, virtual: !!d.virtual, serves: arr(d.serves) }));
  }

  const depths = dependencyDepths(configs);
  const entries = configs.map((cfg, index) => {
    const doc = docs.get(cfg.id) || null;
    const plan = planBy.get(cfg.id) || null;
    const served = servedProtocols(cfg, doc, plan);
    return { cfg, doc, plan, served, index, group: groupOf(cfg, served), hidden: cfg?.ui?.hidden === true };
  });
  const visible = entries.filter((e) => !e.hidden);

  // FR-8.12: ui.order, then dependsOn topological order (dependencies first), then serviceId.
  const orderKey = (e) => (typeof e.cfg?.ui?.order === 'number' && Number.isFinite(e.cfg.ui.order) ? e.cfg.ui.order : Infinity);
  visible.sort((a, b) => {
    const oa = orderKey(a);
    const ob = orderKey(b);
    if (oa !== ob) return oa < ob ? -1 : 1;
    const da = depths.get(a.cfg.id) ?? 0;
    const db = depths.get(b.cfg.id) ?? 0;
    if (da !== db) return da - db;
    return a.cfg.id < b.cfg.id ? -1 : a.cfg.id > b.cfg.id ? 1 : 0;
  });

  const groups = [];
  const groupById = new Map();
  for (const e of visible) {
    let g = groupById.get(e.group);
    if (!g) {
      g = { id: e.group, title: e.group, order: groups.length, cards: [] };
      groupById.set(e.group, g);
      groups.push(g);
    }
    g.cards.push(buildCard(e));
  }

  const visibleIds = new Set(visible.map((e) => e.cfg.id));
  const nodes = visible.map((e) => ({
    serviceId: e.cfg.id,
    group: e.group,
    status: statusOf(e.doc),
    protocols: e.served.map((s) => s.name),
    virtual: virtualOf(e.cfg, e.doc),
  }));
  const expectedEdges = [];
  const seenEdges = new Set();
  for (const e of visible) {
    for (const to of arr(e.cfg.consumes)) {
      if (typeof to !== 'string' || !visibleIds.has(to)) continue;
      const k = `${e.cfg.id}\u0000${to}`;
      if (seenEdges.has(k)) continue;
      seenEdges.add(k);
      expectedEdges.push({ from: e.cfg.id, to });
    }
  }

  return {
    runId,
    kpis: KPI_TYPES.map((type) => ({ type })),
    topology: { nodes, expectedEdges },
    mode: visible.length > COMPACT_THRESHOLD ? 'compact' : 'cards',
    groups,
  };
}

function statusOf(doc) {
  return typeof doc?.status === 'string' ? doc.status : 'pending';
}

function virtualOf(cfg, doc) {
  return cfg?.virtual === true || (cfg?.virtual === undefined && doc?.virtual === true);
}

function buildCard(e) {
  const { cfg, doc, plan, served } = e;
  const virtual = virtualOf(cfg, doc);
  const ops = arr(plan?.protocols).flatMap((p) => arr(p?.operations));

  const versions = served.filter((s) => s.kind === 'designer').map((s) => ({
    protocol: s.name,
    supported: virtual ? null : (s.protocol ? versionOf(s.protocol.supported) : versionOf(s.record?.supportedVersion)),
    target: s.protocol ? versionOf(s.protocol.target) : versionOf(s.record?.targetVersion),
  }));

  const tabs = [];
  const keys = new Set();
  for (const s of served) {
    if (keys.has(s.key)) continue;
    keys.add(s.key);
    const types = s.kind === 'designer' ? WIDGETS_BY_TYPE[s.type] : WIDGETS_BY_TYPE[s.kind];
    tabs.push({
      key: s.key,
      title: s.kind === 'designer' ? s.name : s.kind.toUpperCase(),
      widgets: types.map((type) => ({ type })),
    });
  }
  const widgets = arr(cfg?.ui?.widgets).filter((x) => typeof x === 'string' && x !== '');
  if (widgets.length && tabs.length) tabs[0].widgets = widgets.map((type) => ({ type }));
  const pinned = arr(cfg?.ui?.pinnedOperations).filter((x) => typeof x === 'string');
  if (pinned.length && tabs.length) tabs[0].widgets.unshift({ type: 'pinnedOperations', params: { operations: pinned } });
  if (hasEgress(cfg) && !keys.has('egress')) {
    tabs.push({ key: 'egress', title: 'Egress', widgets: WIDGETS_BY_TYPE.egress.map((type) => ({ type })) });
  }

  const card = {
    serviceId: cfg.id,
    size: sizeOf(cfg, ops.length),
    ...(typeof cfg?.ui?.color === 'string' ? { color: cfg.ui.color } : {}),
    ...(typeof cfg?.ui?.icon === 'string' ? { icon: cfg.ui.icon } : {}),
    virtual,
    header: {
      status: statusOf(doc),
      image: imageString(doc, cfg),
      versions,
      gap: {
        simulate: ops.filter((o) => o?.decision === 'simulate').length,
        reject: ops.filter((o) => o?.decision === 'reject').length,
        total: ops.length,
      },
    },
    tabs,
  };
  return card;
}

/**
 * Creates the layout service.
 * @param {object} ctx Application context (store, hub, log).
 * @returns {{ get: (runId: string) => Promise<object>, recompute: (runId: string) => Promise<boolean>,
 *   attach: () => boolean, detach: () => void, idle: () => Promise<void>, forget: (runId: string) => void }}
 */
export function createLayoutService(ctx) {
  /** runId -> { content: string, revision: number } (in memory: a restart resets revisions). */
  const state = new Map();
  /** runId -> { running: Promise, again: boolean } */
  const pending = new Map();
  const log = ctx.log || { warn() {} };
  let detachFn = null;

  async function load(runId) {
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    const services = (await ctx.store.services.listByRun(runId)) || [];
    const ids = new Set(arr(run.config?.services).map((s) => s?.id).filter(Boolean));
    for (const d of services) if (d?.serviceId && d.role !== 'driver' && d.serviceId !== 'driver') ids.add(d.serviceId);
    const plans = new Map();
    for (const id of ids) {
      const p = await ctx.store.plans.latest(runId, id);
      if (p) plans.set(id, p);
    }
    let overrides = null;
    const name = run.config?.name ?? run.name;
    if (typeof name === 'string' && name && overridesCol()) {
      try {
        overrides = await overridesCol().findOne({ _id: name });
      } catch (err) {
        log.warn?.({ err: err?.message }, 'layout overrides lookup failed');
      }
    }
    return { run, services, plans, overrides };
  }

  const overridesCol = () => (ctx.db && typeof ctx.db.collection === 'function' ? ctx.db.collection('layout_overrides') : null);

  /**
   * Stores the overrides on the run (and per config name with reuseForName) and recomputes the layout.
   * @returns {Promise<{ layoutOverrides: object, layout: object }>}
   */
  async function setOverrides(runId, { cards, reuseForName = false } = {}) {
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    const layoutOverrides = { cards: cards || {}, reuseForName: reuseForName === true };
    await ctx.store.runs.update(runId, { layoutOverrides });
    const name = run.config?.name ?? run.name;
    if (reuseForName === true) {
      const col = overridesCol();
      if (!col) throw new HttpError(500, 'overrides-unavailable', 'layout_overrides collection unavailable');
      if (typeof name !== 'string' || !name) throw new HttpError(400, 'invalid-request', 'run has no config name to reuse overrides for');
      await col.replaceOne({ _id: name }, { _id: name, cards: layoutOverrides.cards, updatedAt: new Date() }, { upsert: true });
    }
    await recompute(runId);
    return { layoutOverrides, layout: await get(runId) };
  }

  /** Computes the layout and bumps the revision when its content changed. */
  async function compute(runId) {
    const content = buildLayout(await load(runId));
    const key = JSON.stringify(content);
    const prev = state.get(runId);
    let changed = false;
    let revision;
    if (!prev) {
      revision = 1;
      changed = true;
    } else if (prev.content !== key) {
      revision = prev.revision + 1;
      changed = true;
    } else {
      revision = prev.revision;
    }
    if (changed) state.set(runId, { content: key, revision });
    const { runId: id, ...rest } = content;
    return { layout: { runId: id ?? runId, revision, generatedAt: new Date().toISOString(), ...rest }, changed };
  }

  /** Returns the current Layout document of a run (HttpError 404 run-not-found). */
  async function get(runId) {
    return (await compute(runId)).layout;
  }

  /** Recomputes a run's layout and publishes 'layout.updated' when it changed. Resolves to whether it changed. */
  async function recompute(runId) {
    let res;
    try {
      res = await compute(runId);
    } catch (err) {
      if (err?.code !== 'run-not-found') log.warn?.({ err: err?.message, runId }, 'layout recompute failed');
      else state.delete(runId);
      return false;
    }
    if (res.changed) {
      try {
        ctx.hub?.publish?.(runId, 'layout.updated', { runId, revision: res.layout.revision });
      } catch (err) {
        log.warn?.({ err: err?.message }, 'layout.updated publish failed');
      }
    }
    return res.changed;
  }

  /** Coalesces recomputations per run (one in flight, at most one queued). */
  function schedule(runId) {
    const cur = pending.get(runId);
    if (cur) {
      cur.again = true;
      return cur.running;
    }
    const entry = { again: false, running: null };
    entry.running = (async () => {
      try {
        do {
          entry.again = false;
          await recompute(runId);
        } while (entry.again);
      } finally {
        pending.delete(runId);
      }
    })();
    pending.set(runId, entry);
    return entry.running;
  }

  /**
   * Hooks into the stream hub: every 'service.status' / 'plan.updated' published for a run
   * recomputes its layout. SSE frames carry no runId, so the hub's publish is wrapped.
   * @returns {boolean} whether a hub was available
   */
  function attach() {
    const hub = ctx.hub;
    if (detachFn) return true;
    if (!hub || typeof hub.publish !== 'function') return false;
    const original = hub.publish;
    const wrapped = function publish(runId, type, data) {
      const out = original.call(this, runId, type, data);
      if (runId && runId !== '*') {
        if (TRIGGER_TYPES.has(type) && ctx.store) schedule(runId).catch(() => {});
        else if (type === 'run.status' && data?.status === 'deleted') state.delete(runId);
      }
      return out;
    };
    hub.publish = wrapped;
    detachFn = () => {
      if (hub.publish === wrapped) hub.publish = original;
      detachFn = null;
    };
    return true;
  }

  function detach() {
    detachFn?.();
  }

  /** Resolves once every scheduled recomputation finished (tests). */
  async function idle() {
    while (pending.size) await Promise.allSettled([...pending.values()].map((p) => p.running));
  }

  function forget(runId) {
    state.delete(runId);
  }

  return { get, recompute, setOverrides, attach, detach, idle, forget };
}
