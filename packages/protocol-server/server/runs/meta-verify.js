// Runtime metadata verification (FR-2.3) and plan recompilation (FR-5.5).
//
// The air-proxy probes the Target's metadata endpoint once the Target is healthy and posts the
// result to /ingest/v1/probe/meta. verify() compares it with the metadata read before start
// (service.metadata, written by the controller from prepareRun) and on a difference either fails
// the service (strictMetadata) or recompiles the service plan with the runtime metadata as source
// 'endpoint', saves it as the next revision and pushes plan.updated to the proxy.
import { normalizeVersion } from '@airsim/shared/semver';
import { readImageMetadata, resolveSupportedVersion } from '../metadata/index.js';
import { compilePlan } from '../compiler/index.js';
import { buildDeclaration, isPassthrough, resolveCompatRules, resolvedByLabel } from './prepare.js';

const lower = (s) => String(s ?? '').toLowerCase();
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const FINISHED = new Set(['stopped', 'stopping', 'failed']);

function versionText(v) {
  if (v === undefined || v === null || v === '') return null;
  return normalizeVersion(String(v)) ?? String(v);
}

/**
 * Differences between prepared and runtime metadata.
 * Compares serverName, releaseVersion and each protocol's version (matched by name, case-insensitive).
 * Fields missing from the runtime document are not compared.
 * @param {object|null} prepared service.metadata
 * @param {object} runtime air-meta/v1 document
 * @returns {Array<{ field: string, prepared: any, runtime: any }>}
 */
export function metadataDiff(prepared, runtime) {
  const fields = [];
  if (!isObj(runtime)) return fields;
  const p = prepared || {};
  if (runtime.serverName !== undefined && runtime.serverName !== null && runtime.serverName !== (p.serverName ?? null)) {
    fields.push({ field: 'serverName', prepared: p.serverName ?? null, runtime: runtime.serverName });
  }
  const rv = runtime.releaseVersion ?? runtime.version;
  if (rv !== undefined && rv !== null && versionText(rv) !== versionText(p.releaseVersion)) {
    fields.push({ field: 'releaseVersion', prepared: p.releaseVersion ?? null, runtime: rv });
  }
  if (Array.isArray(runtime.protocols)) {
    const prepList = Array.isArray(p.protocols) ? p.protocols : [];
    const seen = new Set();
    for (const rp of runtime.protocols) {
      if (!isObj(rp) || typeof rp.name !== 'string' || !rp.name) continue;
      const key = lower(rp.name);
      if (seen.has(key)) continue;
      seen.add(key);
      const pp = prepList.find((x) => lower(x?.name) === key);
      if (versionText(rp.version) !== versionText(pp?.version)) {
        fields.push({ field: `protocols[${pp?.name ?? rp.name}].version`, prepared: pp?.version ?? null, runtime: rp.version ?? null });
      }
    }
    for (const pp of prepList) {
      if (!pp?.name || seen.has(lower(pp.name))) continue;
      fields.push({ field: `protocols[${pp.name}].version`, prepared: pp.version ?? null, runtime: null });
    }
  }
  return fields;
}

const sameFields = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/**
 * Builds the metadata record (readImageMetadata shape) from the runtime endpoint document.
 * Reuses readImageMetadata's validation/normalization; sources become 'endpoint'.
 */
function endpointMetadata(prepared, runtime) {
  const merged = {
    serverName: runtime.serverName ?? prepared?.serverName,
    releaseVersion: runtime.releaseVersion ?? runtime.version ?? prepared?.releaseVersion,
    protocols: Array.isArray(runtime.protocols) ? runtime.protocols : prepared?.protocols ?? [],
    metaEndpoint: prepared?.metaEndpoint ?? null,
  };
  const inspect = { Os: prepared?.platform?.split('/')[0], Architecture: prepared?.platform?.split('/')[1], Id: prepared?.imageId };
  const m = readImageMetadata(inspect, { metadataOverride: true, override: merged });
  return {
    ...m,
    platform: prepared?.platform ?? m.platform,
    imageId: prepared?.imageId ?? m.imageId,
    sources: { serverName: 'endpoint', releaseVersion: 'endpoint', protocols: m.protocols.length ? 'endpoint' : null },
    unverified: false,
  };
}

/**
 * Creates the runtime metadata verifier.
 * @param {object} ctx { store, catalog, hub, log, ingest?, controller?, localControl? }
 *   ctx.ingest.control.send is resolved at call time; ctx.localControl is the fallback used by the
 *   ingest module itself (ctx.ingest may not be assigned yet when it is created).
 * @returns {{ verify(runId: string, serviceId: string, runtimeMetadata: object): Promise<object> }}
 */
export function createMetaVerifier(ctx) {
  const log = ctx.log || {};
  const chains = new Map(); // runId:serviceId -> Promise (serializes verifications per service)

  function publish(runId, type, data) {
    try {
      ctx.hub?.publish?.(runId, type, data);
    } catch (err) {
      log.warn?.({ err: err?.message }, 'hub publish failed');
    }
  }

  async function failService(runId, serviceId, reason, extra) {
    const viaController = ctx.controller?.setServiceStatus;
    if (typeof viaController === 'function') {
      await viaController(runId, serviceId, 'failed', reason, extra);
      return;
    }
    await ctx.store.services.upsert(runId, serviceId, { status: 'failed', statusReason: reason, statusAt: new Date(), ...extra });
    publish(runId, 'service.status', { serviceId, status: 'failed', reason, ...extra });
  }

  function sendControl(runId, serviceId, command) {
    const control = ctx.ingest?.control ?? ctx.localControl;
    if (typeof control?.send !== 'function') return;
    try {
      Promise.resolve(control.send(runId, serviceId, command)).catch((err) => {
        // The proxy also polls GET /plans/:serviceId (ETag) while the control channel is down.
        log.warn?.({ runId, serviceId, err: err?.message }, 'plan.updated delivery failed');
      });
    } catch (err) {
      log.warn?.({ runId, serviceId, err: err?.message }, 'plan.updated delivery failed');
    }
  }

  /** Recompiles one service plan with `metadata` as the metadata source. */
  async function recompile({ run, svcCfg, service, prevPlan, metadata, revision, fields }) {
    const { catalog } = ctx;
    const warnings = [];
    // Config compat rules first, then the server registry rules (§S4).
    const compat = await resolveCompatRules(ctx, run.config, (w) => warnings.push(w));
    const records = Array.isArray(service.serves) ? service.serves : [];
    const compilerServes = [];
    const serveRecords = [];
    for (const serve of svcCfg.serves || []) {
      const record = records.find((r) => r.protocol === serve.protocol && r.port === serve.port) || records.find((r) => r.protocol === serve.protocol);
      if (isPassthrough(serve) || !record?.protocolId) {
        serveRecords.push(record ?? { protocol: serve.protocol, type: lower(serve.protocol), port: serve.port });
        continue;
      }
      const pWarn = (w) => warnings.push({ protocol: serve.protocol, ...w });
      const protocolId = record.protocolId;
      const released = typeof catalog.releasedVersionStrings === 'function' ? await catalog.releasedVersionStrings(protocolId) : [];
      const resolved = resolveSupportedVersion({ serve, metadata, compat, released });
      for (const code of resolved.warnings || []) {
        pWarn({
          code,
          message: code === 'floor-version' ? `${record.name} ${resolved.floorOf} is not released; using floor version ${resolved.version}` : code,
        });
      }
      const S = resolved.version !== 'none' ? await catalog.getVersion(protocolId, resolved.version) : null;
      let T;
      let targetSpecified = record.targetSpecified !== false;
      // A Designer working-copy target (allowDraft + version: current) is re-read as 'current', not by its version string.
      const targetRef = record.targetDraft ? 'current' : record.targetVersion;
      if (targetSpecified) T = await catalog.getVersion(protocolId, targetRef);
      else if (S) T = S;
      else {
        T = await catalog.getVersion(protocolId, targetRef);
        targetSpecified = true;
      }
      const declared = await buildDeclaration(catalog, protocolId, resolved.declared, pWarn);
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
        ...(declared && { declared }),
      });
      const { floorOf: _f, declared: _d, ...rest } = record;
      serveRecords.push({
        ...rest,
        supportedVersion: resolved.version,
        supportedResolvedBy: resolved.version === 'none' ? 'none' : resolvedByLabel(resolved, compat),
        ...(resolved.floorOf && { floorOf: resolved.floorOf }),
        supportedVersionDocId: S?.versionDocId ?? null,
        targetVersion: T.version,
        targetVersionDocId: T.versionDocId ?? null,
        targetSpecified,
        ...(declared && { declared: { kind: declared.kind, selectors: declared.selectors, featuresVersion: declared.featuresVersion, source: declared.source } }),
      });
    }

    const services = run.config?.services || [];
    const plan = await compilePlan({
      runId: run._id ?? service.runId,
      serviceId: service.serviceId,
      serviceIndex: Math.max(0, services.indexOf(svcCfg)),
      revision,
      ...(prevPlan?.designerVersion ? { designerVersion: prevPlan.designerVersion } : {}),
      simulation: svcCfg.simulation || {},
      capture: svcCfg.capture || prevPlan?.capture || {},
      proxy: svcCfg.proxy || {},
      healthcheck: svcCfg.healthcheck ?? prevPlan?.system?.health ?? undefined,
      ...(prevPlan?.system?.metaEndpoint || metadata.metaEndpoint ? { metaEndpoint: prevPlan?.system?.metaEndpoint || metadata.metaEndpoint } : {}),
      systemPaths: [...new Set((svcCfg.serves || []).flatMap((s) => s.systemPaths || []))],
      topology: {
        ingress: prevPlan?.ingress,
        egress: prevPlan?.egress,
        peers: prevPlan?.peers,
        ctlGateway: prevPlan?.ctlGateway,
      },
      serves: compilerServes,
    });
    // The DNS stub names (§P5, §S5) depend on the run topology, which a recompile does not change: keep them.
    if (prevPlan?.system?.dnsStub) plan.system = { ...(plan.system || {}), dnsStub: prevPlan.system.dnsStub };
    // The external egress plan (M4 §P) is fixed at run start: keep it too.
    if (prevPlan?.system?.externalEgress) plan.system = { ...(plan.system || {}), externalEgress: prevPlan.system.externalEgress };
    plan.warnings = [
      ...warnings,
      ...(plan.warnings || []),
      {
        code: 'metadata-mismatch',
        message: `Runtime metadata differs from the image metadata (${fields.map((f) => f.field).join(', ')}); plan recompiled from the metadata endpoint`,
        fields,
      },
    ];
    return { plan, serveRecords };
  }

  async function verifyNow(runId, serviceId, runtimeMetadata) {
    if (!isObj(runtimeMetadata)) return { action: 'none', reason: 'no-metadata' };
    const { store } = ctx;
    const service = await store.services.get(runId, serviceId);
    if (!service || service.virtual || !service.metadata) return { action: 'none', reason: 'no-prepared-metadata' };
    const run = await store.runs.get(runId);
    if (!run || FINISHED.has(run.status)) return { action: 'none', reason: 'run-not-active' };

    const fields = metadataDiff(service.metadata, runtimeMetadata);
    if (!fields.length) return { action: 'none', fields };
    // Same mismatch already handled (e.g. probe again after a Target restart): nothing changes.
    if (service.metadataMismatch && sameFields(service.metadataMismatch.fields, fields)) {
      return { action: 'none', reason: 'already-handled', fields };
    }

    const svcCfg = (run.config?.services || []).find((s) => s.id === serviceId) || {};
    const prevPlan = await store.plans.latest(runId, serviceId);
    const prevRevision = prevPlan?.revision ?? service.planRevision ?? 1;

    if (svcCfg.strictMetadata === true) {
      const metadataMismatch = { fields, action: 'failed', planRevision: prevRevision };
      await store.services.upsert(runId, serviceId, { metadataMismatch });
      await failService(runId, serviceId, 'metadata-mismatch');
      publish(runId, 'alert', { kind: 'metadata-mismatch', serviceId, fields, action: 'failed' });
      log.warn?.({ runId, serviceId, fields }, 'metadata mismatch: service failed (strictMetadata)');
      return { action: 'failed', fields };
    }

    let metadata;
    try {
      metadata = endpointMetadata(service.metadata, runtimeMetadata);
    } catch (err) {
      await store.services.upsert(runId, serviceId, { runtimeMetadataError: `metadata-invalid: ${err.message}` });
      log.warn?.({ runId, serviceId, err: err.message }, 'runtime metadata invalid; plan not recompiled');
      return { action: 'none', reason: 'metadata-invalid', fields };
    }

    const revision = prevRevision + 1;
    let compiled;
    try {
      compiled = await recompile({ run, svcCfg, service, prevPlan, metadata, revision, fields });
    } catch (err) {
      // The runtime S can invalidate the config (e.g. a trigger on a message that is no longer added): keep the
      // current plan, record why and tell the GUI instead of failing the probe report.
      const error = { code: err.code || 'recompile-failed', message: err.message, ...(err.details ? { details: err.details } : {}) };
      const metadataMismatch = { fields, action: 'recompile-failed', planRevision: prevRevision, error };
      await store.services.upsert(runId, serviceId, { metadataMismatch });
      publish(runId, 'alert', { kind: 'metadata-mismatch', serviceId, fields, action: 'recompile-failed', error });
      log.warn?.({ runId, serviceId, fields, err: err.message }, 'metadata mismatch: plan recompile failed');
      return { action: 'recompile-failed', fields, error };
    }
    const { plan, serveRecords } = compiled;
    await store.plans.save(plan);
    const metadataMismatch = { fields, action: 'recompiled', planRevision: revision };
    await store.services.upsert(runId, serviceId, {
      planRevision: revision,
      serves: serveRecords,
      runtimeMetadataSources: metadata.sources,
      metadataMismatch,
    });
    sendControl(runId, serviceId, { type: 'plan.updated', revision });
    publish(runId, 'plan.updated', { serviceId, revision });
    publish(runId, 'alert', { kind: 'metadata-mismatch', serviceId, fields, action: 'recompiled', planRevision: revision });
    log.warn?.({ runId, serviceId, fields, revision }, 'metadata mismatch: plan recompiled');
    return { action: 'recompiled', fields, revision };
  }

  return {
    /**
     * Verifies runtime metadata of one service; serialized per service.
     * @returns {Promise<{ action: 'none'|'failed'|'recompiled', fields?: object[], revision?: number, reason?: string }>}
     */
    verify(runId, serviceId, runtimeMetadata) {
      const key = `${runId}:${serviceId}`;
      const prev = chains.get(key) || Promise.resolve();
      const next = prev.catch(() => {}).then(() => verifyNow(runId, serviceId, runtimeMetadata));
      const tail = next.catch(() => {});
      chains.set(key, tail);
      tail.then(() => {
        if (chains.get(key) === tail) chains.delete(key);
      });
      return next;
    },
  };
}
