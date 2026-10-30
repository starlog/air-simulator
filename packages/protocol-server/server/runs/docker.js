// Thin Docker adapter over dockerode.
import { Readable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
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
 * Splits 'registry:5000/repo/name:tag' into { repo, tag } (tag defaults to 'latest').
 * @param {string} ref
 * @returns {{ repo: string, tag: string }}
 */
export function splitRef(ref) {
  const s = String(ref);
  const slash = s.lastIndexOf('/');
  const colon = s.lastIndexOf(':');
  if (colon > slash) return { repo: s.slice(0, colon), tag: s.slice(colon + 1) };
  return { repo: s, tag: 'latest' };
}

/**
 * Parses the JSON-lines output of POST /images/load.
 * @param {string} output
 * @returns {{ imageIds: string[], refs: string[], output: string }}
 */
export function parseLoadOutput(output) {
  const imageIds = [];
  const refs = [];
  const texts = [];
  for (const line of String(output).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      texts.push(line);
      continue;
    }
    if (msg?.error || msg?.errorDetail) {
      throw new HttpError(400, 'image-load-failed', `docker load failed: ${msg.errorDetail?.message || msg.error}`);
    }
    if (typeof msg?.stream === 'string') texts.push(msg.stream);
  }
  for (const t of texts) {
    for (const m of t.matchAll(/Loaded image ID:\s*(sha256:[a-f0-9]{64})/g)) imageIds.push(m[1]);
    for (const m of t.matchAll(/Loaded image:\s*(\S+)/g)) refs.push(m[1]);
  }
  return { imageIds, refs, output };
}

/**
 * Converts the adapter mount specs to Engine API HostConfig.Mounts entries.
 * @param {Array<{ type?: 'volume'|'bind'|'tmpfs', source?: string, target: string, readOnly?: boolean,
 *   labels?: Record<string, string> }>} [mounts] `labels` are applied when docker creates the named volume.
 * @returns {object[]|undefined}
 */
export function toEngineMounts(mounts) {
  if (!Array.isArray(mounts) || !mounts.length) return undefined;
  return mounts.map((m) => {
    const type = m.type || 'volume';
    return {
      Type: type,
      ...(m.source !== undefined ? { Source: m.source } : {}),
      Target: m.target,
      ReadOnly: !!m.readOnly,
      ...(type === 'volume' && m.labels ? { VolumeOptions: { Labels: { ...m.labels } } } : {}),
    };
  });
}

/**
 * Builds the dockerode pull auth config from `{ username, password }` (plus the registry host).
 * @param {{ username?: string, password?: string, serveraddress?: string, registry?: string }} [auth]
 * @returns {object|undefined}
 */
export function toAuthConfig(auth) {
  if (!auth || typeof auth !== 'object') return undefined;
  const serveraddress = auth.serveraddress || auth.registry;
  return {
    ...(auth.username !== undefined ? { username: auth.username } : {}),
    ...(auth.password !== undefined ? { password: auth.password } : {}),
    ...(serveraddress ? { serveraddress } : {}),
  };
}

/** Maps an engine / dockerode error to the HttpError the adapter throws ('docker-error', 502). */
function toHttpError(err) {
  if (err instanceof HttpError) return err;
  return new HttpError(502, 'docker-error', err?.message || String(err), err?.statusCode ? { engineStatus: err.statusCode } : undefined);
}

/**
 * Decodes a raw Docker event stream (JSON objects separated by newlines) into an object-mode Readable
 * that emits one decoded event per 'data' (and is async-iterable). Blank or malformed lines are skipped.
 * Destroying the returned stream destroys the source; a source error (or a close before its end)
 * destroys the returned stream with mapError(err).
 * @param {import('node:stream').Readable|import('node:events').EventEmitter} source
 * @param {{ mapError?: (err: Error) => Error }} [options]
 * @returns {import('node:stream').Readable}
 */
export function decodeEvents(source, { mapError = (e) => e } = {}) {
  const decoder = new StringDecoder('utf8');
  let buf = '';
  let ended = false;
  const parse = (line) => {
    const t = line.trim();
    if (!t) return undefined;
    try {
      return JSON.parse(t);
    } catch {
      return undefined;
    }
  };
  const onData = (chunk) => {
    buf += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const ev = parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      if (ev !== undefined && !out.push(ev)) source.pause?.();
    }
  };
  const onEnd = () => {
    if (ended) return;
    ended = true;
    const ev = parse(buf + decoder.end());
    buf = '';
    if (ev !== undefined) out.push(ev);
    out.push(null);
  };
  const onError = (err) => {
    if (!out.destroyed) out.destroy(mapError(err || new Error('docker event stream failed')));
  };
  const onClose = () => {
    if (!ended && !out.destroyed) out.destroy(mapError(new Error('docker event stream closed')));
  };
  const detach = () => {
    source.removeListener?.('data', onData);
    source.removeListener?.('end', onEnd);
    source.removeListener?.('error', onError);
    source.removeListener?.('close', onClose);
  };
  const out = new Readable({
    objectMode: true,
    read() {
      source.resume?.();
    },
    destroy(err, cb) {
      detach();
      source.on?.('error', () => {}); // late source errors after our teardown are irrelevant
      try {
        source.destroy?.();
      } catch {
        // ignore
      }
      cb(err);
    },
  });
  source.on('data', onData);
  source.on('end', onEnd);
  source.on('error', onError);
  source.on('close', onClose);
  return out;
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
      throw toHttpError(err);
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

    /**
     * Loads an image archive (`docker save` tar, plain or gzip) via the Engine API.
     * @param {import('node:stream').Readable} stream Archive bytes.
     * @returns {Promise<{ imageIds: string[], refs: string[], output: string }>} Ids/refs reported by the engine.
     */
    loadImage: (stream) => call(async () => {
      const res = await docker.loadImage(stream, { quiet: true });
      const parts = [];
      if (Buffer.isBuffer(res) || typeof res === 'string') parts.push(Buffer.from(res));
      else if (res && typeof res[Symbol.asyncIterator] === 'function') {
        for await (const chunk of res) parts.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const output = Buffer.concat(parts).toString('utf8');
      return parseLoadOutput(output);
    }),

    /**
     * Tags an image: imageId (or any ref) -> ref ('repo:tag', tag defaults to latest).
     * @param {string} imageId
     * @param {string} ref
     */
    tagImage: (imageId, ref) => call(async () => {
      const { repo, tag } = splitRef(ref);
      await docker.getImage(imageId).tag({ repo, tag });
    }),

    /**
     * Removes a ref (untags; deletes the image when it was its last ref). Missing refs are ignored.
     * Engine conflicts (e.g. a container uses the image) surface as docker-error with engineStatus 409.
     * @param {string} ref
     * @returns {Promise<boolean>} false when the ref did not exist.
     */
    removeImage: (ref) => call(async () => {
      try {
        await docker.getImage(ref).remove({ noprune: false });
        return true;
      } catch (err) {
        if (err?.statusCode === 404) return false;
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
      const [containers, networks, volumes] = await Promise.all([
        docker.listContainers({ all: true, filters: toLabelFilter(label) }),
        docker.listNetworks({ filters: toLabelFilter(label) }),
        // Volumes are best effort: an engine that cannot list them must not break the listing.
        docker.listVolumes({ filters: toLabelFilter(label) }).then((r) => r?.Volumes || [], () => []),
      ]);
      return { containers, networks, volumes };
    }),

    /**
     * Pulls an image from a registry (only called for refs under SIM_ALLOWED_REGISTRIES, §S5).
     * @param {string} ref image reference.
     * @param {{ auth?: { username: string, password: string, serveraddress?: string } }} [options]
     * @returns {Promise<{ ref: string, imageId: string|null }>}
     */
    pull: (ref, { auth } = {}) => call(async () => {
      const authconfig = toAuthConfig(auth);
      const stream = await docker.pull(ref, authconfig ? { authconfig } : {});
      await new Promise((resolve, reject) => {
        docker.modem.followProgress(stream, (err, output) => {
          if (err) return reject(err);
          const bad = (output || []).find((o) => o?.error || o?.errorDetail);
          if (bad) return reject(new HttpError(502, 'image-pull-failed', `docker pull ${ref} failed: ${bad.errorDetail?.message || bad.error}`));
          return resolve(output);
        });
      });
      const inspect = await docker.getImage(ref).inspect().catch(() => null);
      return { ref, imageId: inspect?.Id ?? null };
    }),

    /**
     * Removes a named volume. Missing volumes are ignored.
     * @param {string} name
     * @returns {Promise<boolean>} false when the volume did not exist.
     */
    removeVolume: (name) => call(async () => {
      try {
        await docker.getVolume(name).remove();
        return true;
      } catch (err) {
        if (err?.statusCode === 404) return false;
        throw err;
      }
    }),

    createContainer: (spec) => call(async () => {
      const {
        name, image, env, cmd, entrypoint, workingDir, labels, network, publish, resources, restart,
        securityOpt, capDrop, capAdd, readonlyRootfs, tmpfs, user, dns, binds, mounts,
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
          Binds: Array.isArray(binds) && binds.length ? binds : undefined,
          Mounts: toEngineMounts(mounts),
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

    /**
     * Extracts regular files into a container (usually created, not started yet).
     * @param {string} containerId
     * @param {Array<{ path: string, content: string|Buffer, mode?: number, uid?: number, gid?: number }>} files
     *   `path` is relative to `options.path` (a leading '/' is ignored).
     * @param {{ path?: string }} [options] archive extraction directory (default '/'). Use the mount point itself
     *   for named volumes in read-only-rootfs containers (docs/m4-contracts.md §K2).
     */
    putFiles: (containerId, files, { path = '/' } = {}) => call(async () => {
      await docker.getContainer(containerId).putArchive(buildTar(files), { path: path || '/' });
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

    /**
     * Subscribes to engine events (GET /events, streaming).
     * @param {{ filters?: object, since?: string|number, until?: string|number }} [options]
     *   filters e.g. { type: ['container'], label: ['k=v'], event: ['die', 'start'] }; since/until: unix seconds
     *   (or 'seconds.nanoseconds').
     * @returns {Promise<import('node:stream').Readable>} object-mode stream (also an async iterator) of decoded
     *   events ({ Type, Action, Actor: { ID, Attributes }, time, timeNano, ... }); stream errors are HttpError
     *   'docker-error'. Destroy it to unsubscribe. The underlying socket does not keep the process alive.
     */
    events: ({ filters, since, until } = {}) => call(async () => {
      const raw = await docker.getEvents({
        ...(filters ? { filters } : {}),
        ...(since != null ? { since: String(since) } : {}),
        ...(until != null ? { until: String(until) } : {}),
      });
      (raw?.socket || raw?.connection)?.unref?.();
      return decodeEvents(raw, { mapError: toHttpError });
    }),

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
