// Egress listener: forward proxy for the module's outbound calls to peers.

/**
 * Egress listener: forward proxy for the module's outbound calls to peers.
 * @param {object} deps { cfg, plan, ingest, metrics, ... }.
 * @returns {Promise<{ close: () => Promise<void> }>}
 */
export async function startEgress(deps) {
  throw new Error('not implemented: startEgress');
}
