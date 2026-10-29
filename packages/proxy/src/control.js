// Control channel connection to the Protocol Server (plan updates, conformance jobs).

/**
 * Control channel connection to the Protocol Server (plan updates, conformance jobs).
 * @param {object} cfg Proxy config.
 * @param {object} handlers Callbacks (onPlan, onJob, ...).
 * @returns {object} { close() }
 */
export function connectControl(cfg, handlers) {
  throw new Error('not implemented: connectControl');
}
