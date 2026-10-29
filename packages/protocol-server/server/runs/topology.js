// Pure topology planning: networks, container names, IPs and exposed ports for a Run.

/**
 * Plans the topology of a Run.
 * @param {object} input { runId, plan, subnetPool, usedSubnets, exposeHost, exposePortRange, usedPorts, ... }.
 * @returns {object} { networks, containers, proxies, exposed, startOrder, ... }.
 */
export function planTopology(input) {
  throw new Error('not implemented: planTopology');
}
