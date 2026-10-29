// Thin Docker adapter over dockerode.
import Dockerode from 'dockerode';
import { HttpError } from '../errors.js';

const BLOCK = 512;

function writeStr(buf, off, len, str) {
  buf.write(str, off, len, 'utf8');
}

function writeOctal(buf, off, len, value) {
  const s = Math.floor(value).toString(8).padStart(len - 1, '0');
  buf.write(s.slice(-(len - 1)) + '\0', off, len, 'ascii');
}

/**
 * Builds an uncompressed ustar archive of regular files, in memory.
 * @param {{path:string, content:string|Buffer, mode?:number, uid?:number, gid?:number, mtime?:number}[]} files
 * @returns {Buffer}
 */
export function buildTar(files) {
  const parts = [];
  for (const f of files) {
    const data = Buffer.isBuffer(f.content) ? f.content : Buffer.from(String(f.content ?? ''), 'utf8');
    let name = String(f.path).replace(/^\/+/, '');
    let prefix = '';
    if (Buffer.byteLength(name) > 100) {
      const idx = name.lastIndexOf('/', 155);
      if (idx <= 0 || Buffer.byteLength(name.slice(idx + 1)) > 100) throw new Error(`tar path too long: ${f.path}`);
      prefix = name.slice(0, idx);
      name = name.slice(idx + 1);
    }
    const h = Buffer.alloc(BLOCK);
    writeStr(h, 0, 100, name);
    writeOctal(h, 100, 8, f.mode ?? 0o644);
    writeOctal(h, 108, 8, f.uid ?? 0);
    writeOctal(h, 116, 8, f.gid ?? 0);
    writeOctal(h, 124, 12, data.length);
    writeOctal(h, 136, 12, f.mtime ?? Math.floor(Date.now() / 1000));
    h.fill(0x20, 148, 156); // checksum placeholder: spaces
    h.write('0', 156, 1, 'ascii'); // regular file
    h.write('ustar\0', 257, 6, 'ascii');
    h.write('00', 263, 2, 'ascii');
    if (prefix) writeStr(h, 345, 155, prefix);
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += h[i];
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    parts.push(h, data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

function demuxLogs(buf) {
  if (typeof buf === 'string') return buf;
  const out = [];
  let off = 0;
  while (off + 8 <= buf.length) {
    const type = buf[off];
    const size = buf.readUInt32BE(off + 4);
    if (type > 2 || buf[off + 1] !== 0 || buf[off + 2] !== 0 || buf[off + 3] !== 0) return buf.toString('utf8'); // TTY / raw
    out.push(buf.subarray(off + 8, off + 8 + size));
    off += 8 + size;
  }
  return Buffer.concat(out).toString('utf8');
}

/**
 * Creates the Docker adapter.
 * @param {object} [options] { socketPath } plus any other dockerode options.
 * @returns {object} Docker API.
 */
export function createDocker(options = {}) {
  const { socketPath, ...rest } = options || {};
  const docker = new Dockerode({ socketPath: socketPath || '/var/run/docker.sock', ...rest });

  async function call(fn) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, 'docker-error', err?.message || String(err), err?.statusCode ? { engineStatus: err.statusCode } : undefined);
    }
  }

  function toLabelFilter(label) {
    return { label: [label] };
  }

  return {
    ping: () => call(async () => { await docker.ping(); return true; }),

    info: () => call(async () => {
      const i = await docker.info();
      return { memTotal: i.MemTotal, os: i.OperatingSystem || i.OSType, arch: i.Architecture, serverVersion: i.ServerVersion };
    }),

    imageInspect: (ref) => call(async () => {
      try {
        return await docker.getImage(ref).inspect();
      } catch (err) {
        if (err?.statusCode === 404) return null;
        throw err;
      }
    }),

    createNetwork: ({ name, subnet, gateway, internal, labels }) => call(async () => {
      const net = await docker.createNetwork({
        Name: name,
        Driver: 'bridge',
        Internal: !!internal,
        Labels: labels || {},
        IPAM: subnet ? { Driver: 'default', Config: [{ Subnet: subnet, ...(gateway ? { Gateway: gateway } : {}) }] } : undefined,
      });
      return net.id;
    }),

    removeNetwork: (name) => call(async () => {
      try {
        await docker.getNetwork(name).remove();
      } catch (err) {
        if (err?.statusCode === 404) return;
        throw err;
      }
    }),

    listByLabel: (label) => call(async () => {
      const [containers, networks] = await Promise.all([
        docker.listContainers({ all: true, filters: toLabelFilter(label) }),
        docker.listNetworks({ filters: toLabelFilter(label) }),
      ]);
      return { containers, networks };
    }),

    createContainer: (spec) => call(async () => {
      const {
        name, image, env, cmd, entrypoint, workingDir, labels, network, publish, resources, restart,
        securityOpt, capDrop, capAdd, readonlyRootfs, tmpfs, user, dns,
      } = spec;
      const exposed = {};
      const bindings = {};
      for (const p of publish || []) {
        const key = `${p.containerPort}/tcp`;
        exposed[key] = {};
        (bindings[key] ||= []).push({ HostIp: p.hostIp || '', HostPort: String(p.hostPort ?? '') });
      }
      const body = {
        name,
        Image: image,
        Env: Array.isArray(env) ? env : Object.entries(env || {}).map(([k, v]) => `${k}=${v}`),
        Cmd: cmd,
        Entrypoint: entrypoint,
        WorkingDir: workingDir,
        User: user,
        Labels: labels || {},
        ExposedPorts: exposed,
        HostConfig: {
          NetworkMode: network?.name,
          PortBindings: bindings,
          NanoCpus: resources?.nanoCpus,
          Memory: resources?.memory,
          MemoryReservation: resources?.memoryReservation,
          PidsLimit: resources?.pidsLimit,
          RestartPolicy: restart ? { Name: restart.name || 'no', MaximumRetryCount: restart.maximumRetryCount || 0 } : undefined,
          SecurityOpt: securityOpt,
          CapDrop: capDrop,
          CapAdd: capAdd,
          ReadonlyRootfs: !!readonlyRootfs,
          Tmpfs: tmpfs,
          Dns: dns,
        },
      };
      if (network?.name) {
        body.NetworkingConfig = {
          EndpointsConfig: {
            [network.name]: {
              IPAMConfig: network.ip ? { IPv4Address: network.ip } : undefined,
              Aliases: network.aliases || [],
            },
          },
        };
      }
      const c = await docker.createContainer(body);
      return c.id;
    }),

    connectNetwork: (containerId, networkName, { ip, aliases } = {}) => call(async () => {
      await docker.getNetwork(networkName).connect({
        Container: containerId,
        EndpointConfig: { IPAMConfig: ip ? { IPv4Address: ip } : undefined, Aliases: aliases || [] },
      });
    }),

    putFiles: (containerId, files) => call(async () => {
      await docker.getContainer(containerId).putArchive(buildTar(files), { path: '/' });
    }),

    start: (id) => call(async () => { await docker.getContainer(id).start(); }),

    stop: (id, timeoutSec = 10) => call(async () => {
      try {
        await docker.getContainer(id).stop({ t: timeoutSec });
      } catch (err) {
        if (err?.statusCode === 304) return;
        throw err;
      }
    }),

    remove: (id, { force = false } = {}) => call(async () => {
      try {
        await docker.getContainer(id).remove({ force, v: true });
      } catch (err) {
        if (err?.statusCode === 404) return;
        throw err;
      }
    }),

    inspectContainer: (id) => call(() => docker.getContainer(id).inspect()),

    logs: (id, { tail, since } = {}) => call(async () => {
      const buf = await docker.getContainer(id).logs({
        stdout: true, stderr: true, follow: false, timestamps: false,
        ...(tail != null ? { tail } : {}),
        ...(since != null ? { since } : {}),
      });
      return demuxLogs(buf);
    }),

    stats: (id) => call(async () => {
      const s = await docker.getContainer(id).stats({ stream: false });
      const cpuDelta = (s.cpu_stats?.cpu_usage?.total_usage || 0) - (s.precpu_stats?.cpu_usage?.total_usage || 0);
      const sysDelta = (s.cpu_stats?.system_cpu_usage || 0) - (s.precpu_stats?.system_cpu_usage || 0);
      const cpus = s.cpu_stats?.online_cpus || s.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
      const cpuPercent = sysDelta > 0 && cpuDelta > 0 ? (cpuDelta / sysDelta) * cpus * 100 : 0;
      const cache = s.memory_stats?.stats?.inactive_file ?? s.memory_stats?.stats?.cache ?? 0;
      const memBytes = Math.max(0, (s.memory_stats?.usage || 0) - cache);
      let netRx = 0;
      let netTx = 0;
      for (const n of Object.values(s.networks || {})) {
        netRx += n.rx_bytes || 0;
        netTx += n.tx_bytes || 0;
      }
      return { cpuPercent, memBytes, netRx, netTx };
    }),
  };
}
