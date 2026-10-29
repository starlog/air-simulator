// Module image metadata (OCI labels) and supported protocol version resolution.

/**
 * Reads AIR metadata from a docker image inspect result.
 * @param {object} imageInspect Result of docker image inspect.
 * @param {object} [overrides] Config-provided overrides (declared protocols/versions).
 * @returns {{ protocols: object[], source: string, warnings: string[] }}
 */
export function readImageMetadata(imageInspect, overrides) {
  throw new Error('not implemented: readImageMetadata');
}

/**
 * Resolves the protocol version S a module implements.
 * @param {object} args { metadata, declared, released versions, target, ... }.
 * @returns {{ version: string | null, source: string, warnings: string[] }}
 */
export function resolveSupportedVersion(args) {
  throw new Error('not implemented: resolveSupportedVersion');
}
