// Simulation config schema (airsim.yaml) — validation and normalization.

/**
 * Built-in defaults merged under every parsed config.
 * @type {Record<string, unknown>}
 */
export const BUILTIN_DEFAULTS = Object.freeze({});

/**
 * Validates and normalizes a raw simulation config object.
 * @param {unknown} input Raw config (already parsed from YAML/JSON).
 * @returns {{ ok: boolean, config: object | null, errors: Array<{ path: string, message: string }> }}
 *   ok is true when there are no errors; config is the normalized config (null when invalid).
 */
export function parseConfig(input) {
  throw new Error('not implemented: parseConfig');
}
