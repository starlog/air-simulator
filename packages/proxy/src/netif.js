// Network interface discovery for the proxy's attached Docker networks.

/**
 * Network interface discovery for the proxy's attached Docker networks.
 * @param {string[]} subnets CIDR subnets of the networks the proxy is attached to.
 * @returns {Array<{ name: string, address: string, subnet: string }>} Matching local interfaces.
 */
export function discoverInterfaces(subnets) {
  throw new Error('not implemented: discoverInterfaces');
}
