// Semantic version helpers for protocol versions.

/**
 * Normalizes a version string (trims, strips a leading "v", fills missing minor/patch).
 * @param {string} v Version string.
 * @returns {string | null} Normalized "x.y.z[-pre]" or null if not a version.
 */
export function normalizeVersion(v) {
  throw new Error('not implemented: normalizeVersion');
}

/**
 * @param {unknown} v
 * @returns {boolean} true when v is a valid semver string.
 */
export function isSemver(v) {
  throw new Error('not implemented: isSemver');
}

/**
 * Compares two versions.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compare(a, b) {
  throw new Error('not implemented: compare');
}

/**
 * @param {string} version
 * @param {string} range Semver range (e.g. "^1.2.0", ">=1.0.0 <2").
 * @returns {boolean}
 */
export function satisfies(version, range) {
  throw new Error('not implemented: satisfies');
}

/**
 * Returns the highest released version that is <= version.
 * @param {string} version Requested version.
 * @param {string[]} released Released versions.
 * @returns {string | null} Floor version, or null when none qualifies.
 */
export function floorVersion(version, released) {
  throw new Error('not implemented: floorVersion');
}
