// Network interface discovery for the proxy's attached Docker networks.
// Interface names are not reliable (eth0 may be the sim network), so addresses are
// matched against the subnets passed by the Run Controller (AIRSIM_SUBNETS).
import os from 'node:os';

function ipv4ToInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((n) => n > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}

/**
 * Whether an IPv4 address lies inside a CIDR subnet. A bare address is treated as /32.
 * @param {string} ip
 * @param {string} cidr
 * @returns {boolean}
 */
export function inSubnet(ip, cidr) {
  const [base, bitsRaw] = String(cidr || '').split('/');
  const b = ipv4ToInt(base);
  const x = ipv4ToInt(String(ip || '').replace(/^::ffff:/i, ''));
  if (b === null || x === null) return false;
  const bits = bitsRaw === undefined || bitsRaw === '' ? 32 : Number(bitsRaw);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((b & mask) >>> 0) === ((x & mask) >>> 0);
}

function ipv4Entries(ifaces) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const a of list || []) {
      if (!a) continue;
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      out.push({ name, address: a.address });
    }
  }
  return out;
}

/**
 * Network interface discovery for the proxy's attached Docker networks.
 *
 * With an object `{ ctl, sim, svc? }` of CIDR subnets, returns `{ ctl, sim, svc }` local IPv4
 * addresses (svc is undefined when no svc subnet was given) and throws when a subnet that was
 * given has no matching local address (ctl and sim are always required).
 * With an array of subnets, returns every matching `{ name, address, subnet }`.
 * @param {{ ctl: string, sim: string, svc?: string } | string[]} subnets
 * @param {object} [ifaces=os.networkInterfaces()] Interfaces object (injectable for tests).
 * @returns {{ ctl: string, sim: string, svc?: string } | Array<{ name: string, address: string, subnet: string }>}
 */
export function discoverInterfaces(subnets, ifaces = os.networkInterfaces()) {
  const entries = ipv4Entries(ifaces);
  if (Array.isArray(subnets)) {
    const out = [];
    for (const subnet of subnets) {
      for (const e of entries) if (inSubnet(e.address, subnet)) out.push({ ...e, subnet });
    }
    return out;
  }
  const s = subnets || {};
  const find = (subnet) => entries.find((e) => inSubnet(e.address, subnet))?.address;
  const result = {};
  for (const key of ['ctl', 'sim', 'svc']) {
    const subnet = s[key];
    if (!subnet) {
      if (key !== 'svc') throw new Error(`no ${key} subnet configured (AIRSIM_SUBNETS.${key})`);
      result[key] = undefined;
      continue;
    }
    const address = find(subnet);
    if (!address) {
      const seen = entries.map((e) => `${e.name}=${e.address}`).join(', ') || 'none';
      throw new Error(`no local IPv4 address in ${key} subnet ${subnet} (interfaces: ${seen})`);
    }
    result[key] = address;
  }
  return result;
}
