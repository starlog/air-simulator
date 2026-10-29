// Config variable substitution, inheritance merge and CLI overlays.

/**
 * Substitutes ${VAR} / ${VAR:-default} references in text.
 * @param {string} text Source text.
 * @param {Record<string, string | undefined>} vars Variable values.
 * @returns {{ text: string, missing: string[] }} Substituted text and names of unresolved variables.
 */
export function substituteVars(text, vars) {
  throw new Error('not implemented: substituteVars');
}

/**
 * Deep-merges a child config onto a base config (child wins; arrays replaced).
 * @param {object} base
 * @param {object} child
 * @returns {object} New merged config.
 */
export function mergeConfigs(base, child) {
  throw new Error('not implemented: mergeConfigs');
}

/**
 * Applies a CLI/API overlay to a config.
 * @param {object} config Parsed config.
 * @param {{ images?: Record<string, string>, virtual?: string[], only?: string[], declare?: Record<string, string> }} overlay
 *   images: service -> image override; virtual: services to make virtual; only: services to keep;
 *   declare: service -> declared protocol version.
 * @returns {{ config: object, overlay: object, errors: Array<{ path: string, message: string }> }}
 */
export function applyOverlay(config, { images, virtual, only, declare } = {}) {
  throw new Error('not implemented: applyOverlay');
}
