// Recompiles one service's plan with new simulation settings / Target versions (M3 §S7).
//
// recompileService() is shared by the recompile route (POST .../plan/recompile) and by flows that approve a newer
// Target found by the Designer watcher. It keeps the run topology and the service's resolved S (the supported
// version recorded on services.serves[], which may come from a runtime metadata recompile), re-reads T (or the
// requested `targetVersions`), compiles revision + 1, saves it, pushes `plan.updated` to the proxy and publishes SSE.
import { parseConfig } from '@airsim/shared/config-schema';
import { HttpError } from '../errors.js';
import { resolveSupportedVersion } from '../metadata/index.js';
import { compilePlan } from '../compiler/index.js';
import {
  buildDeclaration,
  isPassthrough,
  markDraftTargets,
  resolveCompatRules,
  targetRecordFields,
} from './prepare.js';

const lower = (s) => String(s ?? '').toLowerCase();
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Run statuses in which a recompiled plan can be applied (the proxy is up or about to fetch its plan). */
export const RECOMPILE_STATUSES = new Set(['starting', 'running', 'degraded']);

// Serializes recompiles per service (route and watcher approvals may race) within one application context.
const chainsByCtx = new WeakMap();

function serialize(ctx, key, fn) {
  const holder = ctx && typeof ctx === 'object' ? ctx : serialize;
  if (!chainsByCtx.has(holder)) chainsByCtx.set(holder, new Map());
  const chains = chainsByCtx.get(holder);
  const prev = chains.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  chains.set(key, tail);
  tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return next;
}

/**
 * Merges a simulation patch (top-level keys replace) into the service's stored simulation and validates the result
 * with the config schema (the run config is re-parsed with the merged settings).
 * @param {object} config Stored (normalized) run config.
 * @param {number} index Index of the service in config.services.
 * @param {object} patch Raw simulation settings (config syntax, e.g. latency: { fixedMs: '20ms' }).
 * @returns {object} Normalized simulation settings.
 * @throws {HttpError} 400 bad-request (not an object), 422 config-invalid { errors }.
 */
export function mergeSimulation(config, index, patch) {
  if (!isObj(patch)) throw new HttpError(400, 'bad-request', 'simulation must be an object');
  const services = Array.isArray(config?.services) ? config.services : [];
  const svc = services[index];
  if (!svc) throw new HttpError(422, 'config-invalid', 'the service is not part of the run config; simulation cannot be changed');
  const merged = { ...(isObj(svc.simulation) ? svc.simulation : {}), ...patch };
  const candidate = { ...config, services: services.map((s, i) => (i === index ? { ...s, simulation: merged } : s)) };
  const r = parseConfig(candidate);
  const prefix = `services[${index}].simulation`;
  const own = (r.errors || []).filter((e) => {
    const p = String(e?.path ?? '');
    return p === prefix || p.startsWith(`${prefix}.`) || p.startsWith(`${prefix}[`);
  });
  if (own.length) {
    throw new HttpError(422, 'config-invalid', `invalid simulation settings: ${own.map((e) => `${e.path}: ${e.message}`).join('; ')}`, {
      errors: own,
    });
  }
  // Other parts of an old stored config may not re-validate; the simulation itself is valid, keep it as merged.
  return r.ok ? r.config.services[index].simulation : merged;
}

/** Whether the run config allows the Designer working copy for a protocol (protocols[].allowDraft). */
function draftAllowed(run, record) {
  if (record?.allowDraft === true) return true;
  return (run?.config?.protocols || []).some((p) => p?.allowDraft === true && (
    p.ref === record?.protocolId || lower(p.ref) === lower(record?.name) || lower(p.ref) === lower(record?.protocol)));
}

/**
 * Maps the `targetVersions` keys (protocol id, name or the serve's protocol text) to serve records.
 * @returns {Map<string, string>} protocolId -> requested version.
 */
function targetRequests(run, records, targetVersions) {
  const out = new Map();
  if (targetVersions === undefined || targetVersions === null) return out;
  if (!isObj(targetVersions)) throw new HttpError(400, 'bad-request', 'targetVersions must be an object { "<protocolId>": "<version>" }');
  for (const [key, value] of Object.entries(targetVersions)) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new HttpError(400, 'bad-request', `targetVersions["${key}"] must be a version string`);
    }
    const record = records.find((r) => r?.protocolId && (r.protocolId === key || lower(r.name) === lower(key) || lower(r.protocol) === lower(key)));
    if (!record) throw new HttpError(422, 'protocol-not-served', `the service does not serve protocol "${key}"`, { protocol: key });
    const version = value.trim();
    if (version === 'current' && !draftAllowed(run, record)) {
      throw new HttpError(422, 'draft-not-allowed', `"${record.name}": the Designer working copy needs allowDraft: true on the protocols entry`, {
        protocol: key,
      });
    }
    out.set(record.protocolId, version);
  }
  return out;
}

/** Same Target? (version + draft revision). */
function sameTarget(a, b) {
  return a?.targetVersion === b?.targetVersion && !!a?.targetDraft === !!b?.targetDraft
    && (a?.targetDraftRevision ?? null) === (b?.targetDraftRevision ?? null);
}

/**
 * Compiles a new plan of one service (no side effects).
 * @param {object} ctx { catalog, compat?, log? }
 * @param {{ run: object, service: object, svcCfg: object, serviceIndex: number, prevPlan: object|null,
 *   revision: number, simulation: object, requests: Map<string, string> }} input
 * @returns {Promise<{ plan: object, serveRecords: object[], changed: string[] }>} changed = protocolIds whose T changed.
 */
export async function compileServicePlan(ctx, { run, service, svcCfg, serviceIndex, prevPlan, revision, simulation, requests }) {
  const { catalog } = ctx;
  if (!catalog) throw new HttpError(503, 'catalog-unavailable', 'the Protocol Designer catalog is not available');
  const warnings = [];
  const compat = await resolveCompatRules(ctx, run.config, (w) => warnings.push(w));
  const records = Array.isArray(service.serves) ? service.serves : [];
  const compilerServes = [];
  const serveRecords = [];
  const changed = [];
  const used = new Set();

  for (const serve of svcCfg.serves || []) {
    const idx = records.findIndex((r, i) => !used.has(i) && r?.protocol === serve.protocol && r?.port === serve.port);
    const at = idx >= 0 ? idx : records.findIndex((r, i) => !used.has(i) && r?.protocol === serve.protocol);
    if (at >= 0) used.add(at);
    const record = at >= 0 ? records[at] : null;
    if (isPassthrough(serve) || !record?.protocolId) {
      serveRecords.push(record ?? { protocol: serve.protocol, type: lower(serve.protocol), port: serve.port });
      continue;
    }
    const pWarn = (w) => warnings.push({ protocol: serve.protocol, ...w });
    const protocolId = record.protocolId;

    // S stays as resolved for the running Target.
    const sVersion = record.supportedVersion;
    const S = !service.virtual && sVersion && sVersion !== 'none' ? await catalog.getVersion(protocolId, sVersion) : null;

    // T: requested version, else the current Target (a draft re-reads the working copy).
    const requested = requests.get(protocolId);
    let T;
    let targetSpecified = record.targetSpecified !== false;
    let targetRequested = record.targetRequested;
    if (requested !== undefined) {
      T = await catalog.getVersion(protocolId, requested);
      targetSpecified = true;
      targetRequested = requested;
    } else if (record.targetDraft) {
      T = await catalog.getVersion(protocolId, 'current');
    } else if (!targetSpecified && S) {
      T = S;
    } else {
      T = await catalog.getVersion(protocolId, record.targetVersion);
      targetSpecified = true;
    }

    let declared;
    if (!service.virtual && service.metadata) {
      const released = typeof catalog.releasedVersionStrings === 'function' ? await catalog.releasedVersionStrings(protocolId) : [];
      const resolved = resolveSupportedVersion({ serve, metadata: service.metadata, compat, released });
      declared = await buildDeclaration(catalog, protocolId, resolved.declared, pWarn);
    }

    compilerServes.push({
      protocolId,
      name: record.name,
      type: record.type,
      port: serve.port,
      supported: S,
      target: T,
      ...(serve.basePath !== undefined && { basePath: serve.basePath }),
      ...(serve.targetBasePath !== undefined && { targetBasePath: serve.targetBasePath }),
      targetSpecified,
      ...(serve.scope !== undefined && { scope: serve.scope }),
      ...(declared && { declared }),
    });
    const { targetRequested: _r, targetDraft: _d, targetDraftRevision: _dr, allowDraft: _a, declared: _dc, ...rest } = record;
    const next = {
      ...rest,
      supportedVersionDocId: S?.versionDocId ?? record.supportedVersionDocId ?? null,
      targetVersion: T.version,
      targetVersionDocId: T.versionDocId ?? null,
      targetSpecified,
      ...targetRecordFields(T, { requested: targetRequested, allowDraft: record.allowDraft === true }),
      ...(declared && { declared: { kind: declared.kind, selectors: declared.selectors, featuresVersion: declared.featuresVersion, source: declared.source } }),
    };
    if (!sameTarget(record, next)) changed.push(protocolId);
    serveRecords.push(next);
  }
  // Records without a matching config serve (should not happen) are kept unchanged.
  records.forEach((r, i) => {
    if (!used.has(i)) serveRecords.push(r);
  });

  const services = run.config?.services || [];
  const plan = await compilePlan({
    runId: run._id ?? service.runId,
    serviceId: service.serviceId,
    serviceIndex: Math.max(0, serviceIndex),
    revision,
    ...(prevPlan?.designerVersion ? { designerVersion: prevPlan.designerVersion } : {}),
    simulation: simulation || {},
    capture: svcCfg.capture || prevPlan?.capture || {},
    proxy: svcCfg.proxy || {},
    healthcheck: svcCfg.healthcheck ?? prevPlan?.system?.health ?? undefined,
    ...(prevPlan?.system?.metaEndpoint || service.metadata?.metaEndpoint
      ? { metaEndpoint: prevPlan?.system?.metaEndpoint || service.metadata.metaEndpoint }
      : {}),
    systemPaths: [...new Set((svcCfg.serves || []).flatMap((s) => s.systemPaths || []))],
    topology: {
      ingress: prevPlan?.ingress,
      egress: prevPlan?.egress,
      peers: prevPlan?.peers,
      ctlGateway: prevPlan?.ctlGateway,
    },
    serves: compilerServes,
    tcpServes: svcCfg.serves || [],
  });
  // The DNS stub names (§P5, §S5) depend on the run topology, which a recompile does not change: keep them.
  if (prevPlan?.system?.dnsStub) plan.system = { ...(plan.system || {}), dnsStub: prevPlan.system.dnsStub };
  // The external egress plan (M4 §P) is fixed at run start: keep it too.
  if (prevPlan?.system?.externalEgress) plan.system = { ...(plan.system || {}), externalEgress: prevPlan.system.externalEgress };
  markDraftTargets(plan, compilerServes);
  plan.warnings = [...warnings, ...(plan.warnings || [])];
  if (services.length && serviceIndex < 0) plan.warnings.push({ code: 'service-config-missing', message: 'service not found in the run config' });
  return { plan, serveRecords, changed };
}

function publish(ctx, runId, type, data) {
  try {
    ctx.hub?.publish?.(runId, type, data);
  } catch (err) {
    ctx.log?.warn?.({ err: err?.message }, 'hub publish failed');
  }
}

function sendPlanUpdated(ctx, runId, serviceId, revision) {
  const control = ctx.ingest?.control ?? ctx.localControl;
  if (typeof control?.send !== 'function') return;
  try {
    Promise.resolve(control.send(runId, serviceId, { type: 'plan.updated', revision })).catch((err) => {
      // The proxy also polls GET /plans/:serviceId (ETag) while the control channel is down.
      ctx.log?.warn?.({ runId, serviceId, err: err?.message }, 'plan.updated delivery failed');
    });
  } catch (err) {
    ctx.log?.warn?.({ runId, serviceId, err: err?.message }, 'plan.updated delivery failed');
  }
}

/** targetUpdate entries that a new Target resolves (their protocol's T changed) are cleared. */
function clearedTargetUpdates(service, changed) {
  const patch = {};
  if (!changed.length) return patch;
  const hit = (u) => u && changed.includes(u.protocolId);
  if (hit(service.targetUpdate)) patch.targetUpdate = null;
  if (Array.isArray(service.targetUpdates) && service.targetUpdates.some(hit)) {
    patch.targetUpdates = service.targetUpdates.filter((u) => !hit(u));
  }
  return patch;
}

/**
 * Recompiles a service plan: saves revision +1, pushes plan.updated to the proxy and publishes SSE.
 * With dryRun the plan is only compiled and returned as { preview }.
 * `simulation` is a partial simulation block (top-level keys replace the stored ones) validated with the config
 * schema and stored in the run config; `targetVersions` maps a protocol (id, name or serve protocol text) to an exact
 * version, 'latest', 'latest-pre' or 'current' (working copy; needs allowDraft).
 * @param {object} ctx Application context (store, catalog, ingest, hub, config).
 * @param {string} runId
 * @param {string} serviceId
 * @param {{ simulation?: object, targetVersions?: Record<string, string>, dryRun?: boolean, actor?: object }} [opts]
 * @returns {Promise<{ revision: number, plan: object } | { preview: object }>}
 * @throws {HttpError} 404 run-not-found / service-not-found / plan-not-found, 409 run-not-active / run-archived /
 *   service-swapping, 400 bad-request, 422 config-invalid / protocol-not-served / draft-not-allowed,
 *   404 version-not-found.
 */
export async function recompileService(ctx, runId, serviceId, opts = {}) {
  const { store } = ctx || {};
  if (!store) throw new HttpError(503, 'store-unavailable', 'the run store is not available');
  const dryRun = opts?.dryRun === true;
  const work = async () => {
    const run = await store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    const service = await store.services.get(runId, serviceId);
    if (!service || service.role === 'driver' || serviceId === 'driver') {
      throw new HttpError(404, 'service-not-found', `Service ${serviceId} not found in run ${runId}`);
    }
    if (!dryRun) {
      if (run.archived) throw new HttpError(409, 'run-archived', `Run ${runId} is archived (read-only)`);
      if (!RECOMPILE_STATUSES.has(run.status)) throw new HttpError(409, 'run-not-active', `Run ${runId} is ${run.status}`);
      if (service.status === 'swapping') throw new HttpError(409, 'service-swapping', `Service ${serviceId} is being swapped`);
    }
    const prevPlan = await store.plans.latest(runId, serviceId);
    if (!prevPlan) throw new HttpError(404, 'plan-not-found', `Service ${serviceId} has no plan yet`);

    const services = run.config?.services || [];
    const serviceIndex = services.findIndex((s) => s?.id === serviceId);
    const svcCfg = serviceIndex >= 0 ? services[serviceIndex] : {};
    const hasSimulation = opts?.simulation !== undefined && opts?.simulation !== null;
    const simulation = hasSimulation ? mergeSimulation(run.config, serviceIndex, opts.simulation) : svcCfg.simulation || {};
    const requests = targetRequests(run, Array.isArray(service.serves) ? service.serves : [], opts?.targetVersions);

    const revision = Math.max(prevPlan.revision ?? 0, service.planRevision ?? 0) + 1;
    const { plan, serveRecords, changed } = await compileServicePlan(ctx, {
      run, service, svcCfg, serviceIndex, prevPlan, revision, simulation, requests,
    });
    if (dryRun) return { preview: plan };

    await store.plans.save(plan);
    const recompiledAt = new Date();
    await store.services.upsert(runId, serviceId, {
      planRevision: revision,
      serves: serveRecords,
      lastRecompile: {
        revision,
        at: recompiledAt,
        ...(hasSimulation && { simulation: true }),
        ...(requests.size && { targetVersions: Object.fromEntries(requests) }),
        ...(opts?.actor && { actor: opts.actor }),
      },
      ...clearedTargetUpdates(service, changed),
    });
    if (hasSimulation && serviceIndex >= 0) {
      // Later recompiles (and runtime metadata recompiles) start from the new settings.
      await store.runs.update(runId, { [`config.services.${serviceIndex}.simulation`]: simulation });
    }
    sendPlanUpdated(ctx, runId, serviceId, revision);
    publish(ctx, runId, 'plan.updated', {
      serviceId,
      revision,
      reason: 'recompile',
      ...(changed.length && { targets: serveRecords.filter((r) => changed.includes(r.protocolId)).map((r) => ({ protocolId: r.protocolId, version: r.targetVersion, ...(r.targetDraft && { draft: true }) })) }),
    });
    ctx.log?.info?.({ runId, serviceId, revision, changed }, 'plan recompiled');
    return { revision, plan };
  };
  return serialize(ctx, `${runId}:${serviceId}`, work);
}
