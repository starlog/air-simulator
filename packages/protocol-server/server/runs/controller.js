// Run controller: lifecycle state machine (start, stop, restart, prune, reconcile).
import crypto from 'node:crypto';
import { BUILTIN_DEFAULTS } from '@airsim/shared/config-schema';
import { HttpError } from '../errors.js';
import {
  prepareRun,
  isPassthrough,
  resolveCompatRules,
  resolvedByLabel,
  buildDeclaration,
  imageHasHealthcheck,
  pullDecision,
  hasExternalEgress,
  externalEgressSummary,
  validateExternalEgress,
  applySystemFields,
} from './prepare.js';
import { readImageMetadata, resolveSupportedVersion } from '../metadata/index.js';
import { compilePlan } from '../compiler/index.js';
import { imagePlatform } from '../images/index.js';
import { runSwap } from './swap.js';
import { auditTarget, startAuditLoop, AUDIT_INTERVAL_MS } from './audit.js';
import { interfacesEnv, replicaTargets, replicaCountOf, withReplicas, tlsTerminateServiceIds } from './topology.js';
import { ENC_PREFIX } from '../secrets/index.js';
import { createRunTls } from '../tls/index.js';

export const RUN_LABEL = 'io.aircode.sim.run';
export const SERVICE_LABEL = 'io.aircode.sim.service';
export const ROLE_LABEL = 'io.aircode.sim.role';
export const NETWORK_LABEL = 'io.aircode.sim.network';

export const ACTIVE_STATUSES = ['pending', 'preparing', 'starting', 'running', 'degraded', 'stopping'];
const TERMINAL = new Set(['stopped', 'failed']);
const TRANSITIONS = {
  pending: ['preparing', 'failed', 'stopping'],
  preparing: ['starting', 'failed', 'stopping'],
  starting: ['running', 'degraded', 'failed', 'stopping'],
  running: ['degraded', 'failed', 'stopping'],
  degraded: ['running', 'failed', 'stopping'],
  stopping: ['stopped'],
  stopped: [],
  failed: [],
};
// 'degraded': a service with replicas > 1 where only some replicas are healthy (M4 §S5).
const BAD_SERVICE = new Set(['unhealthy', 'exited', 'violation', 'restarting', 'proxy-failed', 'degraded']);
/** Container event actions the controller reacts to (FR-8.17, AC-13). */
export const WATCHED_EVENTS = ['die', 'start', 'restart', 'health_status', 'oom'];
/** Restart policy of the air-proxy containers (see proxyBaseSpec). */
const PROXY_RESTART = { name: 'on-failure', maximumRetryCount: 5 };
const STOP = Symbol('stop-requested');

const sleep = (ms) => new Promise((r) => {
  const t = setTimeout(r, ms);
  t.unref?.();
});
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

/** Mount point of the proxy disk spool (§S5, §X9). */
export const SPOOL_DIR = '/spool';

/** Name of the named docker volume holding the disk spool of one proxy (§S5). */
export function spoolVolumeName(runId, serviceId) {
  return `airsim_${runId}_${serviceId}_spool`;
}

/** Spool volume names of every proxy a run config can create (services + driver). */
export function spoolVolumesOf(runId, config) {
  return [...(config?.services || []).map((s) => spoolVolumeName(runId, s.id)), spoolVolumeName(runId, 'driver')];
}

/** Mount point of the TLS files (Run CA + terminate leaf certificates) in a proxy (M4 §S6/§X7, §K2). */
export const TLS_DIR = '/run/airsim/tls';
/** Run CA certificate path inside every Target of a TLS run (M4 §S6). */
export const TARGET_CA_FILE = '/etc/airsim/ca.pem';
/** uid/gid of the air-proxy process (key files must be readable by it, §K2). */
const PROXY_UID = 10001;

/** True when the run config issues a Run CA (`run.tls.enabled: true`, M4 §C). */
export function tlsEnabled(config) {
  return config?.run?.tls?.enabled === true;
}

/** Name of the named docker volume holding the TLS files of one proxy (M4 §K2). */
export function tlsVolumeName(runId, serviceId) {
  return `airsim_${runId}_${serviceId}_tls`;
}

/**
 * TLS volume names of the proxies of a run (M4 §K2): none unless `run.tls.enabled`; with a topology only the
 * proxies that front a terminate service, otherwise every service proxy.
 * @param {string} runId
 * @param {object} config run config.
 * @param {object} [topology] planned topology of the run.
 * @returns {string[]}
 */
export function tlsVolumesOf(runId, config, topology) {
  if (!tlsEnabled(config)) return [];
  const out = [];
  for (const svc of config?.services || []) {
    const topo = topology?.services?.find((t) => t.serviceId === svc.id);
    if (topology?.services && !tlsTerminateServiceIds(topo, svc).length) continue;
    out.push(tlsVolumeName(runId, svc.id));
  }
  return out;
}

/**
 * Target env of a TLS run (M4 §S6): the CA file for Node (`NODE_EXTRA_CA_CERTS`) and others (`AIRSIM_CA_FILE`);
 * `SSL_CERT_FILE` only for services without `egress.allow` (it replaces the public trust store of OpenSSL clients).
 * @param {object} svcCfg service config.
 * @returns {Record<string, string>}
 */
export function tlsTargetEnv(svcCfg) {
  const external = Array.isArray(svcCfg?.egress?.allow) && svcCfg.egress.allow.length > 0;
  return {
    NODE_EXTRA_CA_CERTS: TARGET_CA_FILE,
    AIRSIM_CA_FILE: TARGET_CA_FILE,
    ...(external ? {} : { SSL_CERT_FILE: TARGET_CA_FILE }),
  };
}

function tlsCaUnavailable(runId, serviceId) {
  return new HttpError(409, 'tls-ca-unavailable', `the Run CA of ${runId} is not available (the server restarted after the run started); `
    + 'new Targets of this TLS run cannot get the CA certificate', { runId, ...(serviceId ? { serviceId } : {}) });
}

/**
 * Target env: config `env` plus `secretEnv` (secretEnv wins), encrypted values ('enc:v1:...') decrypted
 * with `secrets.decrypt` (§S5, §S11).
 * @param {object} svcCfg service config.
 * @param {{ decrypt?: (v: string) => string }} [secrets]
 * @returns {Record<string, string>}
 * @throws {HttpError} 500 secret-decrypt-failed (the value itself is never included).
 */
export function targetEnv(svcCfg, secrets) {
  const out = {};
  const put = (k, v) => {
    if (typeof v === 'string' && v.startsWith(ENC_PREFIX) && typeof secrets?.decrypt === 'function') {
      try {
        out[k] = secrets.decrypt(v);
      } catch (err) {
        throw new HttpError(500, 'secret-decrypt-failed', `service ${svcCfg?.id}: could not decrypt ${k}: ${err?.message || err}`, { serviceId: svcCfg?.id, key: k });
      }
    } else out[k] = v;
  };
  for (const [k, v] of Object.entries(svcCfg?.env || {})) put(k, v);
  for (const [k, v] of Object.entries(svcCfg?.secretEnv || {})) put(k, v);
  return out;
}

/** Generates a run id `r-YYYYMMDD-xxxx`. */
export function newRunId(now = new Date()) {
  const d = now.toISOString().slice(0, 10).replace(/-/g, '');
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const bytes = crypto.randomBytes(4);
  let x = '';
  for (const b of bytes) x += alphabet[b % alphabet.length];
  return `r-${d}-${x}`;
}

/** Parses the config restart policy ('no' | 'on-failure' | 'on-failure:N'). */
export function restartPolicy(value) {
  const m = /^on-failure(?::(\d+))?$/.exec(String(value || 'no'));
  if (!m) return { name: 'no', maximumRetryCount: 0 };
  return { name: 'on-failure', maximumRetryCount: m[1] ? Number(m[1]) : 0 };
}

/** Services in dependsOn topological order (dependencies first, config order for ties). */
export function startOrder(services = []) {
  const byId = new Map(services.map((s) => [s.id, s]));
  const out = [];
  const state = new Map();
  const visit = (s) => {
    if (state.get(s.id) === 2) return;
    if (state.get(s.id) === 1) return; // cycle (rejected by config validation)
    state.set(s.id, 1);
    for (const d of s.dependsOn || []) {
      const dep = byId.get(d.service);
      if (dep) visit(dep);
    }
    state.set(s.id, 2);
    out.push(s);
  };
  for (const s of services) visit(s);
  return out;
}

function fileMode(mode) {
  if (mode === undefined || mode === null) return undefined;
  if (typeof mode === 'number') return mode;
  const s = String(mode).trim();
  return /^0?o?[0-7]{3,4}$/.test(s) ? parseInt(s.replace(/^0?o/, ''), 8) : Number(s) || undefined;
}

function toTarFiles(files = []) {
  return files.map((f) => ({ path: f.path, content: f.content ?? '', mode: fileMode(f.mode), uid: f.uid, gid: f.gid }));
}

function ipToInt(ip) {
  return String(ip).split('.').reduce((acc, part) => ((acc * 256) + (Number(part) || 0)), 0);
}

function intToIp(n) {
  return [Math.floor(n / 16777216) % 256, Math.floor(n / 65536) % 256, Math.floor(n / 256) % 256, n % 256].join('.');
}

function graceSec(ms) {
  return Math.max(0, Math.ceil((Number(ms) || 10000) / 1000));
}

function errorInfo(err) {
  return {
    code: err?.code && typeof err.code === 'string' ? err.code : 'internal_error',
    message: err?.message || String(err),
    ...(err?.details ? { details: err.details } : {}),
  };
}

/**
 * True when Docker will restart a container that just died (restart policy semantics of the engine:
 * on-failure restarts a non-zero exit while restartCount < maximumRetryCount, 0 = unlimited).
 * @param {{ name: string, maximumRetryCount: number }} policy
 * @param {number|null} exitCode
 * @param {number} restartCount restarts done so far.
 */
export function willRestart(policy, exitCode, restartCount = 0) {
  if (policy?.name !== 'on-failure') return false;
  if (exitCode === 0 || exitCode === null || exitCode === undefined || Number.isNaN(exitCode)) return false;
  const max = Number(policy.maximumRetryCount) || 0;
  return max === 0 || (Number(restartCount) || 0) < max;
}

/**
 * Creates the run controller.
 * @param {object} ctx { config, store, docker, catalog, ingest, hub, log, controllerOptions? }.
 *   controllerOptions: { healthPollMs, auditIntervalMs, proxyReadyTimeoutMs, flushTimeoutMs,
 *   eventsRetryMs, eventsRetryMaxMs, dieVerifyMs, controlConnectTimeoutMs, createRunTls? (Run CA factory, default
 *   tls/index.js) }.
 * @returns {object} Controller API (prepare, createRun, getRun, listRuns, stopRun, restartService, swapService,
 *   deleteRun, reconcile, orphans, listOrphans, prune, audit, settled, close).
 */
export function createRunController(ctx) {
  const opts = {
    healthPollMs: 1000,
    auditIntervalMs: AUDIT_INTERVAL_MS,
    proxyReadyTimeoutMs: 30000,
    flushTimeoutMs: 10000,
    eventsRetryMs: 500, // first resubscribe delay after the Docker event stream failed (doubles per failure)
    eventsRetryMaxMs: 30000,
    dieVerifyMs: 1000, // re-inspect a Target this long after a 'die' announced as 'restarting'
    controlConnectTimeoutMs: 5000, // swap: wait this long for a recreated proxy's control channel
    ...(ctx.controllerOptions || {}),
  };
  const log = ctx.log || { info() {}, warn() {}, error() {}, debug() {} };
  const active = new Map(); // runId -> runtime
  const reservedPorts = new Set();
  let controllerClosed = false;

  const store = () => ctx.store;
  const docker = () => ctx.docker;

  function publish(runId, type, data) {
    try {
      ctx.hub?.publish?.(runId, type, data);
    } catch (err) {
      log.warn?.({ err: err?.message }, 'hub publish failed');
    }
  }

  // ── Status helpers ──────────────────────────────────────────────────────────

  async function setRunStatus(runId, status, reason, patch) {
    const cur = await store().runs.get(runId);
    if (!cur) return null;
    if (cur.status !== status && !(TRANSITIONS[cur.status] || []).includes(status)) {
      log.warn?.({ runId, from: cur.status, to: status }, 'ignored invalid run status transition');
      return null;
    }
    let doc = cur;
    if (cur.status !== status) doc = (await store().runs.setStatus(runId, status, reason ?? null)) || cur;
    if (patch && Object.keys(patch).length) doc = (await store().runs.update(runId, patch)) || doc;
    if (cur.status !== status) {
      publish(runId, 'run.status', { runId, status, reason: reason ?? null, cleanup: doc?.cleanup ?? null, error: doc?.error ?? null });
    }
    return doc;
  }

  async function updateRun(runId, patch) {
    const doc = await store().runs.update(runId, patch);
    if (patch.cleanup !== undefined) {
      publish(runId, 'run.status', { runId, status: doc?.status, cleanup: patch.cleanup, leftovers: patch.leftovers });
    }
    return doc;
  }

  async function setServiceStatus(rt, serviceId, status, reason, extra = {}) {
    const runId = typeof rt === 'string' ? rt : rt.runId;
    const s = typeof rt === 'string' ? null : rt.services.get(serviceId);
    if (s) {
      s.status = status;
      if (typeof extra.restartCount === 'number') s.restartCount = extra.restartCount;
    }
    await store().services.upsert(runId, serviceId, { status, statusReason: reason ?? null, statusAt: new Date(), ...extra });
    publish(runId, 'service.status', { serviceId, status, reason: reason ?? null, ...extra });
  }

  // ── Runtime state ───────────────────────────────────────────────────────────

  function newRuntime(runId, config) {
    const rt = {
      runId,
      config,
      topology: null,
      services: new Map(),
      driver: null,
      resources: { containers: new Map(), networks: new Set() },
      healthWaits: new Map(),
      ports: [],
      expose: [],
      stopRequested: false,
      work: null,
      stopPromise: null,
      audit: null,
      events: null, // Docker event subscription while running/degraded
      eventChain: Promise.resolve(),
      tls: null, // Run CA (createRunTls) of a run.tls.enabled run; in memory only, lost on server restart (M4 §S6)
      tlsLeaves: null, // serviceId -> { certPem, keyPem } terminate leaves issued by the Run CA
    };
    rt.abort = new Promise((resolve) => {
      rt.onAbort = resolve;
    });
    return rt;
  }

  function checkStop(rt) {
    if (rt.stopRequested) throw STOP;
  }

  function untilStop(rt, promise) {
    return Promise.race([promise, rt.abort.then(() => { throw STOP; })]);
  }

  function track(rt, id, name, role, serviceId) {
    rt.resources.containers.set(id, { id, name, role, serviceId });
  }

  function serviceRuntime(svcCfg, prepSvc, topo) {
    return {
      serviceId: svcCfg.id,
      cfg: svcCfg,
      virtual: !!svcCfg.virtual,
      topo,
      imageId: prepSvc?.image?.id ?? null,
      imageRef: prepSvc?.image?.ref ?? svcCfg.image ?? null,
      imageHealthcheck: !!prepSvc?.image?.healthcheck,
      proxyId: null,
      targetId: null, // replica 0
      replicaCount: replicaCountOf(svcCfg), // M4 §S5: Target replicas (1 = M3 behaviour)
      targetIds: [], // replicas > 1 only: container id per replica (index = replica)
      replicaStates: [], // replicas > 1 only: [{ state, restarts, exitCode? }] per replica
      status: 'created',
      busy: false,
      restartCount: 0, // Docker RestartCount of the current Target container (as last seen)
      proxyRestartCount: 0,
      proxyDown: false,
      oom: false,
      following: null, // container id whose health is being followed after a (re)start event
    };
  }

  /** Rebuilds an in-memory runtime from the DB (after a server restart). */
  async function rehydrate(run) {
    const rt = newRuntime(run._id, run.config);
    rt.topology = run.topology || null;
    rt.expose = run.expose || [];
    const records = await store().services.listByRun(run._id);
    const byId = new Map(records.map((r) => [r.serviceId, r]));
    for (const svcCfg of run.config?.services || []) {
      const rec = byId.get(svcCfg.id);
      const topo = rt.topology?.services?.find((t) => t.serviceId === svcCfg.id) || null;
      const s = serviceRuntime(svcCfg, rec, topo);
      s.proxyId = rec?.docker?.proxyId ?? null;
      s.targetId = rec?.docker?.targetId ?? null;
      s.status = rec?.status ?? 'created';
      s.restartCount = rec?.restartCount ?? 0;
      rt.services.set(svcCfg.id, s);
      if (s.proxyId) track(rt, s.proxyId, topo?.containers?.proxy, 'proxy', svcCfg.id);
      if (s.replicaCount > 1) {
        // Every replica is adopted (reconcile after a server restart, M4 §S5).
        const reps = repsOf(s);
        s.targetIds = Array.isArray(rec?.docker?.targetIds) ? rec.docker.targetIds.slice() : s.targetId ? [s.targetId] : [];
        if (!s.targetId && s.targetIds[0]) s.targetId = s.targetIds[0];
        const recReplicas = Array.isArray(rec?.replicas) ? rec.replicas : [];
        s.replicaStates = s.targetIds.map((_, i) => {
          const r = recReplicas.find((x) => x?.replica === i);
          return { state: r?.state ?? 'starting', restarts: r?.restarts ?? 0 };
        });
        s.targetIds.forEach((id, i) => {
          if (id) track(rt, id, reps[i]?.name ?? topo?.containers?.target, 'target', svcCfg.id);
        });
      } else if (s.targetId) track(rt, s.targetId, topo?.containers?.target, 'target', svcCfg.id);
    }
    const drv = byId.get('driver');
    if (drv?.docker?.proxyId) {
      rt.driver = { proxyId: drv.docker.proxyId };
      track(rt, drv.docker.proxyId, rt.topology?.driver?.container, 'driver', 'driver');
    }
    for (const n of rt.topology?.networks || []) rt.resources.networks.add(n.name);
    for (const e of rt.expose) reservedPorts.add(e.hostPort);
    rt.ports = rt.expose.map((e) => e.hostPort);
    return rt;
  }

  async function runtimeFor(run) {
    let rt = active.get(run._id);
    if (!rt) {
      rt = await rehydrate(run);
      active.set(run._id, rt);
    }
    return rt;
  }

  async function getRunDoc(runId) {
    const run = await store().runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    return run;
  }

  // ── Docker resource listing ─────────────────────────────────────────────────

  function containerName(c) {
    return (c.Names?.[0] || c.Name || '').replace(/^\//, '');
  }

  async function listResources(label) {
    if (typeof docker()?.listByLabel !== 'function') return { containers: [], networks: [] };
    const r = await docker().listByLabel(label);
    return {
      containers: (r?.containers || []).map((c) => ({
        id: c.Id,
        name: containerName(c),
        runId: c.Labels?.[RUN_LABEL],
        serviceId: c.Labels?.[SERVICE_LABEL] ?? null,
        role: c.Labels?.[ROLE_LABEL] ?? null,
        state: c.State ?? null,
        ports: c.Ports || [],
      })),
      networks: (r?.networks || []).map((n) => ({
        id: n.Id,
        name: n.Name,
        runId: n.Labels?.[RUN_LABEL],
        subnets: (n.IPAM?.Config || []).map((x) => x.Subnet).filter(Boolean),
      })),
      volumes: (r?.volumes || []).map((v) => ({
        name: v.Name,
        runId: v.Labels?.[RUN_LABEL],
        serviceId: v.Labels?.[SERVICE_LABEL] ?? null,
      })),
    };
  }

  function groupByRun(res) {
    const groups = new Map();
    const g = (runId) => {
      if (!groups.has(runId)) groups.set(runId, { runId, containers: [], networks: [], volumes: [] });
      return groups.get(runId);
    };
    for (const c of res.containers) if (c.runId) g(c.runId).containers.push(c);
    for (const n of res.networks) if (n.runId) g(n.runId).networks.push(n);
    for (const v of res.volumes || []) if (v.runId) g(v.runId).volumes.push(v);
    return groups;
  }

  /** Merges volume lists by name ({ name } entries or plain names). */
  function mergeVolumes(...lists) {
    const out = new Map();
    for (const list of lists) {
      for (const v of list || []) {
        const name = typeof v === 'string' ? v : v?.name;
        if (name && !out.has(name)) out.set(name, typeof v === 'string' ? { name } : v);
      }
    }
    return [...out.values()];
  }

  async function removeResources({ containers = [], networks = [], volumes = [] }) {
    const failed = [];
    let removedContainers = 0;
    let removedNetworks = 0;
    let removedVolumes = 0;
    for (const c of containers) {
      try {
        await docker().remove(c.id, { force: true });
        removedContainers += 1;
      } catch (err) {
        failed.push({ kind: 'container', id: c.id, name: c.name, error: err.message });
      }
    }
    for (const n of networks) {
      try {
        await docker().removeNetwork(n.name || n.id);
        removedNetworks += 1;
      } catch (err) {
        failed.push({ kind: 'network', id: n.id ?? n.name, name: n.name, error: err.message });
      }
    }
    // Spool volumes (after their proxies are gone; a missing volume is not an error).
    if (volumes.length && typeof docker()?.removeVolume === 'function') {
      for (const v of volumes) {
        try {
          if ((await docker().removeVolume(v.name)) !== false) removedVolumes += 1;
        } catch (err) {
          failed.push({ kind: 'volume', id: v.name, name: v.name, error: err.message });
        }
      }
    }
    return { removed: { containers: removedContainers, networks: removedNetworks, volumes: removedVolumes }, failed };
  }

  // ── Expose ports ────────────────────────────────────────────────────────────

  async function dockerUsedPorts() {
    const used = new Set();
    try {
      let list = [];
      if (typeof docker().listContainers === 'function') list = await docker().listContainers();
      else if (typeof docker().listByLabel === 'function') list = (await docker().listByLabel(RUN_LABEL))?.containers || [];
      for (const c of list || []) for (const p of c.Ports || []) if (p.PublicPort) used.add(Number(p.PublicPort));
    } catch (err) {
      log.warn?.({ err: err.message }, 'could not list used host ports');
    }
    return used;
  }

  async function allocateExpose(rt) {
    const wanted = [];
    for (const s of rt.config.services || []) for (const e of s.expose || []) wanted.push({ serviceId: s.id, ...e });
    if (!wanted.length) return new Map();
    const used = await dockerUsedPorts();
    const [lo, hi] = ctx.config?.exposePortRange || [20000, 29999];
    const host = ctx.config?.exposeHost || '127.0.0.1';
    let next = lo;
    const byService = new Map();
    for (const w of wanted) {
      let hostPort = w.hostPort;
      if (!hostPort) {
        while (next <= hi && (used.has(next) || reservedPorts.has(next))) next += 1;
        if (next > hi) throw new HttpError(503, 'expose-ports-exhausted', `no free host port left in ${lo}-${hi}`);
        hostPort = next;
        next += 1;
      }
      reservedPorts.add(hostPort);
      rt.ports.push(hostPort);
      const url = `http://${host.includes(':') ? `[${host}]` : host}:${hostPort}`;
      rt.expose.push({ serviceId: w.serviceId, port: w.port, hostPort, url });
      if (!byService.has(w.serviceId)) byService.set(w.serviceId, []);
      byService.get(w.serviceId).push({ containerPort: w.port, hostPort, hostIp: host });
    }
    return byService;
  }

  function releasePorts(rt) {
    for (const p of rt.ports) reservedPorts.delete(p);
    rt.ports = [];
  }

  // ── Container specs ─────────────────────────────────────────────────────────

  function labels(runId, serviceId, role) {
    return { [RUN_LABEL]: runId, [SERVICE_LABEL]: serviceId, [ROLE_LABEL]: role };
  }

  /** Proxies spool ingest batches to a named volume unless SIM_PROXY_SPOOL=false. */
  function spoolEnabled() {
    return ctx.config?.proxySpool !== false;
  }

  function dnsStubEnabled() {
    return ctx.config?.dnsStub === true;
  }

  /** SIM_EGRESS_ALLOW_PRIVATE (M4 §S7, §S8). */
  function egressAllowPrivate() {
    return ctx.config?.egressAllowPrivate === true;
  }

  /** Service config of a run (null for the driver / unknown ids). */
  function svcConfigOf(rt, serviceId) {
    return (rt.config?.services || []).find((c) => c.id === serviceId) || null;
  }

  /**
   * DNS stub of one service (§S5; M4 §P): SIM_DNS_STUB, or the service has `egress.allow` (allowed external names
   * resolve through its proxy even when the server stub is off).
   */
  function dnsStubOf(svcCfg) {
    return dnsStubEnabled() || hasExternalEgress(svcCfg);
  }

  /** Proxy env of a service with `egress.allow` (M4 §S7, §X9); {} otherwise (M3 env unchanged). */
  function externalEgressEnv(svcCfg) {
    return hasExternalEgress(svcCfg) && egressAllowPrivate() ? { AIRSIM_EGRESS_ALLOW_PRIVATE: '1' } : {};
  }

  function proxyBaseSpec(rt, { name, serviceId, role, token, mode, subnetsEnv, ctl, publish: pub, tls = false }) {
    const svcCfg = role === 'proxy' ? svcConfigOf(rt, serviceId) : null;
    return {
      name,
      image: rt.proxyImageId || ctx.config?.proxyImage,
      env: {
        AIRSIM_RUN_ID: rt.runId,
        AIRSIM_SERVICE_ID: serviceId,
        AIRSIM_TOKEN: token,
        AIRSIM_INGEST_URL: ctx.config?.ingestUrlForProxies,
        AIRSIM_MODE: mode,
        ...(ctx.config?.proxyRingSize ? { AIRSIM_RING_SIZE: String(ctx.config.proxyRingSize) } : {}),
        ...(ctx.config?.proxyHeartbeatMs ? { AIRSIM_HEARTBEAT_MS: String(ctx.config.proxyHeartbeatMs) } : {}),
        ...(spoolEnabled() ? { AIRSIM_SPOOL_DIR: SPOOL_DIR } : {}),
        ...(spoolEnabled() && ctx.config?.proxySpoolMaxBytes ? { AIRSIM_SPOOL_MAX_BYTES: String(ctx.config.proxySpoolMaxBytes) } : {}),
        ...(role === 'proxy' && dnsStubOf(svcCfg) ? { AIRSIM_DNS_STUB: '1' } : {}),
        ...(role === 'proxy' ? externalEgressEnv(svcCfg) : {}),
        ...(tls ? { AIRSIM_TLS_DIR: TLS_DIR } : {}),
        ...subnetsEnv,
      },
      labels: labels(rt.runId, serviceId, role),
      // Disk spool of the ingest client (§S5): one named volume per proxy, removed with the run.
      mounts: [
        ...(spoolEnabled() ? [{
          type: 'volume',
          source: spoolVolumeName(rt.runId, serviceId),
          target: SPOOL_DIR,
          labels: { [RUN_LABEL]: rt.runId, [SERVICE_LABEL]: serviceId },
        }] : []),
        // TLS files (M4 §K2): the rootfs is read-only, so certificates go into a named volume (removed with the run).
        ...(tls ? [{
          type: 'volume',
          source: tlsVolumeName(rt.runId, serviceId),
          target: TLS_DIR,
          labels: { [RUN_LABEL]: rt.runId, [SERVICE_LABEL]: serviceId },
        }] : []),
      ],
      network: { name: ctl.name, ip: ctl.ip },
      publish: pub || [],
      restart: { name: 'on-failure', maximumRetryCount: 5 },
      readonlyRootfs: true,
      tmpfs: { '/tmp': 'rw,noexec,nosuid,size=64m' },
      capDrop: ['ALL'],
      securityOpt: ['no-new-privileges:true'],
    };
  }

  /**
   * Container spec of one Target replica.
   * @param {object} [rep] replica `{ name, ip, aliases }` (replicaTargets); default = replica 0 (M3 shape).
   */
  function targetSpec(rt, s, rep) {
    const c = s.cfg;
    const svcNet = s.topo.networks.svc;
    const res = c.resources || {};
    return {
      name: rep?.name ?? s.topo.containers.target,
      image: s.imageId || s.imageRef,
      // Run CA (M4 §S6): the controller values win over config env.
      env: { ...targetEnv(c, ctx.secrets), ...(tlsEnabled(rt.config) ? tlsTargetEnv(c) : {}) },
      ...(c.command?.length ? { cmd: c.command } : {}),
      ...(c.entrypoint?.length ? { entrypoint: c.entrypoint } : {}),
      ...(c.workingDir ? { workingDir: c.workingDir } : {}),
      ...(c.user ? { user: c.user } : {}),
      ...(c.tmpfs && Object.keys(c.tmpfs).length ? { tmpfs: { ...c.tmpfs } } : {}),
      // Config labels first: the controller labels always win (io.aircode.* keys are rejected by validation).
      labels: { ...(c.labels || {}), ...labels(rt.runId, s.serviceId, 'target') },
      network: rep
        ? { name: svcNet.name, ip: rep.ip, aliases: rep.aliases }
        : { name: svcNet.name, ip: svcNet.targetIp, aliases: [s.topo.targetAlias || 'target'] },
      // DNS stub (§S5; M4 §P also with egress.allow): the Target resolves names through its own proxy's svc IP.
      ...(dnsStubOf(c) && svcNet.proxyIp ? { dns: [svcNet.proxyIp] } : {}),
      resources: {
        ...(res.cpus ? { nanoCpus: Math.round(res.cpus * 1e9) } : {}),
        ...(res.memory ? { memory: res.memory } : {}),
        ...(res.memoryReservation ? { memoryReservation: res.memoryReservation } : {}),
        ...(c.pidsLimit ? { pidsLimit: c.pidsLimit } : {}),
      },
      restart: restartPolicy(c.restart),
    };
  }

  /**
   * Creates, fills (files) and starts the Target of a service from its pinned image id.
   * @param {{ status?: string|null }} [o] service status to announce (null = keep the current one, e.g. 'swapping').
   */
  async function createTarget(rt, s, { status = 'starting' } = {}) {
    if (s.replicaCount > 1) return createReplicas(rt, s, { status });
    const caPem = runCaPem(rt, s.serviceId); // before anything is created (409 tls-ca-unavailable)
    const id = await docker().createContainer(targetSpec(rt, s));
    track(rt, id, s.topo.containers.target, 'target', s.serviceId);
    s.targetId = id;
    if (s.cfg.files?.length) await docker().putFiles(id, toTarFiles(s.cfg.files));
    if (caPem) await putTargetCa(id, caPem);
    await docker().start(id);
    markImageUsed(s.imageId);
    if (status) await setServiceStatus(rt, s.serviceId, status, null, { 'docker.targetId': id });
    else await store().services.upsert(rt.runId, s.serviceId, { 'docker.targetId': id });
    return id;
  }

  /** Target replicas `[{ replica, name, ip, aliases }]` of a service (one entry for replicas 1). */
  function repsOf(s) {
    return replicaTargets(s.replicaCount > 1 ? withReplicas(s.topo, s.replicaCount) : s.topo);
  }

  /** Container ids of every Target of a service (replicas > 1: all replicas; otherwise the single Target). */
  function targetIdsOf(s) {
    if (s.replicaCount > 1) return s.targetIds.filter(Boolean);
    return s.targetId ? [s.targetId] : [];
  }

  /** `services.replicas` documents (M4 §S5): [{ replica, containerId, ip, state, restarts }]. */
  function replicaDocs(s) {
    const reps = repsOf(s);
    return reps.map((r, i) => ({
      replica: i,
      containerId: s.targetIds[i] ?? null,
      ip: r.ip,
      state: s.replicaStates[i]?.state ?? 'created',
      restarts: s.replicaStates[i]?.restarts ?? 0,
    }));
  }

  /** Creates, fills (files) and starts every Target replica of a service with replicas > 1 (M4 §S5). */
  async function createReplicas(rt, s, { status = 'starting' } = {}) {
    const caPem = runCaPem(rt, s.serviceId);
    const reps = repsOf(s);
    s.targetIds = [];
    s.replicaStates = [];
    for (const rep of reps) {
      const id = await docker().createContainer(targetSpec(rt, s, rep));
      track(rt, id, rep.name, 'target', s.serviceId);
      s.targetIds[rep.replica] = id;
      s.replicaStates[rep.replica] = { state: 'starting', restarts: 0 };
      if (rep.replica === 0) s.targetId = id;
      if (s.cfg.files?.length) await docker().putFiles(id, toTarFiles(s.cfg.files));
      if (caPem) await putTargetCa(id, caPem);
      await docker().start(id);
    }
    markImageUsed(s.imageId);
    const patch = { 'docker.targetId': s.targetId, 'docker.targetIds': s.targetIds.slice(), replicas: replicaDocs(s) };
    if (status) await setServiceStatus(rt, s.serviceId, status, null, patch);
    else await store().services.upsert(rt.runId, s.serviceId, patch);
    return s.targetId;
  }

  /** Stops and removes every Target replica of a service (restartService). */
  async function removeTargets(rt, s) {
    for (const id of targetIdsOf(s)) {
      await docker().stop(id, graceSec(s.cfg.stopGracePeriod)).catch(() => {});
      await docker().remove(id, { force: true });
      rt.resources.containers.delete(id);
    }
    s.targetId = null;
    s.targetIds = [];
  }

  // ── Run CA (M4 §S6, §K2) ────────────────────────────────────────────────────

  /**
   * CA certificate PEM a new Target of a TLS run needs (null when the run has no TLS).
   * @throws {HttpError} 409 tls-ca-unavailable when the CA is gone (server restart).
   */
  function runCaPem(rt, serviceId) {
    if (!tlsEnabled(rt.config)) return null;
    const pem = rt.tls?.ca?.certPem;
    if (!pem) throw tlsCaUnavailable(rt.runId, serviceId);
    return pem;
  }

  /** Throws 409 tls-ca-unavailable when a TLS run lost its CA (checked before any change). */
  function requireRunCa(rt, serviceId) {
    runCaPem(rt, serviceId);
  }

  /** Puts the Run CA certificate into a created (not yet started) Target: Node reads it only at start (§K2). */
  async function putTargetCa(id, caPem) {
    await docker().putFiles(id, [{ path: TARGET_CA_FILE, content: caPem, mode: 0o644 }]);
  }

  /** SAN names of the terminate leaf of a service: its name (peer alias / SNI) plus the expose host names. */
  function leafNames(serviceId) {
    const names = [serviceId, 'localhost', '127.0.0.1'];
    const host = ctx.config?.exposeHost;
    if (typeof host === 'string' && host && host !== '0.0.0.0' && host !== '::') names.push(host);
    return [...new Set(names)];
  }

  /** Leaf certificate of a terminate service, issued once per run (in memory only). */
  function leafOf(rt, serviceId) {
    if (!rt.tlsLeaves) rt.tlsLeaves = new Map();
    if (!rt.tlsLeaves.has(serviceId)) rt.tlsLeaves.set(serviceId, rt.tls.issue(leafNames(serviceId)));
    return rt.tlsLeaves.get(serviceId);
  }

  /**
   * TLS files of one proxy, relative to TLS_DIR: ca.pem, <svc>.pem, <svc>-key.pem (keys 0600 owned by the proxy
   * user, certificates 0644; the CA key never leaves the server).
   * @param {object} rt
   * @param {string[]} serviceIds terminate services the proxy fronts.
   */
  function proxyTlsFiles(rt, serviceIds) {
    const own = { uid: PROXY_UID, gid: PROXY_UID };
    const files = [{ path: 'ca.pem', content: rt.tls.ca.certPem, mode: 0o644, ...own }];
    for (const id of serviceIds) {
      const leaf = leafOf(rt, id);
      files.push({ path: `${id}.pem`, content: leaf.certPem, mode: 0o644, ...own });
      files.push({ path: `${id}-key.pem`, content: leaf.keyPem, mode: 0o600, ...own });
    }
    return files;
  }

  /** Terminate services a service proxy fronts (own ingress + callers' egress); [] without a Run CA. */
  function proxyTlsServiceIds(rt, s) {
    if (!rt.tls || !tlsEnabled(rt.config)) return [];
    return tlsTerminateServiceIds(s.topo, s.cfg);
  }

  /** Drops the in-memory Run CA and leaf keys of a run (stop, failure, delete). */
  function disposeTls(rt) {
    try {
      rt?.tls?.dispose?.();
    } catch (err) {
      log.warn?.({ runId: rt?.runId, err: err?.message }, 'run CA dispose failed');
    }
    if (rt) {
      rt.tls = null;
      rt.tlsLeaves = null;
    }
  }

  /** Image GC input (§S5, §S10): best effort, never blocks or fails a start. */
  function markImageUsed(imageId) {
    if (!imageId) return;
    const target = typeof ctx.images?.markUsed === 'function' ? ctx.images : ctx.imageGc;
    if (typeof target?.markUsed !== 'function') return;
    try {
      Promise.resolve(target.markUsed(imageId)).catch((err) => log.warn?.({ imageId, err: err?.message }, 'markUsed failed'));
    } catch (err) {
      log.warn?.({ imageId, err: err?.message }, 'markUsed failed');
    }
  }

  // ── Health ──────────────────────────────────────────────────────────────────

  async function probeHealth(rt, s, inspect) {
    const i = inspect || (await docker().inspectContainer(s.targetId));
    const st = i?.State || {};
    const restarts = i?.RestartCount ?? 0;
    if (st.Restarting) return { state: 'restarting', restarts };
    if (!st.Running) {
      if (st.Status === 'created') return { state: 'starting', restarts };
      return { state: 'exited', exitCode: st.ExitCode ?? null, restarts };
    }
    if (s.imageHealthcheck) {
      const hs = st.Health?.Status;
      return { state: hs === 'healthy' ? 'healthy' : hs === 'unhealthy' ? 'unhealthy' : 'starting', restarts };
    }
    const hc = s.cfg.healthcheck || {};
    if (hc.http || hc.tcp) {
      const rec = await store().services.get(rt.runId, s.serviceId);
      const hs = rec?.proxy?.health?.status;
      return { state: hs === 'healthy' ? 'healthy' : hs === 'unhealthy' ? 'unhealthy' : 'starting', restarts };
    }
    return { state: 'healthy', restarts };
  }

  /**
   * Service state of replica states (M4 §S5): `healthy` when all replicas are healthy, `degraded` when some are,
   * `starting` while none is healthy and all are still starting, `unhealthy` otherwise.
   * @param {Array<{ state: string }>} states
   */
  function aggregateReplicas(states) {
    const healthy = states.filter((r) => r.state === 'healthy').length;
    if (states.length && healthy === states.length) return 'healthy';
    if (healthy > 0) return 'degraded';
    if (states.length && states.every((r) => r.state === 'starting')) return 'starting';
    return 'unhealthy';
  }

  /**
   * Probes every replica of a service with replicas > 1.
   * @param {Array<object|null>} [inspects] inspect results by replica (null = container missing).
   * @returns {Promise<{ state: string, restarts: number, replicas: Array<{ state: string, restarts: number,
   *   exitCode?: number|null, error?: string }> }>}
   */
  async function probeReplicas(rt, s, inspects) {
    const replicas = [];
    const reps = repsOf(s);
    for (let i = 0; i < reps.length; i += 1) {
      const id = s.targetIds[i];
      let r;
      if (!id) r = { state: 'exited', exitCode: null, restarts: 0, error: 'container-missing' };
      else {
        try {
          const inspect = inspects ? inspects[i] : await docker().inspectContainer(id);
          r = inspect ? await probeHealth(rt, s, inspect) : { state: 'exited', exitCode: null, restarts: 0, error: 'container-missing' };
        } catch (err) {
          r = { state: 'exited', exitCode: null, restarts: 0, error: err?.message || String(err) };
        }
      }
      replicas.push(r);
    }
    const restarts = replicas.reduce((sum, r) => sum + (Number(r.restarts) || 0), 0);
    return { state: aggregateReplicas(replicas), restarts, replicas };
  }

  /** Stores the replica states of a probe on the runtime; true when they changed. */
  function noteReplicas(s, replicas) {
    const next = replicas.map((r) => ({ state: r.state, restarts: Number(r.restarts) || 0 }));
    const changed = JSON.stringify(next) !== JSON.stringify(s.replicaStates.map((r) => ({ state: r?.state, restarts: Number(r?.restarts) || 0 })));
    s.replicaStates = next;
    return changed;
  }

  /** Startup health of a service with replicas > 1 (see targetHealth). */
  async function replicasHealth(rt, s) {
    const deadline = Date.now() + (Number(s.cfg.startupTimeout) || 120000);
    const policy = restartPolicy(s.cfg.restart);
    const final = (r) => r.state === 'healthy'
      || (r.state === 'exited' && (policy.name === 'no' || (policy.maximumRetryCount > 0 && (r.restarts ?? 0) >= policy.maximumRetryCount)));
    for (;;) {
      if (rt.stopRequested || rt.closed) return { state: 'aborted' };
      const h = await probeReplicas(rt, s);
      if (rt.stopRequested || rt.closed) return { state: 'aborted' };
      noteReplicas(s, h.replicas);
      if (h.state === 'healthy') return h;
      const someHealthy = h.replicas.some((r) => r.state === 'healthy');
      if (h.replicas.every(final)) {
        const exited = h.replicas.find((r) => r.state === 'exited');
        return { ...h, state: someHealthy ? 'degraded' : 'exited', exitCode: exited?.exitCode ?? null, ...(exited?.error ? { error: exited.error } : {}) };
      }
      if (Date.now() >= deadline) return { ...h, state: someHealthy ? 'degraded' : 'unhealthy', reason: 'startup-timeout' };
      await sleep(opts.healthPollMs);
    }
  }

  /**
   * Polls the Target health until it is known, without changing the service status.
   * @returns {Promise<{ state: 'healthy'|'exited'|'unhealthy'|'aborted', restarts?: number, exitCode?: number|null,
   *   error?: string, reason?: string }>}
   */
  async function targetHealth(rt, s) {
    if (s.virtual) return { state: 'healthy', restarts: 0 };
    if (s.replicaCount > 1) return replicasHealth(rt, s);
    const deadline = Date.now() + (Number(s.cfg.startupTimeout) || 120000);
    for (;;) {
      if (rt.stopRequested || rt.closed) return { state: 'aborted' };
      let h;
      try {
        h = await probeHealth(rt, s);
      } catch (err) {
        h = { state: 'exited', error: err.message };
      }
      if (rt.stopRequested || rt.closed) return { state: 'aborted' };
      if (h.state === 'healthy') return h;
      const policy = restartPolicy(s.cfg.restart);
      if (h.state === 'exited' && (policy.name === 'no' || (policy.maximumRetryCount > 0 && h.restarts >= policy.maximumRetryCount))) {
        return h;
      }
      if (Date.now() >= deadline) return { state: 'unhealthy', reason: 'startup-timeout', restarts: h.restarts };
      await sleep(opts.healthPollMs);
    }
  }

  async function waitHealthy(rt, s) {
    if (s.virtual) return 'healthy';
    const h = await targetHealth(rt, s);
    if (h.state === 'aborted') return 'aborted';
    // Replicas (M4 §S5): the per-replica states go with the service status.
    const rx = s.replicaCount > 1 ? { replicas: replicaDocs(s) } : {};
    if (h.state === 'healthy') {
      await setServiceStatus(rt, s.serviceId, 'healthy', null, { restartCount: h.restarts ?? 0, ...rx });
      return 'healthy';
    }
    if (h.state === 'degraded') {
      const bad = (h.replicas || []).map((r, i) => (r.state === 'healthy' ? null : `r${i}:${r.state}`)).filter(Boolean);
      await setServiceStatus(rt, s.serviceId, 'degraded', `replicas not healthy: ${bad.join(', ')}`, { restartCount: h.restarts ?? 0, ...rx });
      return 'degraded';
    }
    if (h.state === 'exited') {
      await setServiceStatus(rt, s.serviceId, 'exited', h.error || `exited with code ${h.exitCode}`, { exitCode: h.exitCode ?? null, restartCount: h.restarts ?? 0, ...rx });
      return 'exited';
    }
    await setServiceStatus(rt, s.serviceId, 'unhealthy', 'startup-timeout', rx);
    return 'unhealthy';
  }

  function healthOf(rt, serviceId) {
    if (!rt.healthWaits.has(serviceId)) {
      const s = rt.services.get(serviceId);
      rt.healthWaits.set(serviceId, waitHealthy(rt, s));
    }
    return rt.healthWaits.get(serviceId);
  }

  // ── Start ───────────────────────────────────────────────────────────────────

  async function persistPrepared(rt, prep) {
    const { runId } = rt;
    // Replica names/IPs (M4 §S5) are already in the topology: prepareRun passes `replicas` to planTopology.
    const topo = prep.topology;
    rt.topology = topo;
    rt.proxyImageId = prep.proxyImage?.id || null;
    const network = {
      subnet: topo.subnet,
      ctl: topo.networks.find((n) => n.kind === 'ctl')?.subnet,
      sim: topo.networks.find((n) => n.kind === 'sim')?.subnet,
      services: Object.fromEntries(topo.networks.filter((n) => n.kind === 'svc').map((n) => [n.serviceId, n.subnet])),
    };
    await store().runs.update(runId, { protocols: prep.protocols, topology: topo, network, warnings: prep.warnings, proxyImage: prep.proxyImage });
    const prepById = new Map(prep.services.map((s) => [s.serviceId, s]));
    for (const svcCfg of rt.config.services || []) {
      const p = prepById.get(svcCfg.id);
      const t = topo.services.find((x) => x.serviceId === svcCfg.id);
      const s = serviceRuntime(svcCfg, p, t);
      rt.services.set(svcCfg.id, s);
      const multi = s.replicaCount > 1;
      await store().services.upsert(runId, svcCfg.id, {
        virtual: !!svcCfg.virtual,
        role: 'service',
        image: p.image,
        metadata: p.metadata,
        serves: p.serves,
        planRevision: 1,
        restarts: 0,
        docker: {
          simIp: t.networks.sim.ip,
          ctlIp: t.networks.ctl.ip,
          targetIp: t.networks.svc?.targetIp ?? null,
          proxyId: null,
          targetId: null,
          ...(multi ? { targetIds: [] } : {}),
        },
        containers: t.containers,
        ...(multi ? { replicas: replicaDocs(s) } : {}),
      });
      await store().plans.save(p.plan);
      await setServiceStatus(rt, svcCfg.id, 'created');
    }
    if (topo.driver) {
      const peers = {};
      for (const t of topo.services) peers[t.networks.sim.ip] = t.serviceId;
      const capture = { ...BUILTIN_DEFAULTS.capture, ...(rt.config.defaults?.capture || {}) };
      await store().services.upsert(runId, 'driver', {
        virtual: true,
        role: 'driver',
        docker: { simIp: topo.driver.sim.ip, ctlIp: topo.driver.ctl.ip, proxyId: null },
        containers: { proxy: topo.driver.container },
        planRevision: 1,
      });
      await store().plans.save({ mode: 'driver', runId, serviceId: 'driver', revision: 1, ingress: [], egress: [], peers, capture });
      await setServiceStatus(rt, 'driver', 'created');
    }
  }

  async function proxyNotReady(rt, serviceId, containerId, err) {
    let logs = '';
    try {
      logs = await docker().logs(containerId, { tail: 50 });
    } catch (e) {
      logs = `(logs unavailable: ${e.message})`;
    }
    await setServiceStatus(rt, serviceId, 'proxy-failed', err.message);
    return new HttpError(504, 'proxy-not-ready', `air-proxy of ${serviceId} did not become ready: ${err.message}`, { serviceId, logs });
  }

  /**
   * Creates (not starts) the air-proxy container of a service from its current topology entry: AIRSIM_SUBNETS of
   * every attached network (ctl, sim, svc when the service has one), TLS files, sim + svc network connections.
   * Tracks the container and sets `s.proxyId`.
   * @param {object} rt
   * @param {object} s service runtime.
   * @param {{ token: string, publish?: object[] }} o ingest token and host port bindings (expose).
   * @returns {Promise<string>} container id.
   */
  async function createServiceProxy(rt, s, { token, publish: pub }) {
    const t = s.topo;
    // Replicas (M4 §S5, §X5): the proxy balances over every Target IP.
    const targetHosts = s.replicaCount > 1 ? { AIRSIM_TARGET_HOSTS: JSON.stringify(repsOf(s).map((r) => r.ip)) } : {};
    const tlsIds = proxyTlsServiceIds(rt, s);
    const spec = proxyBaseSpec(rt, {
      name: t.containers.proxy,
      serviceId: s.serviceId,
      role: 'proxy',
      token,
      mode: 'proxy',
      subnetsEnv: { ...interfacesEnv(t, rt.topology), ...targetHosts },
      ctl: t.networks.ctl,
      publish: pub,
      tls: tlsIds.length > 0,
    });
    const id = await docker().createContainer(spec);
    track(rt, id, t.containers.proxy, 'proxy', s.serviceId);
    s.proxyId = id;
    // TLS files go into the mounted volume between create and start; the archive path must be the mount point.
    if (tlsIds.length) await docker().putFiles(id, proxyTlsFiles(rt, tlsIds), { path: TLS_DIR });
    await docker().connectNetwork(id, t.networks.sim.name, { ip: t.networks.sim.ip });
    if (t.networks.svc) {
      await docker().connectNetwork(id, t.networks.svc.name, { ip: t.networks.svc.proxyIp, aliases: t.proxyAliasesOnSvc || [] });
    }
    return id;
  }

  async function startInfrastructure(rt) {
    const { runId, topology } = rt;
    for (const n of topology.networks) {
      checkStop(rt);
      await docker().createNetwork({
        name: n.name,
        subnet: n.subnet,
        gateway: n.gateway,
        internal: n.kind !== 'ctl',
        labels: { [RUN_LABEL]: runId, [NETWORK_LABEL]: n.kind, ...(n.serviceId ? { [SERVICE_LABEL]: n.serviceId } : {}) },
      });
      rt.resources.networks.add(n.name);
    }

    const publishBy = await allocateExpose(rt);
    if (rt.expose.length) await store().runs.update(runId, { expose: rt.expose });

    // Run CA (M4 §S6): one per run, in memory only (never stored in Mongo, logs, exports or archives).
    if (tlsEnabled(rt.config) && !rt.tls) rt.tls = (opts.createRunTls || createRunTls)({ runId });

    // Proxies (one per service, virtual included).
    for (const s of rt.services.values()) {
      checkStop(rt);
      const token = await ctx.ingest.issueToken(runId, s.serviceId);
      const id = await createServiceProxy(rt, s, { token, publish: publishBy.get(s.serviceId) });
      await docker().start(id);
      await setServiceStatus(rt, s.serviceId, 'starting', 'proxy-starting', { 'docker.proxyId': id });
    }

    // Driver (proxy image in driver mode, ctl + sim only).
    if (topology.driver) {
      checkStop(rt);
      const d = topology.driver;
      const find = (name) => topology.networks.find((n) => n.name === name)?.subnet;
      const token = await ctx.ingest.issueToken(runId, 'driver');
      const spec = proxyBaseSpec(rt, {
        name: d.container,
        serviceId: 'driver',
        role: 'driver',
        token,
        mode: 'driver',
        subnetsEnv: { AIRSIM_SUBNETS: JSON.stringify({ ctl: find(d.ctl.name), sim: find(d.sim.name) }) },
        ctl: d.ctl,
      });
      const id = await docker().createContainer(spec);
      track(rt, id, d.container, 'driver', 'driver');
      rt.driver = { proxyId: id };
      await docker().connectNetwork(id, d.sim.name, { ip: d.sim.ip });
      await docker().start(id);
      await setServiceStatus(rt, 'driver', 'starting', null, { 'docker.proxyId': id });
    }

    // Readiness: every service proxy must be ready before any Target starts (FR-4.3).
    const waits = [...rt.services.values()].map(async (s) => {
      try {
        await untilStop(rt, ctx.ingest.waitForProxyReady(runId, s.serviceId, opts.proxyReadyTimeoutMs));
      } catch (err) {
        if (err === STOP) throw err;
        throw await proxyNotReady(rt, s.serviceId, s.proxyId, err);
      }
      if (s.virtual) await setServiceStatus(rt, s.serviceId, 'healthy');
    });
    const driverWait = rt.driver
      ? untilStop(rt, ctx.ingest.waitForProxyReady(runId, 'driver', opts.proxyReadyTimeoutMs)).then(
          () => setServiceStatus(rt, 'driver', 'healthy'),
          async (err) => {
            if (err === STOP) throw err;
            // The driver only serves conformance runs: not fatal for the Run.
            await setServiceStatus(rt, 'driver', 'proxy-failed', err.message);
            log.warn?.({ runId, err: err.message }, 'driver not ready');
          },
        )
      : Promise.resolve();
    await Promise.all([...waits, driverWait]);
  }

  /** Waits for a service health outcome; rejects when it fails and the service is failFast. */
  async function expectHealthy(rt, s) {
    const r = await untilStop(rt, healthOf(rt, s.serviceId));
    if (r === 'aborted') throw STOP;
    // A degraded service (some replicas healthy) still serves: it degrades the run but never fails it.
    if (r !== 'healthy' && r !== 'degraded' && s.cfg.failFast !== false) {
      throw new HttpError(504, 'service-unhealthy', `service ${s.serviceId} is ${r} (failFast)`, { serviceId: s.serviceId, outcome: r });
    }
    return r;
  }

  async function startTargets(rt) {
    const targets = startOrder(rt.config.services || []).filter((c) => !c.virtual).map((c) => rt.services.get(c.id));
    const watchers = [];
    let failNow;
    const anyFailure = new Promise((_, reject) => {
      failNow = reject;
    });
    anyFailure.catch(() => {});
    for (const s of targets) {
      checkStop(rt);
      for (const dep of s.cfg.dependsOn || []) {
        if (dep.condition !== 'healthy') continue;
        const d = rt.services.get(dep.service);
        if (!d) continue;
        const r = await Promise.race([expectHealthy(rt, d), anyFailure]);
        if (r !== 'healthy') log.warn?.({ runId: rt.runId, serviceId: s.serviceId, dependency: d.serviceId, outcome: r }, 'dependency not healthy, starting anyway');
      }
      checkStop(rt);
      await createTarget(rt, s);
      const w = expectHealthy(rt, s).then((r) => [s.serviceId, r]);
      w.catch(failNow); // fail as soon as a failFast service fails, even while waiting on dependencies
      watchers.push(w);
    }
    return Promise.all(watchers);
  }

  async function execute(rt) {
    const { runId } = rt;
    try {
      await setRunStatus(runId, 'preparing');
      checkStop(rt);
      // Subnets are chosen from the ones other runs already hold, and a run only becomes visible to
      // usedSubnets() once persisted: serialize prepare+persist so concurrent runs never pick the same pool.
      await withSubnetLock(async () => {
        const prep = await prepareRun(ctx, rt.config, { runId, usedSubnets: await usedSubnets(runId) });
        checkStop(rt);
        await persistPrepared(rt, prep);
      });
      checkStop(rt);
      await setRunStatus(runId, 'starting');
      await startInfrastructure(rt);
      checkStop(rt);
      const results = await startTargets(rt);
      checkStop(rt);
      const bad = results.filter(([, r]) => r !== 'healthy').map(([serviceId, outcome]) => ({ serviceId, outcome }));
      const status = bad.length ? 'degraded' : 'running';
      await setRunStatus(runId, status, bad.length ? `unhealthy: ${bad.map((b) => b.serviceId).join(', ')}` : null, { startedAt: new Date() });
      startAudit(rt);
    } catch (err) {
      if (err === STOP || rt.stopRequested) return;
      log.warn?.({ runId, err: err.message, code: err.code }, 'run failed');
      await failRun(rt, err).catch((e) => log.error?.({ runId, err: e.message }, 'failRun failed'));
    }
  }

  let subnetChain = Promise.resolve();
  /** Runs fn after every earlier holder finished (in-process mutex for subnet allocation). */
  function withSubnetLock(fn) {
    const result = subnetChain.then(fn, fn);
    subnetChain = result.catch(() => {});
    return result;
  }

  async function usedSubnets(selfId) {
    const out = new Set();
    for (const rt of active.values()) if (rt.runId !== selfId && rt.topology?.subnet) out.add(rt.topology.subnet);
    try {
      const { items } = await store().runs.list({ status: ACTIVE_STATUSES, limit: 1000 });
      for (const r of items || []) if (r._id !== selfId && r.network?.subnet) out.add(r.network.subnet);
    } catch (err) {
      log.warn?.({ err: err.message }, 'could not list active runs');
    }
    try {
      const res = await listResources(RUN_LABEL);
      for (const n of res.networks) if (n.runId !== selfId) for (const sn of n.subnets) out.add(sn);
    } catch (err) {
      log.warn?.({ err: err.message }, 'could not list run networks');
    }
    return [...out];
  }

  // ── Teardown ────────────────────────────────────────────────────────────────

  /**
   * Stops targets (reverse dependsOn order), flushes proxies, stops/removes proxies and the driver,
   * removes networks. Returns the leftovers (resources that could not be removed, or all when keep).
   */
  async function teardown(rt, { keep = false } = {}) {
    const { runId } = rt;
    const config = rt.config || {};
    const found = await listResources(`${RUN_LABEL}=${runId}`).catch(() => ({ containers: [], networks: [] }));
    const containers = new Map(rt.resources.containers);
    for (const c of found.containers) if (!containers.has(c.id)) containers.set(c.id, { id: c.id, name: c.name, role: c.role, serviceId: c.serviceId });
    const networks = new Map([...rt.resources.networks].map((n) => [n, { name: n }]));
    for (const n of found.networks) if (!networks.has(n.name)) networks.set(n.name, { id: n.id, name: n.name });

    const all = [...containers.values()];
    const targets = all.filter((c) => c.role === 'target');
    const proxies = all.filter((c) => c.role === 'proxy' || c.role === 'driver');
    const others = all.filter((c) => !targets.includes(c) && !proxies.includes(c));
    // Spool volumes of the proxies this run created (plus any labelled ones docker reports).
    const volumes = mergeVolumes(
      proxies.filter((p) => p.serviceId).map((p) => spoolVolumeName(runId, p.serviceId)),
      tlsVolumesOf(runId, config, rt.topology), // TLS file volumes (M4 §K2)
      found.volumes,
    );
    const cfgById = new Map((config.services || []).map((s) => [s.id, s]));

    // 1. Targets in reverse dependsOn order.
    const order = startOrder(config.services || []).reverse().map((s) => s.id);
    const rank = (sid) => {
      const i = order.indexOf(sid);
      return i < 0 ? -1 : i;
    };
    const sortedTargets = [...targets].sort((a, b) => rank(a.serviceId) - rank(b.serviceId));
    for (const c of sortedTargets) {
      try {
        await docker().stop(c.id, graceSec(cfgById.get(c.serviceId)?.stopGracePeriod));
      } catch (err) {
        log.warn?.({ runId, container: c.name, err: err.message }, 'target stop failed');
      }
      const s = c.serviceId ? rt.services.get(c.serviceId) : null;
      if (s && !BAD_SERVICE.has(s.status)) await setServiceStatus(rt, c.serviceId, 'exited', 'run-stopped').catch(() => {});
    }

    // 2. Flush every proxy (and the driver), 10 s max.
    const flushIds = [...new Set(proxies.map((p) => p.serviceId).filter(Boolean))];
    if (ctx.ingest?.control?.send) {
      await Promise.allSettled(
        flushIds.map((sid) => ctx.ingest.control.send(runId, sid, { type: 'flush' }, { timeoutMs: opts.flushTimeoutMs })),
      );
    }

    // 3. Stop proxies and the driver.
    for (const p of proxies) {
      try {
        await docker().stop(p.id, 5);
      } catch (err) {
        log.warn?.({ runId, container: p.name, err: err.message }, 'proxy stop failed');
      }
    }
    for (const o of others) await docker().stop(o.id, 5).catch(() => {});

    const leftovers = [];
    if (keep) {
      for (const c of all) leftovers.push({ kind: 'container', id: c.id, name: c.name });
      for (const n of networks.values()) leftovers.push({ kind: 'network', id: n.id ?? n.name, name: n.name });
      for (const v of volumes) leftovers.push({ kind: 'volume', id: v.name, name: v.name });
      return { leftovers };
    }

    // 4. Remove containers, then networks, then spool volumes.
    const r = await removeResources({ containers: [...proxies, ...targets, ...others], networks: [...networks.values()], volumes });
    for (const f of r.failed) leftovers.push({ kind: f.kind, id: f.id, name: f.name });
    rt.resources.containers.clear();
    rt.resources.networks.clear();
    return { leftovers };
  }

  async function revoke(runId) {
    try {
      await ctx.ingest?.revokeRun?.(runId);
    } catch (err) {
      log.warn?.({ runId, err: err.message }, 'token revoke failed');
    }
  }

  async function failRun(rt, err) {
    const { runId } = rt;
    rt.closed = true;
    stopAudit(rt);
    const cleanupOnFailure = rt.config?.run?.cleanupOnFailure !== false;
    await setRunStatus(runId, 'failed', errorInfo(err).code, { error: errorInfo(err), cleanup: cleanupOnFailure ? 'pending' : 'skipped', stoppedAt: new Date() });
    if (cleanupOnFailure) {
      await updateRun(runId, { cleanup: 'running' });
      let leftovers = [];
      try {
        ({ leftovers } = await teardown(rt, { keep: false }));
      } catch (e) {
        leftovers = [{ kind: 'unknown', id: null, name: e.message }];
      }
      await updateRun(runId, { cleanup: leftovers.length ? 'partial' : 'done', leftovers });
    } else {
      const found = await listResources(`${RUN_LABEL}=${runId}`).catch(() => ({ containers: [], networks: [] }));
      await updateRun(runId, {
        leftovers: [
          ...found.containers.map((c) => ({ kind: 'container', id: c.id, name: c.name })),
          ...found.networks.map((n) => ({ kind: 'network', id: n.id, name: n.name })),
          ...(found.volumes || []).map((v) => ({ kind: 'volume', id: v.name, name: v.name })),
        ],
      });
    }
    await revoke(runId);
    releasePorts(rt);
    disposeTls(rt);
    active.delete(runId);
  }

  // ── Audit / monitoring ──────────────────────────────────────────────────────

  function startAudit(rt) {
    if (controllerClosed) return;
    if (!rt.audit) rt.audit = startAuditLoop(() => auditTick(rt), opts.auditIntervalMs, log);
    subscribeEvents(rt);
  }

  function stopAudit(rt) {
    rt.audit?.stop();
    rt.audit = null;
    unsubscribeEvents(rt);
  }

  async function recomputeRunStatus(rt) {
    const run = await store().runs.get(rt.runId);
    if (!run || !['running', 'degraded'].includes(run.status)) return run?.status;
    const bad = [...rt.services.values()].filter((s) => BAD_SERVICE.has(s.status));
    const want = bad.length ? 'degraded' : 'running';
    if (want !== run.status) {
      await setRunStatus(rt.runId, want, bad.length ? bad.map((s) => `${s.serviceId}:${s.status}`).join(', ') : 'recovered');
    }
    return want;
  }

  /**
   * Audits and health-checks one Target (the per-service body of auditTick; also run on Docker events).
   * @returns {Promise<object|null>} the health probe ({ state, restarts, exitCode? }) or null when skipped,
   *   the container is missing, a violation was found or the probe failed.
   */
  async function checkService(rt, s) {
    if (s.virtual || !s.targetId || s.busy || s.status === 'violation') return null;
    if (s.replicaCount > 1) return checkReplicas(rt, s);
    const onViolation = rt.config?.run?.audit?.onViolation || 'stop';
    let inspect;
    try {
      inspect = await docker().inspectContainer(s.targetId);
    } catch (err) {
      if (s.status !== 'exited') await setServiceStatus(rt, s.serviceId, 'exited', `container-missing: ${err.message}`);
      return null;
    }
    if (s.busy || s.status === 'violation') return null; // a manual restart began meanwhile
    const violations = auditTarget(inspect, s.topo.networks.svc.name);
    if (violations.length) {
      await setServiceStatus(rt, s.serviceId, 'violation', violations.map((v) => v.code).join(','), { violations });
      publish(rt.runId, 'alert', { kind: 'audit-violation', serviceId: s.serviceId, violations, action: onViolation });
      // Degrade the run now; stopping the target below can take the whole stop grace period.
      await recomputeRunStatus(rt);
      if (onViolation === 'stop') {
        try {
          await docker().stop(s.targetId, graceSec(s.cfg.stopGracePeriod));
        } catch (err) {
          log.warn?.({ runId: rt.runId, serviceId: s.serviceId, err: err.message }, 'violating target stop failed');
        }
      }
      return null;
    }
    let h;
    try {
      h = await probeHealth(rt, s, inspect);
    } catch {
      return null;
    }
    if (typeof h.restarts === 'number') s.restartCount = h.restarts;
    const next = h.state === 'starting' ? null : h.state;
    if (next && next !== s.status && !(s.status === 'starting' && next === 'unhealthy')) {
      await setServiceStatus(rt, s.serviceId, next, null, {
        restartCount: h.restarts ?? 0,
        ...(h.exitCode !== undefined ? { exitCode: h.exitCode } : {}),
      });
    }
    return h;
  }

  /**
   * checkService of a service with replicas > 1 (M4 §S5): audits every replica, aggregates their health
   * (healthy / degraded / unhealthy) and keeps `services.replicas` current.
   * @returns {Promise<object|null>} { state, restarts, replicas } or null (skipped / violation).
   */
  async function checkReplicas(rt, s) {
    const onViolation = rt.config?.run?.audit?.onViolation || 'stop';
    const ids = s.targetIds.slice();
    const inspects = [];
    for (const id of ids) {
      try {
        inspects.push(id ? await docker().inspectContainer(id) : null);
      } catch {
        inspects.push(null); // missing replica: counted as exited below
      }
    }
    if (s.busy || s.status === 'violation') return null; // a manual restart began meanwhile
    const violations = [];
    inspects.forEach((inspect, replica) => {
      if (!inspect) return;
      for (const v of auditTarget(inspect, s.topo.networks.svc.name)) violations.push({ ...v, replica });
    });
    if (violations.length) {
      await setServiceStatus(rt, s.serviceId, 'violation', [...new Set(violations.map((v) => v.code))].join(','), { violations });
      publish(rt.runId, 'alert', { kind: 'audit-violation', serviceId: s.serviceId, violations, action: onViolation });
      await recomputeRunStatus(rt);
      if (onViolation === 'stop') {
        for (const replica of new Set(violations.map((v) => v.replica))) {
          try {
            await docker().stop(ids[replica], graceSec(s.cfg.stopGracePeriod));
          } catch (err) {
            log.warn?.({ runId: rt.runId, serviceId: s.serviceId, replica, err: err.message }, 'violating target stop failed');
          }
        }
      }
      return null;
    }
    const h = await probeReplicas(rt, s, inspects);
    if (s.busy || s.status === 'violation') return null;
    const replicasChanged = noteReplicas(s, h.replicas);
    s.restartCount = h.restarts;
    const next = h.state === 'starting' ? null : h.state;
    if (next && next !== s.status && !(s.status === 'starting' && next === 'unhealthy')) {
      await setServiceStatus(rt, s.serviceId, next, null, { restartCount: h.restarts, replicas: replicaDocs(s) });
    } else if (replicasChanged) {
      await store().services.upsert(rt.runId, s.serviceId, { replicas: replicaDocs(s), restartCount: h.restarts });
    }
    return h;
  }

  async function auditTick(rt) {
    const run = await store().runs.get(rt.runId);
    if (!run || !['running', 'degraded'].includes(run.status) || rt.stopRequested) return;
    for (const s of rt.services.values()) {
      if (rt.stopRequested) return;
      await checkService(rt, s);
    }
    await recomputeRunStatus(rt);
  }

  // ── Docker events (FR-8.17, AC-13) ──────────────────────────────────────────

  /** Subscribes once per run to the container events of its containers (label RUN_LABEL=<runId>). */
  function subscribeEvents(rt) {
    if (rt.events || controllerClosed || rt.stopRequested || rt.closed) return;
    if (typeof docker()?.events !== 'function') return;
    const sub = { stream: null, timer: null, stopped: false, delay: opts.eventsRetryMs, connects: 0 };
    rt.events = sub;
    const filters = { type: ['container'], label: [`${RUN_LABEL}=${rt.runId}`], event: WATCHED_EVENTS };

    const retry = (err) => {
      if (sub.stopped || sub.timer) return;
      const delay = sub.delay;
      sub.delay = Math.min(Math.max(1, delay * 2), opts.eventsRetryMaxMs);
      log.warn?.({ runId: rt.runId, err: err?.message, retryInMs: delay }, 'docker event stream failed, resubscribing');
      sub.timer = setTimeout(() => {
        sub.timer = null;
        connect();
      }, delay);
      sub.timer.unref?.();
    };

    const connect = async () => {
      if (sub.stopped) return;
      let stream;
      try {
        stream = await docker().events({ filters });
      } catch (err) {
        retry(err);
        return;
      }
      if (sub.stopped) {
        stream?.destroy?.();
        return;
      }
      if (!stream || typeof stream.on !== 'function') {
        retry(new Error('docker events returned no stream'));
        return;
      }
      sub.stream = stream;
      let done = false;
      const fail = (err) => {
        if (done) return;
        done = true;
        if (sub.stream === stream) sub.stream = null;
        try {
          stream.destroy?.();
        } catch {
          // ignore
        }
        if (!sub.stopped) retry(err);
      };
      stream.on('data', (ev) => {
        sub.delay = opts.eventsRetryMs; // the stream works again: reset the backoff
        enqueueEvent(rt, ev);
      });
      stream.on('error', (err) => fail(err));
      stream.on('end', () => fail(new Error('docker event stream ended')));
      stream.on('close', () => fail(new Error('docker event stream closed')));
      // After a reconnect, catch up on changes missed while the stream was down.
      if (sub.connects++ > 0) rt.audit?.tick();
    };

    connect();
  }

  function unsubscribeEvents(rt) {
    const sub = rt.events;
    if (!sub) return;
    sub.stopped = true;
    if (sub.timer) clearTimeout(sub.timer);
    sub.timer = null;
    const stream = sub.stream;
    sub.stream = null;
    try {
      stream?.destroy?.();
    } catch {
      // ignore
    }
    rt.events = null;
  }

  function eventsLive(rt, sub) {
    return !!sub && rt.events === sub && !sub.stopped && !rt.stopRequested && !rt.closed && !controllerClosed;
  }

  /** Handles events of one run one after the other (ordering of die -> start matters). */
  function enqueueEvent(rt, ev) {
    const sub = rt.events;
    rt.eventChain = rt.eventChain
      .then(() => (eventsLive(rt, sub) ? handleEvent(rt, ev) : undefined))
      .catch((err) => log.warn?.({ runId: rt.runId, err: err?.message }, 'docker event handling failed'));
    return rt.eventChain;
  }

  /** Resolves the service and the container role an event refers to (null for other runs / unknown ones). */
  function eventTarget(rt, ev) {
    const type = ev?.Type ?? ev?.type;
    if (type && type !== 'container') return null;
    const attrs = ev?.Actor?.Attributes || {};
    const runLabel = attrs[RUN_LABEL];
    if (runLabel && runLabel !== rt.runId) return null;
    const id = ev?.Actor?.ID || ev?.id || null;
    for (const s of rt.services.values()) {
      if (id && (s.targetId === id || (s.replicaCount > 1 && s.targetIds.includes(id)))) return { s, role: 'target', id };
      if (id && s.proxyId === id) return { s, role: 'proxy', id };
    }
    if (runLabel !== rt.runId) return null;
    const s = rt.services.get(attrs[SERVICE_LABEL]);
    const role = attrs[ROLE_LABEL];
    if (!s || (role !== 'target' && role !== 'proxy')) return null;
    // A container of this service that is no longer the current one (e.g. replaced by restartService).
    const current = role === 'target' ? s.targetId : s.proxyId;
    if (role === 'target' && s.replicaCount > 1 && id && !s.targetIds.includes(id)) return null;
    if (current && id && current !== id && !(role === 'target' && s.replicaCount > 1)) return null;
    if (!current) return null;
    return { s, role, id };
  }

  function exitCodeOf(ev) {
    const raw = ev?.Actor?.Attributes?.exitCode;
    if (raw === undefined || raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }

  async function handleEvent(rt, ev) {
    const hit = eventTarget(rt, ev);
    if (!hit) return;
    const { s, role, id } = hit;
    const action = String(ev.Action ?? ev.status ?? '');
    const kind = action.split(':')[0].trim();
    if (s.busy) return; // manual restart in progress (restartService owns the status)
    if (role === 'proxy') {
      await handleProxyEvent(rt, s, kind, ev);
    } else {
      if (s.status === 'violation') return;
      if (kind === 'oom') {
        s.oom = true;
        return;
      }
      if (s.replicaCount > 1) await handleReplicaEvent(rt, s);
      else if (kind === 'die') await handleTargetDie(rt, s, id, ev);
      else if (kind === 'start' || kind === 'restart') await handleTargetStart(rt, s, id);
      else await checkService(rt, s); // health_status and anything else: re-check now
    }
    await recomputeRunStatus(rt);
  }

  async function handleTargetDie(rt, s, id, ev) {
    const exitCode = exitCodeOf(ev);
    const policy = restartPolicy(s.cfg.restart);
    const oom = s.oom;
    s.oom = false;
    s.following = null;
    const prev = s.restartCount ?? 0;
    if (willRestart(policy, exitCode, prev)) {
      // Docker restarts it after a short backoff: announce it now instead of waiting for inspect.
      await setServiceStatus(rt, s.serviceId, 'restarting', 'crashed', {
        exitCode,
        restartCount: prev + 1,
        ...(oom ? { oom: true } : {}),
      });
      // The engine may still decide otherwise (e.g. the container was stopped manually): verify soon.
      const sub = rt.events;
      const t = setTimeout(() => {
        rt.eventChain = rt.eventChain
          .then(async () => {
            if (!eventsLive(rt, sub) || s.targetId !== id || s.busy || s.status !== 'restarting') return;
            await checkService(rt, s);
            await recomputeRunStatus(rt);
          })
          .catch((err) => log.warn?.({ runId: rt.runId, err: err?.message }, 'restart verification failed'));
      }, opts.dieVerifyMs);
      t.unref?.();
      return;
    }
    await setServiceStatus(rt, s.serviceId, 'exited', exitCode === null ? 'exited' : `exited with code ${exitCode}`, {
      exitCode,
      restartCount: prev,
      ...(oom ? { oom: true } : {}),
    });
  }

  async function handleTargetStart(rt, s, id) {
    const h = await checkService(rt, s);
    if (!h) return;
    if (h.state === 'starting') {
      // Running but not healthy yet: keep the card 'restarting' (not 'exited') and follow its health.
      if (s.status === 'exited') {
        await setServiceStatus(rt, s.serviceId, 'restarting', 'started', { restartCount: h.restarts ?? s.restartCount ?? 0 });
      }
      followHealth(rt, s, id);
    }
  }

  /** A probe result that is still settling (a starting Target, or a starting/restarting replica). */
  function pending(h) {
    if (!h) return false;
    if (h.state === 'starting') return true;
    return Array.isArray(h.replicas) && h.replicas.some((r) => r.state === 'starting' || r.state === 'restarting');
  }

  /**
   * Any container event of a replica (die, start, restart, health_status): re-derive the aggregated state from
   * Docker and follow the health of replicas that are coming back (M4 §S5).
   */
  async function handleReplicaEvent(rt, s) {
    s.oom = false;
    const h = await checkService(rt, s);
    if (pending(h) && s.targetId) followHealth(rt, s, s.targetId);
  }

  /** Polls a freshly (re)started Target until its health is known (proxy-side healthchecks emit no Docker event). */
  function followHealth(rt, s, id) {
    if (s.following === id) return;
    s.following = id;
    const sub = rt.events;
    const deadline = Date.now() + (Number(s.cfg.startupTimeout) || 120000);
    (async () => {
      for (;;) {
        await sleep(opts.healthPollMs);
        if (s.following !== id || !eventsLive(rt, sub) || s.targetId !== id) return;
        let done = false;
        const step = async () => {
          if (s.following !== id || !eventsLive(rt, sub) || s.targetId !== id || s.busy) {
            done = true;
            return;
          }
          const h = await checkService(rt, s);
          if (!pending(h)) done = true;
          else if (Date.now() >= deadline) {
            // Replicas: the aggregated status (degraded/unhealthy) is already set; stop following.
            if (h.state === 'starting') await setServiceStatus(rt, s.serviceId, 'unhealthy', 'startup-timeout');
            done = true;
          }
          await recomputeRunStatus(rt);
        };
        const p = rt.eventChain.then(step);
        rt.eventChain = p.catch(() => {});
        await p;
        if (done) break;
      }
    })()
      .catch((err) => log.warn?.({ runId: rt.runId, serviceId: s.serviceId, err: err?.message }, 'health follow-up failed'))
      .finally(() => {
        if (s.following === id) s.following = null;
      });
  }

  async function handleProxyEvent(rt, s, kind, ev) {
    if (kind === 'die') {
      const exitCode = exitCodeOf(ev);
      s.proxyDown = true;
      if (willRestart(PROXY_RESTART, exitCode, s.proxyRestartCount)) {
        s.proxyRestartCount += 1;
        await setServiceStatus(rt, s.serviceId, 'restarting', 'proxy-crashed', { exitCode, proxyRestartCount: s.proxyRestartCount });
      } else {
        await setServiceStatus(rt, s.serviceId, 'proxy-failed', exitCode === null ? 'proxy exited' : `proxy exited with code ${exitCode}`, { exitCode });
      }
      return;
    }
    if ((kind === 'start' || kind === 'restart') && s.proxyDown) {
      s.proxyDown = false;
      if (s.virtual) {
        await setServiceStatus(rt, s.serviceId, 'healthy', 'proxy-restarted');
        return;
      }
      const h = await checkService(rt, s);
      if (pending(h) && s.targetId) followHealth(rt, s, s.targetId);
    }
  }

  // ── Swap (§S5, §S6) ─────────────────────────────────────────────────────────
  // Primitives used by runSwap() (swap.js), which owns the FR-1.12b order, the run.swaps history and SSE 'swap'.

  async function swapAcquire(runId, serviceId) {
    const run = await getRunDoc(runId);
    if (run.archived) throw new HttpError(409, 'run-archived', `Run ${runId} is an imported archive (read-only)`);
    if (!['running', 'degraded'].includes(run.status)) {
      throw new HttpError(409, 'run-not-running', `Run ${runId} is ${run.status}`);
    }
    const rt = await runtimeFor(run);
    if (rt.stopRequested || rt.closed) throw new HttpError(409, 'run-not-running', `Run ${runId} is stopping`);
    const s = rt.services.get(serviceId);
    if (!s) throw new HttpError(404, 'service-not-found', `Service ${serviceId} not found in run ${runId}`);
    if (s.swapLock) throw new HttpError(409, 'service-busy', `Service ${serviceId} is already being swapped`);
    if (s.busy) throw new HttpError(409, 'service-busy', `Service ${serviceId} is restarting`);
    s.swapLock = true; // excludes restartService and other swaps from validation on
    return { runId, serviceId, rt, s, prev: null };
  }

  function swapRelease(h) {
    h.s.swapLock = false;
    h.s.busy = false;
  }

  async function serverPlatform() {
    if (ctx.config?.serverPlatform) return ctx.config.serverPlatform;
    if (typeof ctx.images?.platform !== 'function') return null;
    try {
      return (await ctx.images.platform()) || null;
    } catch {
      return null;
    }
  }

  /** os/arch of a platform string ('linux/arm64/v8' -> 'linux/arm64', arch aliases normalized). */
  function osArch(platform) {
    const [os, arch] = String(platform ?? '').split('/');
    return imagePlatform({ Os: os, Architecture: arch });
  }

  /** Validation of a swap (FR-1.12b ①): image, platform, metadata, plan compile. Changes nothing. */
  async function swapValidate(h, to) {
    const { rt, s, runId, serviceId } = h;
    const { catalog } = ctx;
    if (to.virtual && s.virtual) throw new HttpError(409, 'service-already-virtual', `Service ${serviceId} is already virtual`);
    // A new Target of a TLS run needs the in-memory Run CA (lost after a server restart, M4 §S6).
    if (!to.virtual) requireRunCa(rt, serviceId);
    const record = await store().services.get(runId, serviceId);
    const prevPlan = await store().plans.latest(runId, serviceId);
    if (!prevPlan) throw new HttpError(409, 'plan-not-found', `Service ${serviceId} has no plan yet`);
    const oldCfg = s.cfg || {};
    let cfg;
    if (to.virtual) {
      const { image: _i, pullPolicy: _p, ...rest } = oldCfg;
      cfg = { ...rest, virtual: true };
    } else {
      const { virtual: _v, ...rest } = oldCfg;
      cfg = { ...rest, image: to.image };
    }
    const warnings = [];
    const sWarn = (w) => warnings.push({ serviceId, ...w });

    // Image (pulled like prepareRun when pullPolicy ifNotPresent allows it) and platform.
    let inspect = null;
    let pulled = false;
    if (!to.virtual) {
      inspect = await docker().imageInspect(to.image);
      let pullError = null;
      if (!inspect) {
        const decision = pullDecision(to.image, cfg.pullPolicy, ctx.config);
        if (decision.pull && typeof docker().pull === 'function') {
          try {
            await docker().pull(to.image, decision.auth ? { auth: decision.auth } : {});
            inspect = await docker().imageInspect(to.image);
            pulled = !!inspect;
          } catch (err) {
            pullError = err?.message || String(err);
          }
        }
      }
      if (!inspect) {
        throw new HttpError(404, 'image-not-found', `Image ${to.image} not found on the server docker. Push it with \`airsim image push ${to.image}\`.`, {
          image: to.image,
          serviceId,
          hint: [`airsim image push ${to.image}`],
          ...(pullError ? { pullError } : {}),
        });
      }
      const server = await serverPlatform();
      const platform = imagePlatform(inspect);
      if (server && osArch(server) !== osArch(platform)) {
        throw new HttpError(422, 'platform-mismatch', `image platform ${platform} does not match the server platform ${server}`, {
          image: to.image,
          serviceId,
          platform,
          serverPlatform: server,
        });
      }
    }

    // Metadata (passthrough-only services do not need AIR metadata).
    const designerServes = (cfg.serves || []).filter((sv) => !isPassthrough(sv));
    let metadata = null;
    if (!to.virtual) {
      try {
        metadata = readImageMetadata(inspect, {
          metadataOverride: cfg.metadataOverride,
          override: cfg.metadata ? { ...cfg.metadata, metaEndpoint: cfg.metadata.endpoint } : undefined,
        });
      } catch (err) {
        if (designerServes.length) throw withServiceError(err, serviceId);
        sWarn({ code: err.code || 'metadata-missing', message: err.message });
      }
    }

    // S re-resolved for the new image; T stays the run's pinned target version.
    const compat = await resolveCompatRules(ctx, rt.config, (w) => warnings.push(w));
    const records = Array.isArray(record?.serves) ? record.serves : [];
    const compilerServes = [];
    const serveRecords = [];
    for (const serve of cfg.serves || []) {
      if (isPassthrough(serve)) {
        serveRecords.push({ protocol: serve.protocol, type: String(serve.protocol).toLowerCase(), port: serve.port });
        continue;
      }
      const pWarn = (w) => sWarn({ protocol: serve.protocol, ...w });
      try {
        const rec = records.find((r) => r.protocol === serve.protocol && r.port === serve.port) || records.find((r) => r.protocol === serve.protocol);
        let ident;
        if (rec?.protocolId) ident = { protocolId: rec.protocolId, name: rec.name, type: rec.type };
        else if (typeof catalog.resolveProtocol === 'function') {
          const p = await catalog.resolveProtocol(serve.protocol);
          ident = { protocolId: p._id ?? p.protocolId, name: p.name, type: p.type };
        } else {
          const latest = await catalog.getVersion(serve.protocol, 'latest');
          ident = { protocolId: latest.protocolId, name: latest.name, type: latest.type };
        }
        let resolved = null;
        let S = null;
        if (!to.virtual) {
          const released = typeof catalog.releasedVersionStrings === 'function' ? await catalog.releasedVersionStrings(ident.protocolId) : [];
          resolved = resolveSupportedVersion({ serve, metadata, compat, released });
          for (const code of resolved.warnings || []) {
            pWarn({
              code,
              message: code === 'floor-version' ? `${ident.name} ${resolved.floorOf} is not released; using floor version ${resolved.version}` : code,
            });
          }
          if (resolved.version !== 'none') S = await catalog.getVersion(ident.protocolId, resolved.version);
        }
        let T;
        let targetSpecified = rec ? rec.targetSpecified !== false : true;
        if (rec?.targetVersion && targetSpecified) T = await catalog.getVersion(ident.protocolId, rec.targetVersion);
        else if (S) {
          T = S; // the run did not specify a target: T follows the new S (compiler warns target-not-specified)
          targetSpecified = false;
        } else if (rec?.targetVersion) {
          T = await catalog.getVersion(ident.protocolId, rec.targetVersion);
          targetSpecified = true;
        } else {
          T = await catalog.getVersion(ident.protocolId, 'latest');
          targetSpecified = true;
          pWarn({ code: 'target-latest', message: `"${ident.name}" has no pinned target; using the latest release ${T.version} as target` });
        }
        const declared = resolved ? await buildDeclaration(catalog, ident.protocolId, resolved.declared, pWarn) : undefined;
        compilerServes.push({
          protocolId: ident.protocolId,
          name: ident.name,
          type: ident.type,
          port: serve.port,
          supported: S,
          target: T,
          ...(serve.basePath !== undefined && { basePath: serve.basePath }),
          ...(serve.targetBasePath !== undefined && { targetBasePath: serve.targetBasePath }),
          targetSpecified,
          ...(serve.scope !== undefined && { scope: serve.scope }),
          ...(declared && { declared }),
        });
        serveRecords.push({
          protocol: serve.protocol,
          protocolId: ident.protocolId,
          name: ident.name,
          type: ident.type,
          port: serve.port,
          supportedVersion: to.virtual ? 'none' : resolved.version,
          supportedResolvedBy: to.virtual ? 'none' : resolved.version === 'none' ? 'none' : resolvedByLabel(resolved, compat),
          ...(resolved?.floorOf && { floorOf: resolved.floorOf }),
          supportedVersionDocId: S?.versionDocId ?? null,
          targetVersion: T.version,
          targetVersionDocId: T.versionDocId ?? null,
          targetSpecified,
          ...(serve.basePath !== undefined && { basePath: serve.basePath }),
          ...(serve.targetBasePath !== undefined && { targetBasePath: serve.targetBasePath }),
          ...(declared && { declared: { kind: declared.kind, selectors: declared.selectors, featuresVersion: declared.featuresVersion, source: declared.source } }),
        });
      } catch (err) {
        throw withServiceError(err, serviceId, { protocol: serve.protocol });
      }
    }

    // Plan revision +1 on the run topology (the svc network of virtual -> real does not change the plan).
    const topo = s.topo || {};
    const services = rt.config?.services || [];
    const revision = Math.max(prevPlan.revision ?? 1, record?.planRevision ?? 1) + 1;
    let plan;
    try {
      plan = await compilePlan({
        runId,
        serviceId,
        serviceIndex: Math.max(0, services.findIndex((c) => c.id === serviceId)),
        revision,
        ...(prevPlan.designerVersion ? { designerVersion: prevPlan.designerVersion } : {}),
        simulation: cfg.simulation || {},
        capture: cfg.capture || {},
        proxy: cfg.proxy || {},
        healthcheck: cfg.healthcheck,
        ...(metadata?.metaEndpoint ? { metaEndpoint: metadata.metaEndpoint } : {}),
        systemPaths: [...new Set((cfg.serves || []).flatMap((sv) => sv.systemPaths || []))],
        topology: {
          ingress: topo.ingress ?? prevPlan.ingress,
          egress: topo.egress ?? prevPlan.egress,
          peers: topo.peers ?? prevPlan.peers,
          ctlGateway: topo.ctlGateway ?? prevPlan.ctlGateway,
        },
        serves: compilerServes,
        tcpServes: cfg.serves || [],
      });
    } catch (err) {
      throw withServiceError(err, serviceId);
    }
    // DNS stub names (§P5) and the external egress plan (M4 §P) depend on the run topology / start config: keep them.
    if (prevPlan.system?.dnsStub || prevPlan.system?.externalEgress) {
      plan.system = {
        ...(plan.system || {}),
        ...(prevPlan.system.dnsStub ? { dnsStub: prevPlan.system.dnsStub } : {}),
        ...(prevPlan.system.externalEgress ? { externalEgress: prevPlan.system.externalEgress } : {}),
      };
    } else if (rt.topology) {
      applySystemFields(plan, rt.topology, { ...cfg, id: serviceId }, ctx.config);
    }
    for (const w of plan.warnings || []) warnings.push({ serviceId, ...w });

    const image = to.virtual
      ? null
      : {
          ref: to.image,
          id: inspect?.Id ?? null,
          platform: inspect ? `${inspect.Os}/${inspect.Architecture}` : null,
          labels: inspect?.Config?.Labels || {},
          healthcheck: imageHasHealthcheck(inspect),
          ...(pulled && { pulled: true }),
        };

    const { _id: _pid, savedAt: _sa, ...prevPlanDoc } = prevPlan;
    h.prev = {
      cfg: oldCfg,
      virtual: !!s.virtual,
      image: s.virtual ? null : record?.image ?? { ref: s.imageRef, id: s.imageId, healthcheck: s.imageHealthcheck },
      metadata: record?.metadata ?? null,
      serves: Array.isArray(record?.serves) ? record.serves : [],
      planRevision: prevPlan.revision ?? record?.planRevision ?? 1,
      plan: prevPlanDoc,
    };
    return { cfg, virtual: !!to.virtual, image, metadata, serves: serveRecords, plan, warnings };
  }

  function withServiceError(err, serviceId, extra = {}) {
    if (err instanceof HttpError) {
      return new HttpError(err.status, err.code, `service ${serviceId}: ${err.message}`, { ...(err.details || {}), serviceId, ...extra });
    }
    return new HttpError(422, 'plan-compile-failed', `service ${serviceId}: ${err?.message || err}`, { serviceId, ...extra });
  }

  async function swapSetStatus(h, status, reason, extra) {
    if (status === 'swapping') h.s.busy = true; // Docker events / audit of this service pause until the swap ends
    await setServiceStatus(h.rt, h.serviceId, status, reason ?? null, extra || {});
  }

  /** Control command to the service's proxy; best effort (the proxy also polls its plan). */
  async function swapControl(h, command) {
    if (typeof ctx.ingest?.control?.send !== 'function') return null;
    try {
      return await ctx.ingest.control.send(h.runId, h.serviceId, command);
    } catch (err) {
      log.warn?.({ runId: h.runId, serviceId: h.serviceId, command: command.type, err: err?.message }, 'swap control command failed');
      return null;
    }
  }

  /** Stops and removes the current Target of the service (its name is reused by the next one). */
  async function swapRemoveTarget(h) {
    const { rt, s } = h;
    if (!s.targetId) return;
    const id = s.targetId;
    s.following = null;
    await docker().stop(id, graceSec(s.cfg?.stopGracePeriod)).catch((err) => {
      log.warn?.({ runId: rt.runId, serviceId: s.serviceId, err: err?.message }, 'target stop failed');
    });
    await docker().remove(id, { force: true });
    rt.resources.containers.delete(id);
    s.targetId = null;
    await store().services.upsert(rt.runId, s.serviceId, { 'docker.targetId': null });
  }

  /** virtual -> real: creates the service network in the run subnet and connects the proxy to it (FR-1.12b). */
  async function swapEnsureServiceNetwork(h) {
    const { rt, s, runId, serviceId } = h;
    if (s.topo?.networks?.svc) return;
    const topology = rt.topology;
    if (!topology?.subnet) throw new HttpError(409, 'topology-missing', `Run ${runId} has no topology`);
    const base = ipToInt(topology.subnet.split('/')[0]);
    const used = new Set((topology.networks || []).map((n) => Math.floor((ipToInt(String(n.subnet).split('/')[0]) - base) / 64)));
    let index = -1;
    for (let i = 2; i < 64; i += 1) {
      if (!used.has(i)) {
        index = i;
        break;
      }
    }
    if (index < 0) throw new HttpError(422, 'topology-invalid', `no free service subnet left in ${topology.subnet}`);
    const start = base + index * 64;
    const net = {
      kind: 'svc',
      serviceId,
      name: `airsim_${runId}_svc_${serviceId}`,
      subnet: `${intToIp(start)}/26`,
      gateway: intToIp(start + 1),
      proxyIp: intToIp(start + 2),
      targetIp: intToIp(start + 3),
    };
    await docker().createNetwork({
      name: net.name,
      subnet: net.subnet,
      gateway: net.gateway,
      internal: true,
      labels: { [RUN_LABEL]: runId, [NETWORK_LABEL]: 'svc', [SERVICE_LABEL]: serviceId },
    });
    rt.resources.networks.add(net.name);
    const aliases = (topology.services || []).filter((t) => t.serviceId !== serviceId).map((t) => t.serviceId);
    if (s.proxyId) await docker().connectNetwork(s.proxyId, net.name, { ip: net.proxyIp, aliases });
    rt.topology = {
      ...topology,
      networks: [...(topology.networks || []), net],
      services: (topology.services || []).map((t) => (t.serviceId === serviceId
        ? { ...t, networks: { ...t.networks, svc: { name: net.name, proxyIp: net.proxyIp, targetIp: net.targetIp } }, proxyAliasesOnSvc: aliases }
        : t)),
    };
    s.topo = rt.topology.services.find((t) => t.serviceId === serviceId);
    h.networkCreated = true;
    await store().runs.update(runId, { topology: rt.topology, [`network.services.${serviceId}`]: net.subnet });
    await store().services.upsert(runId, serviceId, { 'docker.targetIp': net.targetIp });
  }

  /** `NAME=value` env list of a container inspect -> object ({} when unknown). */
  function containerEnv(info) {
    const out = {};
    for (const e of Array.isArray(info?.Config?.Env) ? info.Config.Env : []) {
      const i = String(e).indexOf('=');
      if (i > 0) out[e.slice(0, i)] = e.slice(i + 1);
    }
    return out;
  }

  /** svc subnet of an AIRSIM_SUBNETS env value (undefined when absent or unreadable). */
  function svcSubnetOf(value) {
    try {
      return JSON.parse(value)?.svc ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Waits until the proxy's control channel is connected (best effort, bounded). */
  async function waitControlConnected(rt, serviceId) {
    const connected = ctx.ingest?.control?.connected;
    if (typeof connected !== 'function') return false;
    const deadline = Date.now() + (opts.controlConnectTimeoutMs ?? 5000);
    while (!connected(rt.runId, serviceId)) {
      if (Date.now() >= deadline || rt.stopRequested || rt.closed) return false;
      await sleep(50);
    }
    return true;
  }

  /**
   * virtual -> real (FR-1.12b): the proxy discovers its interfaces (AIRSIM_SUBNETS) only at start, so a proxy
   * created without the service network never binds its egress listeners / DNS stub / Target forwarding there.
   * Recreates it (same name, ingest token, spool + TLS volumes, labels, expose ports) with the svc subnet, connects
   * it to every run network and waits for its ready report. A proxy whose env already has the svc subnet (a
   * service that started real) is left alone.
   * @returns {Promise<boolean>} true when the proxy was recreated.
   * @throws {HttpError} 504 proxy-not-ready, 409 run-stopping.
   */
  async function swapRefreshProxy(h) {
    const { rt, s, runId, serviceId } = h;
    const t = s.topo;
    if (!t?.networks?.svc || !s.proxyId) return false;
    const want = svcSubnetOf(interfacesEnv(t, rt.topology).AIRSIM_SUBNETS);
    let info = null;
    try {
      info = await docker().inspectContainer(s.proxyId);
    } catch (err) {
      log.warn?.({ runId, serviceId, err: err?.message }, 'proxy inspect failed');
    }
    const env = containerEnv(info);
    const known = env.AIRSIM_SUBNETS !== undefined;
    if (known ? svcSubnetOf(env.AIRSIM_SUBNETS) === want : !h.networkCreated) return false;

    // Same ingest token (only its hash is stored); a new one when the old env is unreadable.
    const token = env.AIRSIM_TOKEN || (await ctx.ingest.issueToken(runId, serviceId));
    const oldId = s.proxyId;
    // Graceful stop: the proxy flushes its ingest queue; unsent batches stay in the spool volume for the new one.
    await docker().stop(oldId, 10).catch((err) => {
      log.warn?.({ runId, serviceId, err: err?.message }, 'proxy stop failed');
    });
    await docker().remove(oldId, { force: true });
    rt.resources.containers.delete(oldId);
    s.proxyId = null;
    await store().services.upsert(runId, serviceId, { 'docker.proxyId': null, 'proxy.ready': false, 'proxy.status': 'starting' });

    const host = ctx.config?.exposeHost || '127.0.0.1';
    const pub = (rt.expose || [])
      .filter((e) => e.serviceId === serviceId)
      .map((e) => ({ containerPort: e.port, hostPort: e.hostPort, hostIp: host }));
    const id = await createServiceProxy(rt, s, { token, publish: pub });
    s.proxyDown = false;
    s.proxyRestartCount = 0;
    await docker().start(id);
    await store().services.upsert(runId, serviceId, { 'docker.proxyId': id });
    try {
      await untilStop(rt, ctx.ingest.waitForProxyReady(runId, serviceId, opts.proxyReadyTimeoutMs));
    } catch (err) {
      if (err === STOP) throw new HttpError(409, 'run-stopping', 'the run is stopping');
      let logs = '';
      try {
        logs = await docker().logs(id, { tail: 50 });
      } catch (e) {
        logs = `(logs unavailable: ${e.message})`;
      }
      throw new HttpError(504, 'proxy-not-ready', `air-proxy of ${serviceId} did not become ready: ${err.message}`, { serviceId, logs });
    }
    // Control commands (swap.begin, plan.updated) need the new proxy's control channel.
    await waitControlConnected(rt, serviceId);
    return true;
  }

  /** Saves `plan` as the next revision, pushes plan.updated to the proxy and publishes it. */
  async function swapApplyPlan(h, plan) {
    const { runId, serviceId } = h;
    const latest = await store().plans.latest(runId, serviceId);
    const revision = Math.max(plan.revision ?? 0, (latest?.revision ?? 0) + 1);
    const { _id, savedAt, ...rest } = plan;
    await store().plans.save({ ...rest, runId, serviceId, revision, compiledAt: new Date().toISOString() });
    await store().services.upsert(runId, serviceId, { planRevision: revision });
    await swapControl(h, { type: 'plan.updated', revision });
    publish(runId, 'plan.updated', { serviceId, revision });
    return revision;
  }

  /** Switches the runtime, topology entry, run config and service record to `state` (new or previous). */
  async function swapApplyService(h, state) {
    const { rt, s, runId, serviceId } = h;
    const virtual = !!state.virtual;
    s.cfg = state.cfg;
    s.virtual = virtual;
    s.imageId = virtual ? null : state.image?.id ?? null;
    s.imageRef = virtual ? null : state.image?.ref ?? state.cfg?.image ?? null;
    s.imageHealthcheck = !virtual && !!state.image?.healthcheck;
    s.restartCount = 0;
    s.oom = false;
    const containers = {
      ...(s.topo?.containers || {}),
      target: virtual ? null : s.topo?.containers?.target || `airsim_${runId}_${serviceId}`,
    };
    if (rt.topology?.services) {
      rt.topology = {
        ...rt.topology,
        services: rt.topology.services.map((t) => (t.serviceId === serviceId ? { ...t, virtual, containers } : t)),
      };
      s.topo = rt.topology.services.find((t) => t.serviceId === serviceId);
    } else if (s.topo) {
      s.topo = { ...s.topo, virtual, containers };
    }
    rt.config = { ...rt.config, services: (rt.config?.services || []).map((c) => (c.id === serviceId ? state.cfg : c)) };
    await store().runs.update(runId, { config: rt.config, ...(rt.topology ? { topology: rt.topology } : {}) });
    await store().services.upsert(runId, serviceId, {
      virtual,
      image: virtual ? null : state.image ?? null,
      metadata: virtual ? null : state.metadata ?? null,
      serves: state.serves ?? [],
      containers,
      restartCount: 0,
      metadataMismatch: null,
      'proxy.health': null, // health of the previous Target
    });
  }

  async function swapStartTarget(h) {
    const { rt, s } = h;
    if (s.virtual) return null;
    rt.healthWaits.delete(s.serviceId);
    return createTarget(rt, s, { status: null });
  }

  async function swapFinished(h) {
    h.rt.healthWaits.delete(h.serviceId);
    await recomputeRunStatus(h.rt);
  }

  const swapOps = {
    get store() {
      return store();
    },
    publish,
    log,
    acquire: swapAcquire,
    release: swapRelease,
    validate: swapValidate,
    snapshot: (h) => h.prev,
    setStatus: swapSetStatus,
    control: swapControl,
    removeTarget: swapRemoveTarget,
    ensureServiceNetwork: swapEnsureServiceNetwork,
    refreshProxy: swapRefreshProxy,
    applyPlan: swapApplyPlan,
    applyService: swapApplyService,
    startTarget: swapStartTarget,
    targetHealth: (h) => targetHealth(h.rt, h.s),
    aborted: (h) => !!(h.rt.stopRequested || h.rt.closed),
    finished: swapFinished,
    replicas: (h) => h.s.replicaCount, // > 1 -> 422 swap-replicas-unsupported (M4 §S5)
  };

  /**
   * Swaps the Target of one service at run time (§S6, FR-1.12b): `{ image }` (another image) or `{ virtual: true }`.
   * Resolves once validation passed and the swap started; `done` resolves with the final run.swaps record.
   * @param {string} runId
   * @param {string} serviceId
   * @param {{ image: string } | { virtual: true }} to
   * @param {{ actor?: object, swapId?: string }} [o]
   * @returns {Promise<{ swapId: string, done: Promise<object> }>}
   * @throws {HttpError} 400 bad-request, 404 run/service/image-not-found, 409 run-not-running / service-busy /
   *   run-archived, 422 platform-mismatch / metadata-* / plan compile errors (nothing changed).
   */
  async function swapService(runId, serviceId, to, { actor, swapId } = {}) {
    const res = await runSwap(swapOps, { runId, serviceId, to, actor, swapId });
    const rt = active.get(runId);
    if (rt) {
      if (!rt.swapWork) rt.swapWork = new Set();
      rt.swapWork.add(res.done);
      res.done.finally(() => rt.swapWork.delete(res.done));
    }
    return res;
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  async function prepare(config, { dryRun = false, runId } = {}) {
    const id = dryRun ? undefined : runId || newRunId();
    const prep = await prepareRun(ctx, config, { runId: id, dryRun, usedSubnets: dryRun ? [] : await usedSubnets(id) });
    return {
      ...(dryRun ? {} : { runId: prep.runId }),
      services: prep.services.map((s) => ({ serviceId: s.serviceId, virtual: s.virtual, image: s.image, metadata: s.metadata, serves: s.serves, plan: s.plan })),
      protocols: prep.protocols,
      topology: prep.topology,
      warnings: prep.warnings,
    };
  }

  /**
   * Audit `run.external-egress` (M4 §S7) when a run with `egress.allow` starts: actor = the run owner (system
   * without one), detail { services: [{ serviceId, hosts }], allowPrivate }. Never fails the run.
   */
  async function auditExternalEgress(runId, services, owner) {
    const record = ctx.team?.audit?.record;
    if (typeof record !== 'function') return;
    const actor = owner?.id
      ? { userId: owner.id, email: owner.email ?? null, ...(owner.kind === 'service' ? { kind: 'service', name: owner.name ?? null } : {}) }
      : { userId: 'system', email: null };
    try {
      await record.call(ctx.team.audit, {
        actor,
        action: 'run.external-egress',
        target: { kind: 'run', id: runId },
        detail: { services, allowPrivate: egressAllowPrivate() },
        ip: null,
      });
    } catch (err) {
      log.warn?.({ runId, err: err?.message }, 'audit run.external-egress failed');
    }
  }

  async function createRun(config, { name, owner, description, baseline } = {}) {
    if (!config || typeof config !== 'object') throw new HttpError(400, 'config-invalid', 'config is required');
    // External egress (M4 §S7): private names need SIM_EGRESS_ALLOW_PRIVATE=true (400 before anything is stored).
    validateExternalEgress(config, { allowPrivate: egressAllowPrivate() });
    const externalEgress = externalEgressSummary(config);
    const maxRuns = ctx.config?.maxRuns;
    if (maxRuns) {
      const { items } = await store().runs.list({ status: ACTIVE_STATUSES, limit: 1000 });
      if ((items || []).length >= maxRuns) {
        throw new HttpError(429, 'run-limit', `the server already runs ${items.length} runs (SIM_MAX_RUNS=${maxRuns})`, { limit: maxRuns });
      }
    }
    let runId = newRunId();
    for (let i = 0; i < 5 && (await store().runs.get(runId)); i += 1) runId = newRunId();
    const now = new Date();
    await store().runs.create({
      _id: runId,
      name: name || config.name,
      description: description ?? config.description ?? '',
      config,
      configHash: sha256(JSON.stringify(config)),
      status: 'pending',
      cleanup: null,
      protocols: [],
      eventCount: 0,
      swaps: [],
      expose: [],
      owner: owner ?? null,
      // Stored before execute() starts so a fast failure still knows its baseline (notifications, §S4).
      ...(baseline ? { baseline } : {}),
      // Services allowed to reach external hosts (M4 §S7); absent for runs without egress.allow.
      ...(externalEgress.length ? { externalEgress } : {}),
      lastActivityAt: now,
    });
    publish(runId, 'run.status', { runId, status: 'pending', reason: null });
    if (externalEgress.length) await auditExternalEgress(runId, externalEgress, owner);
    const rt = newRuntime(runId, config);
    active.set(runId, rt);
    rt.work = execute(rt);
    return { runId };
  }

  async function getRun(runId) {
    const run = await getRunDoc(runId);
    const services = (await store().services.listByRun(runId)).map(({ tokenHash, ...rest }) => rest);
    return { ...run, runId: run._id, services };
  }

  function listRuns(q = {}) {
    return store().runs.list(q);
  }

  /**
   * Stops a run. `reason` (e.g. 'ttl-expired', 'idle') is recorded in the 'stopping' and 'stopped'
   * statusHistory entries; without it the defaults 'stop requested' / 'stopped' are used.
   */
  async function stopRun(runId, { wait = true, reason } = {}) {
    const run = await getRunDoc(runId);
    if (TERMINAL.has(run.status)) return { runId, status: run.status, cleanup: run.cleanup ?? null };
    const rt = await runtimeFor(run);
    if (!rt.stopPromise) {
      rt.stopRequested = true;
      rt.onAbort();
      rt.stopPromise = (async () => {
        await setRunStatus(runId, 'stopping', reason ?? 'stop requested');
        stopAudit(rt);
        if (rt.work) await rt.work.catch(() => {});
        // Swaps in progress notice stopRequested and end without a rollback (§S6).
        if (rt.swapWork?.size) await Promise.allSettled([...rt.swapWork]);
        const cur = await store().runs.get(runId);
        if (!cur || cur.status !== 'stopping') return { runId, status: cur?.status, cleanup: cur?.cleanup ?? null };
        const keep = rt.config?.run?.keepContainers === true;
        let leftovers = [];
        try {
          ({ leftovers } = await teardown(rt, { keep }));
        } catch (err) {
          leftovers = [{ kind: 'unknown', id: null, name: err.message }];
        }
        await revoke(runId);
        releasePorts(rt);
        disposeTls(rt); // the Run CA ends with the run (M4 §S6)
        const cleanup = keep ? 'skipped' : leftovers.length ? 'partial' : 'done';
        await setRunStatus(runId, 'stopped', reason ?? 'stopped', { cleanup, leftovers, stoppedAt: new Date() });
        active.delete(runId);
        return { runId, status: 'stopped', cleanup, leftovers };
      })();
      rt.stopPromise.catch((err) => log.error?.({ runId, err: err.message }, 'stop failed'));
    }
    if (!wait) return { runId, status: 'stopping' };
    return rt.stopPromise;
  }

  async function restartService(runId, serviceId) {
    const run = await getRunDoc(runId);
    if (!['running', 'degraded'].includes(run.status)) {
      throw new HttpError(409, 'run-not-running', `Run ${runId} is ${run.status}`);
    }
    const rt = await runtimeFor(run);
    const s = rt.services.get(serviceId);
    if (!s) throw new HttpError(404, 'service-not-found', `Service ${serviceId} not found in run ${runId}`);
    if (s.virtual) throw new HttpError(409, 'service-virtual', `Service ${serviceId} is virtual (no target to restart)`);
    if (s.swapLock) throw new HttpError(409, 'service-busy', `Service ${serviceId} is being swapped`);
    if (s.busy) throw new HttpError(409, 'service-busy', `Service ${serviceId} is already restarting`);
    requireRunCa(rt, serviceId); // recreated Targets need the Run CA before start (M4 §K2)
    s.busy = true;
    try {
      // Every replica is removed and recreated (M4 §S5); replicas 1 = the single Target.
      await removeTargets(rt, s);
      const rec = await store().services.get(runId, serviceId);
      await setServiceStatus(rt, serviceId, 'restarting', 'restart requested');
      await createTarget(rt, s); // pinned image ID, files re-injected
      await store().services.upsert(runId, serviceId, { restarts: (rec?.restarts ?? 0) + 1, lastRestartAt: new Date() });
    } finally {
      s.busy = false;
    }
    rt.healthWaits.delete(serviceId);
    healthOf(rt, serviceId)
      .then(() => recomputeRunStatus(rt))
      .catch((err) => log.warn?.({ runId, serviceId, err: err.message }, 'health after restart failed'));
    return {
      runId,
      serviceId,
      containerId: s.targetId,
      ...(s.replicaCount > 1 ? { containerIds: s.targetIds.slice() } : {}),
      imageId: s.imageId,
    };
  }

  async function deleteRun(runId) {
    const run = await getRunDoc(runId);
    if (!TERMINAL.has(run.status)) throw new HttpError(409, 'run-active', `Run ${runId} is ${run.status}; stop it first`);
    const res = await listResources(`${RUN_LABEL}=${runId}`);
    res.volumes = mergeVolumes(res.volumes, spoolVolumesOf(runId, run.config), tlsVolumesOf(runId, run.config, run.topology));
    await removeResources(res);
    await store().runs.delete(runId);
    const rt = active.get(runId);
    if (rt) {
      stopAudit(rt);
      disposeTls(rt);
    }
    active.delete(runId);
    publish(runId, 'run.status', { runId, status: 'deleted' });
    return { runId, deleted: true };
  }

  async function orphans() {
    const groups = groupByRun(await listResources(RUN_LABEL));
    const out = [];
    for (const g of groups.values()) {
      if (await store().runs.get(g.runId)) continue;
      out.push(g);
    }
    return out;
  }

  /**
   * A swap cannot survive a server restart (its sequence lives in memory): mark running swap records failed,
   * release the proxy's swapping state and let the audit loop re-derive the service status from Docker.
   */
  async function finishInterruptedSwaps(run) {
    const swaps = Array.isArray(run.swaps) ? run.swaps : [];
    const running = swaps.filter((w) => w?.status === 'running');
    const services = await store().services.listByRun(run._id);
    const swapping = services.filter((sv) => sv.status === 'swapping');
    if (!running.length && !swapping.length) return;
    const error = { code: 'interrupted', message: 'server restarted during the swap' };
    const at = new Date();
    if (running.length) {
      await store().runs.update(run._id, {
        swaps: swaps.map((w) => (w?.status === 'running' ? { ...w, status: 'failed', finishedAt: at, error } : w)),
      });
      for (const w of running) publish(run._id, 'swap', { serviceId: w.serviceId, swapId: w.swapId, status: 'failed' });
    }
    const ids = new Set([...swapping.map((sv) => sv.serviceId), ...running.map((w) => w.serviceId)]);
    for (const serviceId of ids) {
      ctx.ingest?.control?.send?.(run._id, serviceId, { type: 'swap.end' })?.catch?.(() => {});
      if (swapping.some((sv) => sv.serviceId === serviceId)) {
        const rt = active.get(run._id);
        if (rt?.services?.has(serviceId)) await setServiceStatus(rt, serviceId, 'unhealthy', 'swap-interrupted');
        else await store().services.upsert(run._id, serviceId, { status: 'unhealthy', statusReason: 'swap-interrupted' });
      }
    }
  }

  async function reconcile() {
    const groups = groupByRun(await listResources(RUN_LABEL));
    const report = { adopted: [], failed: [], stopped: [], orphans: [] };
    const { items } = await store().runs.list({ status: ACTIVE_STATUSES, limit: 1000 });
    for (const run of items || []) {
      if (active.has(run._id)) continue;
      const res = groups.get(run._id) || { containers: [], networks: [] };
      if (!res.containers.length) {
        const leftovers = res.networks.map((n) => ({ kind: 'network', id: n.id, name: n.name }));
        if (run.status === 'stopping') {
          await setRunStatus(run._id, 'stopped', 'reconciled', { cleanup: leftovers.length ? 'partial' : 'done', leftovers, stoppedAt: new Date() });
          report.stopped.push(run._id);
        } else {
          const error = { code: 'resources-vanished', message: 'docker resources of the run vanished (server restart or external removal)' };
          await setRunStatus(run._id, 'failed', error.code, { error, cleanup: leftovers.length ? 'partial' : 'done', leftovers, stoppedAt: new Date() });
          report.failed.push(run._id);
        }
        await revoke(run._id);
        continue;
      }
      const rt = await rehydrate(run);
      active.set(run._id, rt);
      if (run.status === 'running' || run.status === 'degraded') {
        await finishInterruptedSwaps(run).catch((err) => log.warn?.({ runId: run._id, err: err.message }, 'reconcile swap cleanup failed'));
        startAudit(rt);
        rt.audit?.tick();
        report.adopted.push(run._id);
      } else if (run.status === 'stopping') {
        await stopRun(run._id).catch((err) => log.warn?.({ runId: run._id, err: err.message }, 'reconcile stop failed'));
        report.stopped.push(run._id);
      } else {
        await failRun(rt, new HttpError(500, 'interrupted', `run was ${run.status} when the server restarted`));
        report.failed.push(run._id);
      }
    }
    for (const g of groups.values()) {
      if (!(await store().runs.get(g.runId))) report.orphans.push(g);
    }
    if (report.orphans.length) log.warn?.({ orphans: report.orphans.map((o) => o.runId) }, 'orphan run resources found (use prune)');
    return report;
  }

  async function prune(runId) {
    if (runId) {
      const run = await store().runs.get(runId);
      if (run && !TERMINAL.has(run.status)) throw new HttpError(409, 'run-active', `Run ${runId} is ${run.status}; stop it first`);
      const res = await listResources(`${RUN_LABEL}=${runId}`);
      res.volumes = mergeVolumes(res.volumes, run ? spoolVolumesOf(runId, run.config) : [], run ? tlsVolumesOf(runId, run.config, run.topology) : []);
      const r = await removeResources(res);
      if (run) {
        await updateRun(runId, {
          cleanup: r.failed.length ? 'partial' : 'done',
          leftovers: r.failed.map((f) => ({ kind: f.kind, id: f.id, name: f.name })),
        });
      }
      return { runIds: [runId], ...r };
    }
    const groups = groupByRun(await listResources(RUN_LABEL));
    const total = { runIds: [], removed: { containers: 0, networks: 0, volumes: 0 }, failed: [] };
    for (const g of groups.values()) {
      const run = await store().runs.get(g.runId);
      if (run && !TERMINAL.has(run.status)) continue; // never touch active runs
      const r = await removeResources(g);
      total.runIds.push(g.runId);
      total.removed.containers += r.removed.containers;
      total.removed.networks += r.removed.networks;
      total.removed.volumes += r.removed.volumes;
      total.failed.push(...r.failed);
      if (run) {
        await updateRun(g.runId, {
          cleanup: r.failed.length ? 'partial' : 'done',
          leftovers: r.failed.map((f) => ({ kind: f.kind, id: f.id, name: f.name })),
        });
      }
    }
    return total;
  }

  /** Runs one audit tick now (normally every 30 s while running). */
  async function audit(runId) {
    const run = await getRunDoc(runId);
    const rt = await runtimeFor(run);
    await auditTick(rt);
    return getRun(runId);
  }

  /** Resolves when the asynchronous start work of a Run has finished (tests, CLI helpers). */
  async function settled(runId) {
    const rt = active.get(runId);
    if (rt?.work) await rt.work;
    if (rt?.stopPromise) await rt.stopPromise;
    return store().runs.get(runId);
  }

  /**
   * Stops the background work of the controller (audit loops, Docker event subscriptions).
   * Runs keep running; a new controller adopts them through reconcile().
   */
  function close() {
    controllerClosed = true;
    for (const rt of active.values()) stopAudit(rt);
  }

  return {
    prepare,
    createRun,
    getRun,
    listRuns,
    stopRun,
    restartService,
    swapService,
    deleteRun,
    reconcile,
    orphans,
    listOrphans: orphans,
    prune,
    audit,
    settled,
    close,
  };
}
