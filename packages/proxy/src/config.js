// Proxy configuration loaded from environment variables.

/**
 * Proxy configuration loaded from environment variables.
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {object} { runId, serviceId, planUrl, ingestUrl, token, listen ports, subnets, ... }
 */
export function loadProxyConfig(env = process.env) {
  throw new Error('not implemented: loadProxyConfig');
}
