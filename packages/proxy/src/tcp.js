// TCP relay for tcp passthrough services.

/**
 * TCP relay for tcp passthrough services.
 * @param {object} deps { cfg, plan, ingest, metrics, ... }.
 * @returns {Promise<{ close: () => Promise<void> }>}
 */
export async function startTcpRelay(deps) {
  throw new Error('not implemented: startTcpRelay');
}
