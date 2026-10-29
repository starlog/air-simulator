// Ingress listener: receives traffic addressed to the module and applies plan decisions.

/**
 * Ingress listener: receives traffic addressed to the module and applies plan decisions.
 * @param {object} deps { cfg, plan, matcher, synth, validator, ingest, metrics, ... }.
 * @returns {Promise<{ close: () => Promise<void> }>}
 */
export async function startIngress(deps) {
  throw new Error('not implemented: startIngress');
}
