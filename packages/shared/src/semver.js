// Semantic version helpers for protocol versions.
import semver from 'semver';

/**
 * Normalizes a version string (trims, strips a leading "v"/"V").
 * @param {string} v Version string.
 * @returns {string | null} Normalized "x.y.z[-pre]" or null if not a version.
 */
export function normalizeVersion(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().replace(/^[vV]/, '');
  return semver.valid(s);
}

/**
 * @param {unknown} v
 * @returns {boolean} true when v is a valid semver string.
 */
export function isSemver(v) {
  return normalizeVersion(v) !== null;
}

/**
 * Compares two versions by semver precedence.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compare(a, b) {
  const na = normalizeVersion(a);
  const nb = normalizeVersion(b);
  if (na === null || nb === null) throw new Error(`Invalid semver: ${na === null ? a : b}`);
  return semver.compare(na, nb);
}

/**
 * @param {string} version
 * @param {string} range Semver range (e.g. "^1.2.0", ">=1.0.0 <2").
 * @returns {boolean}
 */
export function satisfies(version, range) {
  const n = normalizeVersion(version);
  if (n === null) return false;
  try {
    return semver.satisfies(n, range, { includePrerelease: true });
  } catch {
    return false;
  }
}

/**
 * Returns the highest released version that is <= version.
 * @param {string} version Requested version.
 * @param {string[]} released Released versions.
 * @returns {string | null} Floor version (as given in `released`), or null when none qualifies.
 */
export function floorVersion(version, released) {
  if (!isSemver(version)) return null;
  let best = null;
  for (const r of released ?? []) {
    if (!isSemver(r) || compare(r, version) > 0) continue;
    if (best === null || compare(r, best) > 0) best = r;
  }
  return best;
}
