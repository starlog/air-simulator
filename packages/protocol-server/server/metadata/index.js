// Module image metadata (OCI labels) and supported protocol version resolution.
import { normalizeVersion, isSemver, satisfies, floorVersion } from '@airsim/shared/semver';
import semver from 'semver';
import { HttpError } from '../errors.js';

const L_NAME = 'io.aircode.sim.server.name';
const L_VERSION = 'io.aircode.sim.server.version';
const L_PROTOCOLS = 'io.aircode.sim.protocols';
const L_ENDPOINT = 'io.aircode.sim.meta.endpoint';
const L_OCI_TITLE = 'org.opencontainers.image.title';
const L_OCI_VERSION = 'org.opencontainers.image.version';

function imageLabel(inspect) {
  return inspect?.RepoTags?.[0] || inspect?.Config?.Image || inspect?.Id || 'unknown image';
}

function invalid(inspect, why) {
  return new HttpError(422, 'metadata-invalid', `Invalid AIR metadata in image ${imageLabel(inspect)}: ${why}`);
}

function envMap(inspect) {
  const out = {};
  for (const e of inspect?.Config?.Env || []) {
    const i = String(e).indexOf('=');
    if (i > 0) out[e.slice(0, i)] = e.slice(i + 1);
  }
  return out;
}

function normalizeProtocols(raw, inspect, where) {
  let list = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      throw invalid(inspect, `${where} is not valid JSON`);
    }
  }
  if (!Array.isArray(list)) throw invalid(inspect, `${where} must be a JSON array`);
  return list.map((p, i) => {
    if (!p || typeof p !== 'object' || typeof p.name !== 'string' || !p.name) {
      throw invalid(inspect, `${where}[${i}] needs a name`);
    }
    const version = normalizeVersion(p.version);
    if (!version) throw invalid(inspect, `${where}[${i}] has invalid version "${p.version}"`);
    const entry = { name: p.name, version };
    if (p.port !== undefined) entry.port = p.port;
    if (p.featuresVersion !== undefined) {
      const fv = normalizeVersion(p.featuresVersion);
      if (!fv) throw invalid(inspect, `${where}[${i}] has invalid featuresVersion`);
      entry.featuresVersion = fv;
    }
    if (p.extraFeatures !== undefined) entry.extraFeatures = p.extraFeatures;
    if (p.pendingFeatures !== undefined) entry.pendingFeatures = p.pendingFeatures;
    if (p.declaredBasePath !== undefined) entry.declaredBasePath = p.declaredBasePath;
    return entry;
  });
}

/**
 * Reads AIR metadata from a docker image inspect result.
 * @param {object} imageInspect Result of docker image inspect.
 * @param {{ override?: object, metadataOverride?: boolean }} [opts]
 * @returns {object} { serverName, releaseVersion, protocols, metaEndpoint, sources, unverified, platform, imageId }
 */
export function readImageMetadata(imageInspect, { override, metadataOverride } = {}) {
  const inspect = imageInspect || {};
  const base = {
    platform: `${inspect.Os}/${inspect.Architecture}`,
    imageId: inspect.Id,
  };
  const finish = (name, version, protocols, metaEndpoint, source, protoSource, unverified) => {
    const releaseVersion = normalizeVersion(version);
    if (!name || typeof name !== 'string') throw invalid(inspect, 'server name missing');
    if (!releaseVersion) throw invalid(inspect, `invalid server version "${version}"`);
    return {
      serverName: name,
      releaseVersion,
      protocols,
      metaEndpoint: metaEndpoint ?? null,
      sources: { serverName: source, releaseVersion: source, protocols: protocols.length ? protoSource : null },
      unverified,
      ...base,
    };
  };

  if (metadataOverride) {
    const o = override || {};
    const protocols = o.protocols ? normalizeProtocols(o.protocols, inspect, 'override.protocols') : [];
    return finish(o.serverName, o.releaseVersion ?? o.version, protocols, o.metaEndpoint, 'config', 'config', true);
  }

  const labels = inspect.Config?.Labels || inspect.ContainerConfig?.Labels || {};
  if (labels[L_NAME] || labels[L_VERSION]) {
    const protocols = labels[L_PROTOCOLS] ? normalizeProtocols(labels[L_PROTOCOLS], inspect, L_PROTOCOLS) : [];
    return finish(labels[L_NAME], labels[L_VERSION], protocols, labels[L_ENDPOINT], 'label', 'label', false);
  }

  const env = envMap(inspect);
  if (env.AIR_SERVER_NAME || env.AIR_SERVER_VERSION) {
    const protocols = env.AIR_PROTOCOLS ? normalizeProtocols(env.AIR_PROTOCOLS, inspect, 'AIR_PROTOCOLS') : [];
    return finish(env.AIR_SERVER_NAME, env.AIR_SERVER_VERSION, protocols, null, 'env', 'env', false);
  }

  if (labels[L_OCI_TITLE] && labels[L_OCI_VERSION] && isSemver(labels[L_OCI_VERSION])) {
    return finish(labels[L_OCI_TITLE], labels[L_OCI_VERSION], [], null, 'label-oci', 'label-oci', true);
  }

  throw new HttpError(422, 'metadata-missing', `No AIR metadata found in image ${imageLabel(inspect)}`);
}

function protocolName(serve) {
  const p = serve?.protocol ?? serve?.designerProtocol;
  return typeof p === 'string' ? p : p?.name;
}

function buildDeclared(serve, entry, metadata, name) {
  const hasExtra = serve.extraFeatures !== undefined && serve.extraFeatures !== null;
  const hasPending = serve.pendingFeatures !== undefined && serve.pendingFeatures !== null;
  const nonEmpty = (v) => (Array.isArray(v) ? v.length > 0 : !!v);
  if (nonEmpty(serve.extraFeatures) && nonEmpty(serve.pendingFeatures)) {
    throw new HttpError(422, 'declaration-conflict', `Serve "${name}" declares both extraFeatures and pendingFeatures`);
  }
  if (hasExtra || hasPending) {
    return {
      extraFeatures: serve.extraFeatures,
      pendingFeatures: serve.pendingFeatures,
      featuresVersion: serve.featuresVersion,
      declaredBasePath: serve.declaredBasePath,
      source: serve.declaredSource || 'config',
    };
  }
  if (entry) {
    if (nonEmpty(entry.extraFeatures) && nonEmpty(entry.pendingFeatures)) {
      throw new HttpError(422, 'declaration-conflict', `Image metadata for "${name}" declares both extraFeatures and pendingFeatures`);
    }
    return {
      extraFeatures: entry.extraFeatures,
      pendingFeatures: entry.pendingFeatures,
      featuresVersion: entry.featuresVersion,
      declaredBasePath: entry.declaredBasePath,
      source: metadata?.sources?.protocols || 'label',
    };
  }
  return {
    featuresVersion: serve.featuresVersion,
    declaredBasePath: serve.declaredBasePath,
    source: serve.declaredSource || 'config',
  };
}

/**
 * Resolves the protocol version S a module implements for one serves entry.
 * @param {{ serve: object, metadata: object, compat?: object[], released?: string[] }} args
 * @returns {{ version: string, resolvedBy: string, floorOf?: string, warnings: string[], declared: object }}
 */
export function resolveSupportedVersion({ serve, metadata, compat = [], released = [] }) {
  const name = protocolName(serve);
  const lower = String(name ?? '').toLowerCase();
  const warnings = [];
  const has = serve.supportedVersion !== undefined && serve.supportedVersion !== null;

  let entry = null;
  let version;
  let resolvedBy;

  if (has) {
    if (serve.supportedVersion === 'none') {
      return { version: 'none', resolvedBy: 'config', warnings, declared: buildDeclared(serve, null, metadata, name) };
    }
    version = normalizeVersion(String(serve.supportedVersion));
    if (!version) {
      throw new HttpError(422, 'supported-version-unknown', `Invalid supportedVersion "${serve.supportedVersion}" for protocol ${name}`);
    }
    resolvedBy = 'config';
    // metadata feature lists are discarded when config fixes the version
  } else {
    entry = (metadata?.protocols || []).find((p) => String(p.name).toLowerCase() === lower) || null;
    if (entry) {
      version = normalizeVersion(entry.version);
      resolvedBy = 'metadata';
    } else {
      let best = null;
      let bestMin = null;
      (compat || []).forEach((rule, index) => {
        if (rule.serverName !== metadata?.serverName) return;
        if (String(rule.protocol ?? '').toLowerCase() !== lower) return;
        if (!satisfies(metadata.releaseVersion, rule.range)) return;
        let min;
        try {
          min = semver.minVersion(rule.range, { includePrerelease: true });
        } catch {
          return;
        }
        if (best === null || semver.gt(min, bestMin)) {
          best = { rule, index };
          bestMin = min;
        }
      });
      if (best) {
        version = normalizeVersion(best.rule.supportedVersion ?? best.rule.version);
        resolvedBy = `compat:${best.index}`;
      }
      if (!version) {
        throw new HttpError(
          422,
          'supported-version-unknown',
          `Cannot determine the supported ${name} version of ${metadata?.serverName} ${metadata?.releaseVersion}`,
        );
      }
    }
  }

  const result = { version, resolvedBy, warnings };
  if (!(released || []).some((r) => normalizeVersion(r) === version)) {
    const floor = floorVersion(version, released || []);
    if (!floor) {
      throw new HttpError(422, 'supported-version-unreleased', `${name} ${version} is not released and has no lower released version`);
    }
    result.version = normalizeVersion(floor);
    result.floorOf = version;
    warnings.push('floor-version');
  }
  result.declared = buildDeclared(serve, has ? null : entry, metadata, name);
  return result;
}
