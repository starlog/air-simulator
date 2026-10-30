// Pure topology planning: networks, container names, IPs and exposed ports for a Run.
import { HttpError } from '../errors.js';

const MAX_SERVICES = 61;
/** Highest replica count of one service (config-schema MAX_REPLICAS; replica IPs svc start+3 .. start+10). */
export const MAX_REPLICAS = 8;

function ipToInt(ip) {
  const p = String(ip).split('.').map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    throw new HttpError(422, 'topology-invalid', `invalid IP address: ${ip}`);
  }
  return ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
}

function intToIp(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function parseCidr(cidr) {
  const [ip, bitsStr] = String(cidr).split('/');
  const bits = Number(bitsStr);
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) {
    throw new HttpError(422, 'topology-invalid', `invalid CIDR: ${cidr}`);
  }
  const size = 2 ** (32 - bits);
  const base = Math.floor(ipToInt(ip) / size) * size;
  return { start: base, end: base + size - 1 };
}

function allocateRunSubnet(pool, usedSubnets) {
  const p = parseCidr(pool);
  const used = usedSubnets.map(parseCidr);
  const size = 2 ** 12; // /20
  for (let start = Math.ceil(p.start / size) * size; start + size - 1 <= p.end; start += size) {
    const end = start + size - 1;
    if (!used.some((u) => u.start <= end && start <= u.end)) return start;
  }
  throw new HttpError(422, 'topology-invalid', `no free /20 subnet left in pool ${pool}`);
}

/**
 * Replica count of a service config: 1 unless `replicas` is an integer > 1 (virtual services have no Target).
 * @param {object} svc service config (or topology input).
 * @returns {number}
 */
export function replicaCountOf(svc) {
  if (!svc || svc.virtual) return 1;
  const n = Number(svc.replicas);
  return Number.isInteger(n) && n > 1 ? Math.min(n, MAX_REPLICAS) : 1;
}

/** Container name of replica `i` (replica 0 keeps the M3 name). */
export function replicaContainerName(baseName, i) {
  return i === 0 ? baseName : `${baseName}-r${i}`;
}

/** Network alias of replica `i` on the service network (replica 0 keeps `target`). */
export function replicaAlias(targetAlias, i) {
  const base = targetAlias || 'target';
  return i === 0 ? base : `${base}-r${i}`;
}

/**
 * Adds the replica fields to one service topology entry (only when replicas > 1; replicas 1 stays M3-shaped):
 * `replicas: n`, `containers.targets: [names]`, `networks.svc.targetIps: [ips]` (svc start+3+i).
 * @param {object} serviceTopo one entry of planTopology().services.
 * @param {number} replicas
 * @returns {object} the same entry (replicas 1 or virtual) or a new one.
 */
export function withReplicas(serviceTopo, replicas) {
  const n = Number.isInteger(replicas) && replicas > 1 ? Math.min(replicas, MAX_REPLICAS) : 1;
  if (n <= 1 || !serviceTopo || serviceTopo.virtual || !serviceTopo.networks?.svc || !serviceTopo.containers?.target) {
    return serviceTopo;
  }
  const base = ipToInt(serviceTopo.networks.svc.targetIp);
  return {
    ...serviceTopo,
    replicas: n,
    containers: {
      ...serviceTopo.containers,
      targets: Array.from({ length: n }, (_, i) => replicaContainerName(serviceTopo.containers.target, i)),
    },
    networks: {
      ...serviceTopo.networks,
      svc: { ...serviceTopo.networks.svc, targetIps: Array.from({ length: n }, (_, i) => intToIp(base + i)) },
    },
  };
}

/**
 * Applies the `replicas` of the service configs to a planned topology (idempotent; services with replicas 1
 * are left untouched, so a config without replicas keeps the M3 topology).
 * @param {object} topology planTopology() result.
 * @param {object[]} services service configs ({ id, virtual, replicas }).
 * @returns {object} topology.
 */
export function applyReplicas(topology, services = []) {
  if (!topology?.services) return topology;
  const counts = new Map((services || []).map((s) => [s?.id, replicaCountOf(s)]));
  if (![...counts.values()].some((n) => n > 1)) return topology;
  return {
    ...topology,
    services: topology.services.map((t) => withReplicas(t, counts.get(t.serviceId) ?? 1)),
  };
}

/**
 * Target replicas of one service topology entry: `[{ replica, name, ip, aliases }]` (one entry for replicas 1,
 * none for a virtual service).
 * @param {object} serviceTopo one entry of planTopology().services.
 * @returns {Array<{ replica: number, name: string, ip: string, aliases: string[] }>}
 */
export function replicaTargets(serviceTopo) {
  if (!serviceTopo || serviceTopo.virtual || !serviceTopo.networks?.svc) return [];
  const svc = serviceTopo.networks.svc;
  const name = serviceTopo.containers?.target;
  const n = Number.isInteger(serviceTopo.replicas) && serviceTopo.replicas > 1 ? serviceTopo.replicas : 1;
  const base = ipToInt(svc.targetIp);
  return Array.from({ length: n }, (_, i) => ({
    replica: i,
    name: serviceTopo.containers?.targets?.[i] ?? replicaContainerName(name, i),
    ip: svc.targetIps?.[i] ?? intToIp(base + i),
    aliases: [replicaAlias(serviceTopo.targetAlias, i)],
  }));
}

/** serves[].tls of a serve entry ('terminate' | 'passthrough'), null otherwise (M4 §C). */
function serveTls(serve) {
  return serve?.tls === 'terminate' || serve?.tls === 'passthrough' ? serve.tls : null;
}

/**
 * TLS-terminate leaf certificates one proxy needs (M4 §S6/§X7): its own service when one of its serves is
 * `tls: terminate` (ingress/expose listener), plus every destination service the proxy's egress terminates for
 * (egress entries with `tls` whose destination `tls` is 'terminate').
 * @param {object} serviceTopo one entry of planTopology().services.
 * @param {object} [svc] service config ({ id, serves }).
 * @returns {string[]} serviceIds (own first, then egress destinations in port order), without duplicates.
 */
export function tlsTerminateServiceIds(serviceTopo, svc) {
  const out = [];
  const add = (id) => {
    if (id && !out.includes(id)) out.push(id);
  };
  if ((svc?.serves || []).some((s) => serveTls(s) === 'terminate')) add(svc.id ?? serviceTopo?.serviceId);
  for (const e of serviceTopo?.egress || []) {
    if (!e?.tls) continue;
    for (const d of e.destinations || []) if (d?.tls === 'terminate') add(d.serviceId);
  }
  return out;
}

function listenerMode(serve) {
  if (serve.protocol === 'tcp') return 'tcp';
  if (serve.protocol === 'http') return 'http';
  return 'protocol';
}

/**
 * Plans the topology of a Run.
 * @param {object} input { runId, services, pool, usedSubnets, withDriver }; a service with `replicas` > 1 gets
 *   `replicas`, `containers.targets` and `networks.svc.targetIps` (§S5).
 *   An egress entry gains `tls: 'terminate'|'passthrough'` (and every destination its own `tls`, null for plain
 *   destinations) only when a destination serve on that port sets `serves[].tls` (M4 §P); otherwise M3-shaped.
 * @returns {object} { runId, subnet, ctlGateway, simGateway, networks, driver, services }.
 */
export function planTopology({ runId, services = [], pool = '10.231.0.0/16', usedSubnets = [], withDriver = true } = {}) {
  if (services.length > MAX_SERVICES) {
    throw new HttpError(422, 'topology-invalid', `too many services (${services.length} > ${MAX_SERVICES})`);
  }
  const base = allocateRunSubnet(pool, usedSubnets);
  const subnet = `${intToIp(base)}/20`;
  const net = (index) => ({ cidr: `${intToIp(base + index * 64)}/26`, start: base + index * 64 });

  const ctl = net(0);
  const sim = net(1);
  const ctlName = `airsim_${runId}_ctl`;
  const simName = `airsim_${runId}_sim`;
  const networks = [
    { kind: 'ctl', name: ctlName, subnet: ctl.cidr, gateway: intToIp(ctl.start + 1) },
    { kind: 'sim', name: simName, subnet: sim.cidr, gateway: intToIp(sim.start + 1) },
  ];

  // Ingress listeners and port validation.
  const ingressOf = (svc) => {
    const byPort = new Map();
    for (const s of svc.serves || []) {
      if (!byPort.has(s.port)) byPort.set(s.port, { port: s.port, mode: listenerMode(s) });
    }
    return [...byPort.values()];
  };
  const portKinds = new Map(); // port -> Set of 'tcp' | 'http'
  for (const svc of services) {
    for (const s of svc.serves || []) {
      const kind = s.protocol === 'tcp' ? 'tcp' : 'http';
      if (!portKinds.has(s.port)) portKinds.set(s.port, new Set());
      portKinds.get(s.port).add(kind);
    }
  }
  for (const [port, kinds] of portKinds) {
    if (kinds.size > 1) {
      throw new HttpError(422, 'topology-invalid', `port ${port} is served as both tcp and http`, { port });
    }
  }

  let svcIndex = 2;
  const entries = services.map((svc, i) => {
    const e = {
      svc,
      ctlIp: intToIp(ctl.start + 10 + i),
      simIp: intToIp(sim.start + 10 + i),
    };
    if (!svc.virtual) {
      const n = net(svcIndex++);
      e.svcNet = { kind: 'svc', serviceId: svc.id, name: `airsim_${runId}_svc_${svc.id}`, subnet: n.cidr, gateway: intToIp(n.start + 1), proxyIp: intToIp(n.start + 2), targetIp: intToIp(n.start + 3) };
      networks.push(e.svcNet);
    }
    return e;
  });

  const driver = withDriver
    ? {
        container: `airsim_${runId}_driver`,
        ctl: { name: ctlName, ip: intToIp(ctl.start + 10 + services.length) },
        sim: { name: simName, ip: intToIp(sim.start + 10 + services.length) },
      }
    : null;

  const peersAll = {};
  for (const e of entries) peersAll[e.simIp] = e.svc.id;
  if (driver) peersAll[driver.sim.ip] = 'driver';

  const out = entries.map((e) => {
    const { svc } = e;
    const replicas = replicaCountOf(svc);
    const others = entries.filter((o) => o !== e);
    const byPort = new Map();
    for (const o of others) {
      for (const s of o.svc.serves || []) {
        if (!byPort.has(s.port)) byPort.set(s.port, []);
        byPort.get(s.port).push({ o, s });
      }
    }
    const egress = [];
    for (const [port, list] of [...byPort].sort((a, b) => a[0] - b[0])) {
      const tcp = list.filter((x) => x.s.protocol === 'tcp');
      if (tcp.length > 1) {
        throw new HttpError(422, 'topology-invalid', `egress port ${port} of service ${svc.id} has more than one tcp destination`, { port, serviceId: svc.id });
      }
      // TLS (M4 §P): only when some destination serve on this port sets `tls` (M3 entries keep their shape).
      const destTls = new Map(); // serviceId -> 'terminate'|'passthrough'|null (first serve of that service)
      for (const { o, s } of list) {
        const t = serveTls(s);
        if (!destTls.has(o.svc.id) || (destTls.get(o.svc.id) === null && t !== null)) destTls.set(o.svc.id, t);
      }
      const modes = [...destTls.values()].filter(Boolean);
      const tls = modes.includes('terminate') ? 'terminate' : modes.includes('passthrough') ? 'passthrough' : null;
      const destinations = [];
      const seen = new Set();
      for (const { o } of list) {
        if (seen.has(o.svc.id)) continue;
        seen.add(o.svc.id);
        destinations.push({ serviceId: o.svc.id, simIp: o.simIp, port, ...(tls ? { tls: destTls.get(o.svc.id) ?? null } : {}) });
      }
      const mode = tcp.length ? 'tcp' : list.some((x) => x.s.protocol === 'http') ? 'http' : 'protocol';
      egress.push({ port, mode, destinations, ...(tls ? { tls } : {}) });
    }
    const peers = { ...peersAll };
    delete peers[e.simIp];
    return withReplicas({
      serviceId: svc.id,
      virtual: !!svc.virtual,
      containers: {
        target: svc.virtual ? null : `airsim_${runId}_${svc.id}`,
        proxy: `airsim_${runId}_${svc.id}_proxy`,
      },
      networks: {
        ctl: { name: ctlName, ip: e.ctlIp },
        sim: { name: simName, ip: e.simIp },
        ...(e.svcNet ? { svc: { name: e.svcNet.name, proxyIp: e.svcNet.proxyIp, targetIp: e.svcNet.targetIp } } : {}),
      },
      proxyAliasesOnSvc: e.svcNet ? others.map((o) => o.svc.id) : [],
      targetAlias: 'target',
      ingress: ingressOf(svc),
      egress,
      peers,
      ctlGateway: networks[0].gateway,
    }, replicas);
  });

  return {
    runId,
    subnet,
    ctlGateway: networks[0].gateway,
    simGateway: networks[1].gateway,
    networks,
    driver,
    services: out,
  };
}

/**
 * Lists the subnets of a planned topology.
 * @param {object} topology result of planTopology.
 * @returns {string[]} the /20 followed by every /26.
 */
export function subnetsOf(topology) {
  return [topology.subnet, ...topology.networks.map((n) => n.subnet)];
}

/**
 * Env vars telling the proxy which subnets belong to which interface.
 * @param {object} serviceTopo one entry of planTopology().services.
 * @param {object} [topology] full topology (needed for subnets).
 */
export function interfacesEnv(serviceTopo, topology) {
  const find = (name) => topology?.networks?.find((n) => n.name === name)?.subnet;
  const subnets = {
    ctl: find(serviceTopo.networks.ctl.name),
    sim: find(serviceTopo.networks.sim.name),
    svc: serviceTopo.networks.svc ? find(serviceTopo.networks.svc.name) : undefined,
  };
  if (!topology) {
    // Fall back to IPs when the topology is not given.
    subnets.ctl = serviceTopo.networks.ctl.ip;
    subnets.sim = serviceTopo.networks.sim.ip;
    subnets.svc = serviceTopo.networks.svc?.proxyIp;
  }
  return { AIRSIM_SUBNETS: JSON.stringify(subnets) };
}
