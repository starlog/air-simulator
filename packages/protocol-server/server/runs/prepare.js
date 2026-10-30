// Run preparation: protocol snapshots, image inspection, metadata / S resolution, topology and plans.
// Used both by the Run Controller (real runs) and by the dry-run plan preview.
import { parseEgressRule } from '@airsim/shared/config-schema';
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

/**
 * Compat rules for S resolution (§S4, FR-2-C): the config `compat:` rules first, then the registry rules of
 * `ctx.compat.rulesFor()` (resolver format with `source: 'registry'`, `id`). The resolver picks the matching rule with
 * the highest lower bound and keeps definition order on ties, so a config rule wins a tie with a registry rule.
 * A registry failure is logged (and reported through `warn`) and resolution continues with the config rules only.
 * @param {object} ctx { compat?, log? }
 * @param {object} config Normalized run config.
 * @param {(w: object) => void} [warn]
 * @returns {Promise<object[]>}
 */
export async function resolveCompatRules(ctx, config, warn) {
  const fromConfig = compatRules(config);
  if (typeof ctx?.compat?.rulesFor !== 'function') return fromConfig;
  let registry = [];
  try {
    registry = (await ctx.compat.rulesFor({})) || [];
  } catch (err) {
    ctx.log?.warn?.({ err: err?.message }, 'compat registry unavailable; using config compat rules only');
    warn?.({ code: 'compat-registry-unavailable', message: `compat registry rules could not be loaded: ${err?.message || err}` });
    registry = [];
  }
  return [...fromConfig, ...registry.map((r) => ({ ...r, source: 'registry' }))];
}

/**
 * supportedResolvedBy of a resolution: `compat:<index>` of a registry rule becomes `compat:<registry rule id>`
 * (config rules keep their index).
 */
export function resolvedByLabel(resolved, compat) {
  const by = resolved?.resolvedBy;
  const m = /^compat:(\d+)$/.exec(String(by ?? ''));
  if (!m) return by;
  const rule = compat?.[Number(m[1])];
  return rule?.source === 'registry' && rule.id ? `compat:${rule.id}` : by;
}

const DOCKER_HUB = 'docker.io';

/**
 * Registry host of an image reference ('docker.io' when the first path component is not a host).
 * @param {string} ref
 * @returns {string}
 */
export function registryOf(ref) {
  const s = String(ref ?? '');
  const slash = s.indexOf('/');
  if (slash < 0) return DOCKER_HUB;
  const first = s.slice(0, slash);
  if (first === 'localhost' || first.includes('.') || first.includes(':')) return first.toLowerCase();
  return DOCKER_HUB;
}

/** Fully qualified form of a Docker Hub reference ('postgres:16' -> 'docker.io/library/postgres:16'). */
function qualifiedRef(ref) {
  const s = String(ref ?? '');
  if (registryOf(s) !== DOCKER_HUB || s.startsWith(`${DOCKER_HUB}/`)) return s;
  return s.includes('/') ? `${DOCKER_HUB}/${s}` : `${DOCKER_HUB}/library/${s}`;
}

/** Whether `ref` lies under the registry prefix (prefix boundary = end, '/', ':' or '@'). */
function underPrefix(ref, prefix) {
  if (!prefix || !ref.startsWith(prefix)) return false;
  if (ref.length === prefix.length || /[/:@]$/.test(prefix)) return true;
  return '/:@'.includes(ref[prefix.length]);
}

const normHost = (k) => String(k ?? '').trim().replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '').toLowerCase();

/**
 * Registry credentials for a ref from SIM_REGISTRY_AUTH (`{ "<registry>": { username, password } }`; keys may carry a
 * scheme or path, Docker Hub also matches 'index.docker.io').
 * @returns {{ username: string, password: string, serveraddress: string }|undefined}
 */
export function registryAuthFor(ref, registryAuth) {
  if (!registryAuth || typeof registryAuth !== 'object') return undefined;
  const registry = registryOf(ref);
  const aliases = registry === DOCKER_HUB ? [DOCKER_HUB, 'index.docker.io', 'registry-1.docker.io'] : [registry];
  for (const [key, cred] of Object.entries(registryAuth)) {
    if (!cred || typeof cred !== 'object') continue;
    if (!aliases.includes(normHost(key))) continue;
    return {
      username: cred.username,
      password: cred.password,
      serveraddress: registry === DOCKER_HUB ? 'https://index.docker.io/v1/' : registry,
    };
  }
  return undefined;
}

/**
 * Pull decision for a missing service image (§S5): pull only with `pullPolicy: ifNotPresent` and a ref under one of
 * the SIM_ALLOWED_REGISTRIES prefixes.
 * @param {string} ref image reference.
 * @param {string} [pullPolicy] 'never' (default) | 'ifNotPresent'.
 * @param {{ allowedRegistries?: string[]|string, registryAuth?: object }} [serverConfig]
 * @returns {{ pull: boolean, reason: 'policy-never'|'registry-not-allowed'|'allowed', registry: string,
 *   auth?: object }}
 */
export function pullDecision(ref, pullPolicy, serverConfig = {}) {
  const registry = registryOf(ref);
  if (pullPolicy !== 'ifNotPresent') return { pull: false, reason: 'policy-never', registry };
  const raw = serverConfig?.allowedRegistries;
  const prefixes = (Array.isArray(raw) ? raw : String(raw ?? '').split(','))
    .map((p) => String(p).trim())
    .filter(Boolean);
  const candidates = [...new Set([String(ref), qualifiedRef(ref)])];
  const allowed = prefixes.some((p) => candidates.some((c) => underPrefix(c, p)));
  if (!allowed) return { pull: false, reason: 'registry-not-allowed', registry };
  const auth = registryAuthFor(ref, serverConfig?.registryAuth);
  return { pull: true, reason: 'allowed', registry, ...(auth ? { auth } : {}) };
}

/**
 * Plan `system.dnsStub.names` of one service (§P5, §S5): every serviceId of the run -> the proxy svc IP of the
 * calling service (its sim IP for virtual services, which have no svc network). M4 §P: every allowed external host
 * of the service (`extraHosts`, wildcards kept as `*.example.com`) maps to the same IP.
 * @param {object} topology planTopology() result.
 * @param {string} serviceId calling service.
 * @param {string[]} [extraHosts] external host names (externalEgressOf(...).allow[].host).
 * @returns {Record<string, string>}
 */
export function dnsStubNames(topology, serviceId, extraHosts = []) {
  const self = topology?.services?.find((t) => t.serviceId === serviceId);
  const ip = self?.networks?.svc?.proxyIp ?? self?.networks?.sim?.ip;
  if (!ip) return {};
  const names = Object.fromEntries((topology.services || []).map((t) => [t.serviceId, ip]));
  for (const h of extraHosts || []) if (typeof h === 'string' && h && !(h in names)) names[h] = ip;
  return names;
}

// ── External egress (M4 §C, §P, §S7) ─────────────────────────────────────────

/**
 * The raw `egress.allow` entries of a service config (strings only; [] when absent).
 * @param {object} svcCfg service config.
 * @returns {string[]}
 */
export function egressAllowRules(svcCfg) {
  const allow = svcCfg?.egress?.allow;
  return Array.isArray(allow) ? allow.filter((r) => typeof r === 'string' && r !== '') : [];
}

/** Whether a service config allows external egress (non-empty `egress.allow`). */
export function hasExternalEgress(svcCfg) {
  return egressAllowRules(svcCfg).length > 0;
}

/**
 * Whether an egress.allow host is a private name (§S7): `host.docker.internal`, `localhost`, and names under
 * `.localhost`, `.local`, `.internal` or `.home.arpa` (wildcards are checked on the covered name).
 * @param {string} host host of a parsed rule (may start with `*.`).
 * @returns {boolean}
 */
export function isPrivateEgressHost(host) {
  const h = String(host ?? '').toLowerCase().replace(/^\*\./, '').replace(/\.$/, '');
  if (h === 'localhost' || h === 'host.docker.internal') return true;
  return /\.(localhost|local|internal|home\.arpa)$/.test(h) || h === 'internal' || h === 'local' || h === 'home.arpa';
}

/**
 * `plan.system.externalEgress` of one service (M4 §P): `{ allow: [{ host, ports }], allowPrivate }` with the rules
 * merged per host (first-seen host order, ports ascending), or null without `egress.allow`. Unparseable rules are
 * skipped (validateExternalEgress rejects them).
 * @param {object} svcCfg service config.
 * @param {{ allowPrivate?: boolean }} [o] server SIM_EGRESS_ALLOW_PRIVATE.
 * @returns {{ allow: Array<{ host: string, ports: number[] }>, allowPrivate: boolean } | null}
 */
export function externalEgressOf(svcCfg, { allowPrivate = false } = {}) {
  const rules = egressAllowRules(svcCfg);
  if (!rules.length) return null;
  const byHost = new Map();
  for (const rule of rules) {
    const r = parseEgressRule(rule);
    if (r.error) continue;
    if (!byHost.has(r.host)) byHost.set(r.host, new Set());
    for (const p of r.ports) byHost.get(r.host).add(p);
  }
  if (!byHost.size) return null;
  return {
    allow: [...byHost].map(([host, ports]) => ({ host, ports: [...ports].sort((a, b) => a - b) })),
    allowPrivate: allowPrivate === true,
  };
}

/**
 * Run document `externalEgress` (§S7): `[{ serviceId, hosts }]` for every service with `egress.allow` (hosts = the
 * configured entries as written, e.g. `api.example.com:443`); [] when no service allows external egress.
 * @param {object} config run config.
 * @returns {Array<{ serviceId: string, hosts: string[] }>}
 */
export function externalEgressSummary(config) {
  return (config?.services || [])
    .filter((s) => hasExternalEgress(s))
    .map((s) => ({ serviceId: s.id, hosts: egressAllowRules(s) }));
}

/**
 * Server-side check of `egress.allow` (§S7): private names (`host.docker.internal`, `.local`, `.internal`, ...)
 * need SIM_EGRESS_ALLOW_PRIVATE=true; entries the config schema would reject are refused too.
 * @param {object} config normalized run config.
 * @param {{ allowPrivate?: boolean }} [o]
 * @throws {HttpError} 400 config-invalid { path: 'services[i].egress.allow[j]', errors: [{ path, message }] }.
 */
export function validateExternalEgress(config, { allowPrivate = false } = {}) {
  const errors = [];
  (config?.services || []).forEach((svc, i) => {
    const allow = svc?.egress?.allow;
    if (!Array.isArray(allow)) return;
    allow.forEach((rule, j) => {
      const path = `services[${i}].egress.allow[${j}]`;
      const r = parseEgressRule(rule);
      if (r.error) errors.push({ path, message: r.error });
      else if (!allowPrivate && isPrivateEgressHost(r.host)) {
        errors.push({
          path,
          message: `"${r.host}" is a private name; external egress to private hosts requires the server setting SIM_EGRESS_ALLOW_PRIVATE=true`,
        });
      }
    });
  });
  if (errors.length) {
    throw new HttpError(400, 'config-invalid', `egress.allow: ${errors[0].message}`, { path: errors[0].path, errors });
  }
}

/**
 * Whether the proxy of a service runs the DNS stub: server SIM_DNS_STUB, or the service has `egress.allow`
 * (M4 §P: allowed external names resolve through the stub even when SIM_DNS_STUB is off).
 * @param {object} svcCfg service config.
 * @param {object} [serverConfig] ctx.config.
 * @returns {boolean}
 */
export function dnsStubFor(svcCfg, serverConfig) {
  return serverConfig?.dnsStub === true || hasExternalEgress(svcCfg);
}

/**
 * Adds the M4 §P system fields of one service to a freshly compiled plan: `system.dnsStub` (when dnsStubFor) and
 * `system.externalEgress` (when the service has `egress.allow`). A plan of a service without either stays as is.
 * @param {object} plan compilePlan result (mutated and returned).
 * @param {object} topology run topology.
 * @param {object} svcCfg service config.
 * @param {object} [serverConfig] ctx.config (dnsStub, egressAllowPrivate).
 * @returns {object} plan
 */
export function applySystemFields(plan, topology, svcCfg, serverConfig) {
  const external = externalEgressOf(svcCfg, { allowPrivate: serverConfig?.egressAllowPrivate === true });
  if (dnsStubFor(svcCfg, serverConfig)) {
    const names = dnsStubNames(topology, svcCfg.id, (external?.allow || []).map((a) => a.host));
    plan.system = { ...(plan.system || {}), dnsStub: { names } };
  }
  if (external) plan.system = { ...(plan.system || {}), externalEgress: external };
  return plan;
}

/**
 * Flags plan protocols whose Target is a Designer working copy: `target.draft = true` (+ draftRevision) and a plan
 * warning `draft` (§S7). Mutates and returns the plan.
 * @param {object} plan compilePlan result.
 * @param {Array<{ protocolId: string, target: object }>} compilerServes compiler inputs of the plan.
 */
export function markDraftTargets(plan, compilerServes) {
  const drafts = new Map();
  for (const cs of compilerServes || []) if (cs?.target?.draft) drafts.set(cs.protocolId, cs.target);
  if (!drafts.size) return plan;
  for (const proto of plan.protocols || []) {
    const T = drafts.get(proto.protocolId);
    if (T && proto.target && typeof proto.target === 'object') {
      proto.target = { ...proto.target, draft: true, draftRevision: T.draftRevision ?? null };
    }
  }
  const existing = new Set((plan.warnings || []).filter((w) => w?.code === 'draft').map((w) => w.protocolId));
  const added = [...drafts.values()].filter((T) => !existing.has(T.protocolId)).map((T) => draftWarning(T));
  if (added.length) plan.warnings = [...(plan.warnings || []), ...added];
  return plan;
}

function withService(err, serviceId, extra = {}) {
  if (err instanceof HttpError) {
    return new HttpError(err.status, err.code, `service ${serviceId}: ${err.message}`, { ...(err.details || {}), serviceId, ...extra });
  }
  return err;
}

/**
 * Plan / run warning for a Target resolved from the Designer working copy (`version: current`, §S7).
 * @param {object} snap catalog snapshot with `draft: true`.
 */
export function draftWarning(snap) {
  return {
    code: 'draft',
    protocolId: snap.protocolId,
    message: `"${snap.name}" target is the Designer working copy (draft ${snap.version ?? '?'}, revision ${snap.draftRevision ?? '?'}), not a released version`,
    ...(snap.draftRevision !== undefined && snap.draftRevision !== null && { draftRevision: snap.draftRevision }),
  };
}

/**
 * Target fields stored on a serve record (services.serves[]) besides targetVersion/targetVersionDocId:
 * the requested version keyword/version, draft marker and allowDraft (read by the Designer watcher, §S7).
 * @param {object} T Target snapshot.
 * @param {{ requested?: string, allowDraft?: boolean }|null} target config protocols[] resolution (null = none).
 */
export function targetRecordFields(T, target) {
  return {
    ...(target?.requested !== undefined && target?.requested !== null && { targetRequested: String(target.requested) }),
    ...(target?.allowDraft === true && { allowDraft: true }),
    ...(T?.draft === true && { targetDraft: true, targetDraftRevision: T.draftRevision ?? null }),
  };
}

/**
 * Resolves config.protocols[] to target snapshots. `version` may be an exact version, 'latest', 'latest-pre'
 * (pre-releases included) or 'current' (Designer working copy; requires `allowDraft: true`).
 */
async function resolveTargets(catalog, config) {
  const out = [];
  for (const [i, p] of (config.protocols || []).entries()) {
    if (p.version === 'current' && p.allowDraft !== true) {
      throw new HttpError(422, 'config-invalid', `protocols[${i}]: version "current" (Designer working copy) requires allowDraft: true`, {
        path: `protocols[${i}].version`,
      });
    }
    const snap = await catalog.getVersion(p.ref, p.version);
    out.push({ ref: p.ref, requested: p.version ?? 'latest', allowDraft: p.allowDraft === true, snap });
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
 *   A missing service image is pulled (docker.pull) when its pullPolicy is ifNotPresent and the ref is under
 *   ctx.config.allowedRegistries; the image record then carries `pulled: true`.
 * @throws {HttpError} images-missing, metadata-*, supported-version-*, topology-invalid, protocol/version-not-found,
 *   config-invalid (422, invalid simulation.triggers; 400, private egress.allow names without
 *   SIM_EGRESS_ALLOW_PRIVATE, M4 §S7).
 */
export async function prepareRun(ctx, config, { runId, dryRun = false, usedSubnets = [] } = {}) {
  const { catalog, docker } = ctx;
  const id = runId || 'dry-run';
  const warnings = [];
  const services = config.services || [];

  // 0. External egress (M4 §S7): private names need SIM_EGRESS_ALLOW_PRIVATE (400 config-invalid).
  validateExternalEgress(config, { allowPrivate: ctx.config?.egressAllowPrivate === true });

  // 1. Target snapshots ('latest-pre' / 'current' resolved by the catalog; drafts are flagged).
  const targets = await resolveTargets(catalog, config);

  // 2. Images (collect every missing ref before failing). A missing image is pulled first when the service has
  //    pullPolicy ifNotPresent and the ref is under SIM_ALLOWED_REGISTRIES (§S5); one pull per ref.
  const inspects = new Map();
  const pulled = new Set();
  const missing = [];
  const pulls = new Map(); // ref -> Promise<{ inspect, error? }>
  const pullImage = (ref, decision) => {
    if (!pulls.has(ref)) {
      pulls.set(ref, (async () => {
        try {
          await docker.pull(ref, decision.auth ? { auth: decision.auth } : {});
          return { inspect: await docker.imageInspect(ref) };
        } catch (err) {
          return { inspect: null, error: err?.message || String(err) };
        }
      })());
    }
    return pulls.get(ref);
  };
  for (const svc of services) {
    if (svc.virtual) continue;
    let inspect = await docker.imageInspect(svc.image);
    if (!inspect) {
      const decision = pullDecision(svc.image, svc.pullPolicy, ctx.config);
      if (decision.pull && typeof docker.pull === 'function') {
        const r = await pullImage(svc.image, decision);
        inspect = r.inspect;
        if (inspect) pulled.add(svc.id);
        else missing.push({ ref: svc.image, serviceId: svc.id, pullError: r.error || 'image not present after pull' });
      } else {
        missing.push({ ref: svc.image, serviceId: svc.id, ...(decision.reason === 'registry-not-allowed' ? { pull: 'registry-not-allowed' } : {}) });
      }
    }
    if (inspect) inspects.set(svc.id, inspect);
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
  const compat = await resolveCompatRules(ctx, config, (w) => warnings.push(w));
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
          ...(serve.scope !== undefined && { scope: serve.scope }),
          ...(declared && { declared }),
        });
        serveRecords.push({
          protocol: serve.protocol,
          protocolId: ident.protocolId,
          name: ident.name,
          type: ident.type,
          port: serve.port,
          supportedVersion: svc.virtual ? 'none' : resolved.version,
          supportedResolvedBy: svc.virtual ? 'none' : resolved.version === 'none' ? 'none' : resolvedByLabel(resolved, compat),
          ...(resolved?.floorOf && { floorOf: resolved.floorOf }),
          supportedVersionDocId: S?.versionDocId ?? null,
          targetVersion: T.version,
          targetVersionDocId: T.versionDocId ?? null,
          targetSpecified,
          ...targetRecordFields(T, target),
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
    services: services.map((s) => ({ id: s.id, virtual: !!s.virtual, serves: s.serves || [], ...(s.replicas !== undefined ? { replicas: s.replicas } : {}) })),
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
      tcpServes: svc.serves || [],
    });
    // DNS stub (§S5, server config dnsStub; M4 §P: also for egress.allow) and external egress (M4 §P).
    applySystemFields(plan, topology, svc, ctx.config);
    markDraftTargets(plan, p.compilerServes);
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
            ...(pulled.has(svc.id) && { pulled: true }),
          },
      metadata: p.metadata,
      serves: p.serveRecords,
      plan,
      topology: topo,
    });
  }

  // Draft targets no service serves still get a run-level warning (served ones carry it in their plan warnings).
  const served = new Set(prepared.flatMap((p) => p.compilerServes.map((c) => c.protocolId)));
  for (const t of targets) {
    if (t.snap?.draft && !served.has(t.snap.protocolId)) warnings.push({ protocol: t.ref, ...draftWarning(t.snap) });
  }

  // Run-level protocol list (targets actually used).
  const protocols = [];
  const seen = new Set();
  for (const s of out) {
    for (const sv of s.serves) {
      if (!sv.protocolId || seen.has(sv.protocolId)) continue;
      seen.add(sv.protocolId);
      protocols.push({
        protocolId: sv.protocolId,
        name: sv.name,
        type: sv.type,
        targetVersion: sv.targetVersion,
        versionDocId: sv.targetVersionDocId,
        ...(sv.targetRequested !== undefined && { requested: sv.targetRequested }),
        ...(sv.targetDraft && { draft: true }),
      });
    }
  }
  for (const t of targets) {
    if (seen.has(t.snap.protocolId)) continue;
    seen.add(t.snap.protocolId);
    protocols.push({
      protocolId: t.snap.protocolId,
      name: t.snap.name,
      type: t.snap.type,
      targetVersion: t.snap.version,
      versionDocId: t.snap.versionDocId ?? null,
      requested: t.requested,
      ...(t.snap.draft && { draft: true }),
    });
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
