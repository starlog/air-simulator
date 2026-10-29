// Run preparation: protocol snapshots, image inspection, metadata / S resolution, topology and plans.
// Used both by the Run Controller (real runs) and by the dry-run plan preview.
import { HttpError } from '../errors.js';
import { readImageMetadata, resolveSupportedVersion } from '../metadata/index.js';
import { compilePlan } from '../compiler/index.js';
import { planTopology } from './topology.js';

/** Serve protocols that are not Designer protocols (no S/T resolution, decision passthrough). */
export const PASSTHROUGH_PROTOCOLS = new Set(['http', 'tcp']);

/** Whether a serves entry is a passthrough (http/tcp) entry. */
export function isPassthrough(serve) {
  return PASSTHROUGH_PROTOCOLS.has(String(serve?.protocol ?? '').toLowerCase());
}

const lower = (s) => String(s ?? '').toLowerCase();
const nonEmpty = (v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== '');
const asList = (v) => (Array.isArray(v) ? v : nonEmpty(v) ? [v] : []);

/** Whether an image inspect result declares a HEALTHCHECK. */
export function imageHasHealthcheck(inspect) {
  const test = inspect?.Config?.Healthcheck?.Test;
  return Array.isArray(test) && test.length > 0 && test[0] !== 'NONE';
}

/** Converts config compat rules ({ releaseRange, protocolVersion }) to the resolver format. */
export function compatRules(config) {
  return (config?.compat || []).map((r) => ({
    serverName: r.serverName,
    protocol: r.protocol,
    range: r.releaseRange ?? r.range,
    supportedVersion: r.protocolVersion ?? r.supportedVersion,
  }));
}

function withService(err, serviceId, extra = {}) {
  if (err instanceof HttpError) {
    return new HttpError(err.status, err.code, `service ${serviceId}: ${err.message}`, { ...(err.details || {}), serviceId, ...extra });
  }
  return err;
}

/** Resolves config.protocols[] to target snapshots. */
async function resolveTargets(catalog, config) {
  const out = [];
  for (const p of config.protocols || []) {
    const snap = await catalog.getVersion(p.ref, p.version);
    out.push({ ref: p.ref, requested: p.version, snap });
  }
  return out;
}

function findTarget(targets, protocol) {
  const key = lower(protocol);
  return (
    targets.find((t) => t.snap.protocolId === protocol) ||
    targets.find((t) => lower(t.snap.name) === key) ||
    targets.find((t) => lower(t.ref) === key) ||
    null
  );
}

async function protocolIdOf(catalog, protocol) {
  if (typeof catalog.resolveProtocol === 'function') {
    const p = await catalog.resolveProtocol(protocol);
    return { protocolId: p._id ?? p.protocolId, name: p.name, type: p.type };
  }
  const latest = await catalog.getVersion(protocol, 'latest');
  return { protocolId: latest.protocolId, name: latest.name, type: latest.type };
}

/** Builds the compiler declaration from the resolver's `declared` block. */
export async function buildDeclaration(catalog, protocolId, declared, warn) {
  if (!declared) return undefined;
  const hasExtra = nonEmpty(declared.extraFeatures);
  const hasPending = nonEmpty(declared.pendingFeatures);
  if (!hasExtra && !hasPending) return undefined;
  const decl = {
    kind: hasExtra ? 'extra' : 'pending',
    selectors: asList(hasExtra ? declared.extraFeatures : declared.pendingFeatures),
    source: declared.source || 'config',
    ...(declared.declaredBasePath !== undefined && declared.declaredBasePath !== null && { declaredBasePath: declared.declaredBasePath }),
  };
  if (hasExtra) {
    decl.featuresVersion = declared.featuresVersion;
    if (declared.featuresVersion) {
      try {
        decl.featuresSnapshot = await catalog.getVersion(protocolId, declared.featuresVersion);
      } catch (err) {
        warn({ code: 'features-version-unavailable', message: `featuresVersion ${declared.featuresVersion} could not be loaded: ${err.message}` });
      }
    }
  }
  return decl;
}

/**
 * Prepares a Run (or a dry-run preview) from an already parsed/normalized config.
 * @param {object} ctx { config, catalog, docker, log }.
 * @param {object} config Normalized config (parseConfig result .config).
 * @param {{ runId?: string, dryRun?: boolean, usedSubnets?: string[] }} [opts]
 * @returns {Promise<{ runId: string, dryRun: boolean, topology: object, protocols: object[],
 *   proxyImage: { ref: string, id: string|null }, services: object[], warnings: object[] }>}
 * @throws {HttpError} images-missing, metadata-*, supported-version-*, topology-invalid, protocol/version-not-found,
 *   config-invalid (422, invalid simulation.triggers).
 */
export async function prepareRun(ctx, config, { runId, dryRun = false, usedSubnets = [] } = {}) {
  const { catalog, docker } = ctx;
  const id = runId || 'dry-run';
  const warnings = [];
  const services = config.services || [];

  // 1. Target snapshots.
  const targets = await resolveTargets(catalog, config);

  // 2. Images (collect every missing ref before failing).
  const inspects = new Map();
  const missing = [];
  for (const svc of services) {
    if (svc.virtual) continue;
    const inspect = await docker.imageInspect(svc.image);
    if (!inspect) missing.push({ ref: svc.image, serviceId: svc.id });
    else inspects.set(svc.id, inspect);
  }
  const proxyRef = ctx.config?.proxyImage;
  let proxyInspect = null;
  if (proxyRef) {
    proxyInspect = await docker.imageInspect(proxyRef);
    if (!proxyInspect) {
      if (dryRun) warnings.push({ code: 'proxy-image-missing', message: `air-proxy image ${proxyRef} is not available on the server docker` });
      else missing.push({ ref: proxyRef, role: 'proxy' });
    }
  }
  if (missing.length) {
    const refs = [...new Set(missing.map((m) => m.ref))];
    throw new HttpError(
      422,
      'images-missing',
      `Images not found on the server docker: ${refs.join(', ')}. Push them with \`airsim image push <ref>\`.`,
      { images: refs, missing, hint: refs.map((r) => `airsim image push ${r}`) },
    );
  }

  // 3. Metadata, S / T snapshots and compiler inputs per service.
  const compat = compatRules(config);
  const releasedCache = new Map();
  const released = async (protocolId) => {
    if (!releasedCache.has(protocolId)) {
      releasedCache.set(protocolId, typeof catalog.releasedVersionStrings === 'function' ? await catalog.releasedVersionStrings(protocolId) : []);
    }
    return releasedCache.get(protocolId);
  };
  const latestCache = new Map();

  const prepared = [];
  for (const svc of services) {
    const sWarn = (w) => warnings.push({ serviceId: svc.id, ...w });
    const inspect = inspects.get(svc.id) || null;
    const designerServes = (svc.serves || []).filter((s) => !isPassthrough(s));

    let metadata = null;
    if (!svc.virtual) {
      try {
        metadata = readImageMetadata(inspect, {
          metadataOverride: svc.metadataOverride,
          override: svc.metadata ? { ...svc.metadata, metaEndpoint: svc.metadata.endpoint } : undefined,
        });
      } catch (err) {
        // Passthrough-only services (e.g. a database) do not need AIR metadata.
        if (designerServes.length) throw withService(err, svc.id);
        sWarn({ code: err.code || 'metadata-missing', message: err.message });
      }
    }

    const serveRecords = [];
    const compilerServes = [];
    for (const serve of svc.serves || []) {
      if (isPassthrough(serve)) {
        serveRecords.push({ protocol: serve.protocol, type: lower(serve.protocol), port: serve.port });
        continue;
      }
      const pWarn = (w) => sWarn({ protocol: serve.protocol, ...w });
      try {
        const target = findTarget(targets, serve.protocol);
        const ident = target
          ? { protocolId: target.snap.protocolId, name: target.snap.name, type: target.snap.type }
          : await protocolIdOf(catalog, serve.protocol);

        let resolved = null;
        let S = null;
        if (!svc.virtual) {
          resolved = resolveSupportedVersion({ serve, metadata, compat, released: await released(ident.protocolId) });
          for (const code of resolved.warnings || []) {
            pWarn({
              code,
              message: code === 'floor-version'
                ? `${ident.name} ${resolved.floorOf} is not released; using floor version ${resolved.version}`
                : code,
            });
          }
          if (resolved.version !== 'none') S = await catalog.getVersion(ident.protocolId, resolved.version);
        }

        let T;
        let targetSpecified = true;
        if (target) T = target.snap;
        else if (S) {
          T = S; // compiler warns target-not-specified
          targetSpecified = false;
        } else {
          if (!latestCache.has(ident.protocolId)) latestCache.set(ident.protocolId, await catalog.getVersion(ident.protocolId, 'latest'));
          T = latestCache.get(ident.protocolId);
          pWarn({ code: 'target-latest', message: `"${ident.name}" is not listed in protocols:; using the latest release ${T.version} as target` });
        }

        const declared = resolved ? await buildDeclaration(catalog, ident.protocolId, resolved.declared, pWarn) : undefined;
        compilerServes.push({
          protocolId: ident.protocolId,
          name: ident.name,
          type: ident.type,
          port: serve.port,
          supported: S,
          target: T,
          ...(serve.basePath !== undefined && { basePath: serve.basePath }),
          ...(serve.targetBasePath !== undefined && { targetBasePath: serve.targetBasePath }),
          targetSpecified,
          ...(declared && { declared }),
        });
        serveRecords.push({
          protocol: serve.protocol,
          protocolId: ident.protocolId,
          name: ident.name,
          type: ident.type,
          port: serve.port,
          supportedVersion: svc.virtual ? 'none' : resolved.version,
          supportedResolvedBy: svc.virtual ? 'none' : resolved.version === 'none' ? 'none' : resolved.resolvedBy,
          ...(resolved?.floorOf && { floorOf: resolved.floorOf }),
          supportedVersionDocId: S?.versionDocId ?? null,
          targetVersion: T.version,
          targetVersionDocId: T.versionDocId ?? null,
          targetSpecified,
          ...(serve.basePath !== undefined && { basePath: serve.basePath }),
          ...(serve.targetBasePath !== undefined && { targetBasePath: serve.targetBasePath }),
          ...(declared && { declared: { kind: declared.kind, selectors: declared.selectors, featuresVersion: declared.featuresVersion, source: declared.source } }),
        });
      } catch (err) {
        throw withService(err, svc.id, { protocol: serve.protocol });
      }
    }

    prepared.push({
      svc,
      inspect,
      metadata,
      serveRecords,
      compilerServes,
      systemPaths: [...new Set((svc.serves || []).flatMap((s) => s.systemPaths || []))],
    });
  }

  // 4. Topology.
  const topology = planTopology({
    runId: id,
    services: services.map((s) => ({ id: s.id, virtual: !!s.virtual, serves: s.serves || [] })),
    pool: ctx.config?.subnetPool || undefined,
    usedSubnets,
    withDriver: true,
  });

  // 5. Plans (revision 1).
  const out = [];
  for (const p of prepared) {
    const { svc } = p;
    const topo = topology.services.find((t) => t.serviceId === svc.id);
    const plan = await compilePlan({
      runId: id,
      serviceId: svc.id,
      serviceIndex: services.indexOf(svc),
      revision: 1,
      simulation: svc.simulation || {},
      capture: svc.capture || {},
      proxy: svc.proxy || {},
      healthcheck: svc.healthcheck,
      ...(p.metadata?.metaEndpoint ? { metaEndpoint: p.metadata.metaEndpoint } : {}),
      systemPaths: p.systemPaths,
      topology: { ingress: topo.ingress, egress: topo.egress, peers: topo.peers, ctlGateway: topo.ctlGateway },
      serves: p.compilerServes,
    });
    for (const w of plan.warnings || []) warnings.push({ serviceId: svc.id, ...w });
    out.push({
      serviceId: svc.id,
      virtual: !!svc.virtual,
      image: svc.virtual
        ? null
        : {
            ref: svc.image,
            id: p.inspect?.Id ?? null,
            platform: p.inspect ? `${p.inspect.Os}/${p.inspect.Architecture}` : null,
            labels: p.inspect?.Config?.Labels || {},
            healthcheck: imageHasHealthcheck(p.inspect),
          },
      metadata: p.metadata,
      serves: p.serveRecords,
      plan,
      topology: topo,
    });
  }

  // Run-level protocol list (targets actually used).
  const protocols = [];
  const seen = new Set();
  for (const s of out) {
    for (const sv of s.serves) {
      if (!sv.protocolId || seen.has(sv.protocolId)) continue;
      seen.add(sv.protocolId);
      protocols.push({ protocolId: sv.protocolId, name: sv.name, type: sv.type, targetVersion: sv.targetVersion, versionDocId: sv.targetVersionDocId });
    }
  }
  for (const t of targets) {
    if (seen.has(t.snap.protocolId)) continue;
    seen.add(t.snap.protocolId);
    protocols.push({ protocolId: t.snap.protocolId, name: t.snap.name, type: t.snap.type, targetVersion: t.snap.version, versionDocId: t.snap.versionDocId ?? null });
  }

  return {
    runId: id,
    dryRun: !!dryRun,
    topology,
    protocols,
    proxyImage: { ref: proxyRef ?? null, id: proxyInspect?.Id ?? null },
    services: out,
    warnings,
  };
}
