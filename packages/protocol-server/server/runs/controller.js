// Run controller: lifecycle state machine (start, stop, restart, prune, reconcile).
import crypto from 'node:crypto';
import { BUILTIN_DEFAULTS } from '@airsim/shared/config-schema';
import { HttpError } from '../errors.js';
import { prepareRun } from './prepare.js';
import { auditTarget, startAuditLoop, AUDIT_INTERVAL_MS } from './audit.js';
import { interfacesEnv } from './topology.js';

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
const BAD_SERVICE = new Set(['unhealthy', 'exited', 'violation', 'restarting', 'proxy-failed']);
const STOP = Symbol('stop-requested');

const sleep = (ms) => new Promise((r) => {
  const t = setTimeout(r, ms);
  t.unref?.();
});
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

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
 * Creates the run controller.
 * @param {object} ctx { config, store, docker, catalog, ingest, hub, log, controllerOptions? }.
 *   controllerOptions: { healthPollMs, auditIntervalMs, proxyReadyTimeoutMs, flushTimeoutMs }.
 * @returns {object} Controller API (prepare, createRun, getRun, listRuns, stopRun, restartService, deleteRun,
 *   reconcile, orphans, listOrphans, prune, audit, settled).
 */
export function createRunController(ctx) {
  const opts = {
    healthPollMs: 1000,
    auditIntervalMs: AUDIT_INTERVAL_MS,
    proxyReadyTimeoutMs: 30000,
    flushTimeoutMs: 10000,
    ...(ctx.controllerOptions || {}),
  };
  const log = ctx.log || { info() {}, warn() {}, error() {}, debug() {} };
  const active = new Map(); // runId -> runtime
  const reservedPorts = new Set();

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
    if (s) s.status = status;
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
      targetId: null,
      status: 'created',
      busy: false,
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
      rt.services.set(svcCfg.id, s);
      if (s.proxyId) track(rt, s.proxyId, topo?.containers?.proxy, 'proxy', svcCfg.id);
      if (s.targetId) track(rt, s.targetId, topo?.containers?.target, 'target', svcCfg.id);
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
    };
  }

  function groupByRun(res) {
    const groups = new Map();
    const g = (runId) => {
      if (!groups.has(runId)) groups.set(runId, { runId, containers: [], networks: [] });
      return groups.get(runId);
    };
    for (const c of res.containers) if (c.runId) g(c.runId).containers.push(c);
    for (const n of res.networks) if (n.runId) g(n.runId).networks.push(n);
    return groups;
  }

  async function removeResources({ containers = [], networks = [] }) {
    const failed = [];
    let removedContainers = 0;
    let removedNetworks = 0;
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
    return { removed: { containers: removedContainers, networks: removedNetworks }, failed };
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

  function proxyBaseSpec(rt, { name, serviceId, role, token, mode, subnetsEnv, ctl, publish: pub }) {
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
        ...subnetsEnv,
      },
      labels: labels(rt.runId, serviceId, role),
      network: { name: ctl.name, ip: ctl.ip },
      publish: pub || [],
      restart: { name: 'on-failure', maximumRetryCount: 5 },
      readonlyRootfs: true,
      tmpfs: { '/tmp': 'rw,noexec,nosuid,size=64m' },
      capDrop: ['ALL'],
      securityOpt: ['no-new-privileges:true'],
    };
  }

  function targetSpec(rt, s) {
    const c = s.cfg;
    const svcNet = s.topo.networks.svc;
    const res = c.resources || {};
    return {
      name: s.topo.containers.target,
      image: s.imageId || s.imageRef,
      env: c.env || {},
      ...(c.command?.length ? { cmd: c.command } : {}),
      ...(c.entrypoint?.length ? { entrypoint: c.entrypoint } : {}),
      ...(c.workingDir ? { workingDir: c.workingDir } : {}),
      labels: labels(rt.runId, s.serviceId, 'target'),
      network: { name: svcNet.name, ip: svcNet.targetIp, aliases: [s.topo.targetAlias || 'target'] },
      resources: {
        ...(res.cpus ? { nanoCpus: Math.round(res.cpus * 1e9) } : {}),
        ...(res.memory ? { memory: res.memory } : {}),
        ...(res.memoryReservation ? { memoryReservation: res.memoryReservation } : {}),
        ...(c.pidsLimit ? { pidsLimit: c.pidsLimit } : {}),
      },
      restart: restartPolicy(c.restart),
    };
  }

  async function createTarget(rt, s) {
    const id = await docker().createContainer(targetSpec(rt, s));
    track(rt, id, s.topo.containers.target, 'target', s.serviceId);
    s.targetId = id;
    if (s.cfg.files?.length) await docker().putFiles(id, toTarFiles(s.cfg.files));
    await docker().start(id);
    await setServiceStatus(rt, s.serviceId, 'starting', null, { 'docker.targetId': id });
    return id;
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

  async function waitHealthy(rt, s) {
    if (s.virtual) return 'healthy';
    const deadline = Date.now() + (Number(s.cfg.startupTimeout) || 120000);
    for (;;) {
      if (rt.stopRequested || rt.closed) return 'aborted';
      let h;
      try {
        h = await probeHealth(rt, s);
      } catch (err) {
        h = { state: 'exited', error: err.message };
      }
      if (rt.stopRequested || rt.closed) return 'aborted';
      if (h.state === 'healthy') {
        await setServiceStatus(rt, s.serviceId, 'healthy', null, { restartCount: h.restarts ?? 0 });
        return 'healthy';
      }
      const policy = restartPolicy(s.cfg.restart);
      if (h.state === 'exited' && (policy.name === 'no' || (policy.maximumRetryCount > 0 && h.restarts >= policy.maximumRetryCount))) {
        await setServiceStatus(rt, s.serviceId, 'exited', h.error || `exited with code ${h.exitCode}`, { exitCode: h.exitCode ?? null, restartCount: h.restarts ?? 0 });
        return 'exited';
      }
      if (Date.now() >= deadline) {
        await setServiceStatus(rt, s.serviceId, 'unhealthy', 'startup-timeout');
        return 'unhealthy';
      }
      await sleep(opts.healthPollMs);
    }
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
      await store().services.upsert(runId, svcCfg.id, {
        virtual: !!svcCfg.virtual,
        role: 'service',
        image: p.image,
        metadata: p.metadata,
        serves: p.serves,
        planRevision: 1,
        restarts: 0,
        docker: { simIp: t.networks.sim.ip, ctlIp: t.networks.ctl.ip, targetIp: t.networks.svc?.targetIp ?? null, proxyId: null, targetId: null },
        containers: t.containers,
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

    // Proxies (one per service, virtual included).
    for (const s of rt.services.values()) {
      checkStop(rt);
      const t = s.topo;
      const token = await ctx.ingest.issueToken(runId, s.serviceId);
      const spec = proxyBaseSpec(rt, {
        name: t.containers.proxy,
        serviceId: s.serviceId,
        role: 'proxy',
        token,
        mode: 'proxy',
        subnetsEnv: interfacesEnv(t, topology),
        ctl: t.networks.ctl,
        publish: publishBy.get(s.serviceId),
      });
      const id = await docker().createContainer(spec);
      track(rt, id, t.containers.proxy, 'proxy', s.serviceId);
      s.proxyId = id;
      await docker().connectNetwork(id, t.networks.sim.name, { ip: t.networks.sim.ip });
      if (t.networks.svc) {
        await docker().connectNetwork(id, t.networks.svc.name, { ip: t.networks.svc.proxyIp, aliases: t.proxyAliasesOnSvc || [] });
      }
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
    if (r !== 'healthy' && s.cfg.failFast !== false) {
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
      return { leftovers };
    }

    // 4. Remove containers, then networks.
    const r = await removeResources({ containers: [...proxies, ...targets, ...others], networks: [...networks.values()] });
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
        ],
      });
    }
    await revoke(runId);
    releasePorts(rt);
    active.delete(runId);
  }

  // ── Audit / monitoring ──────────────────────────────────────────────────────

  function startAudit(rt) {
    if (rt.audit) return;
    rt.audit = startAuditLoop(() => auditTick(rt), opts.auditIntervalMs, log);
  }

  function stopAudit(rt) {
    rt.audit?.stop();
    rt.audit = null;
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

  async function auditTick(rt) {
    const run = await store().runs.get(rt.runId);
    if (!run || !['running', 'degraded'].includes(run.status) || rt.stopRequested) return;
    const onViolation = rt.config?.run?.audit?.onViolation || 'stop';
    for (const s of rt.services.values()) {
      if (s.virtual || !s.targetId || s.busy || s.status === 'violation') continue;
      let inspect;
      try {
        inspect = await docker().inspectContainer(s.targetId);
      } catch (err) {
        if (s.status !== 'exited') await setServiceStatus(rt, s.serviceId, 'exited', `container-missing: ${err.message}`);
        continue;
      }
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
        continue;
      }
      let h;
      try {
        h = await probeHealth(rt, s, inspect);
      } catch {
        continue;
      }
      const next = h.state === 'starting' ? null : h.state;
      if (next && next !== s.status && !(s.status === 'starting' && next === 'unhealthy')) {
        await setServiceStatus(rt, s.serviceId, next, null, {
          restartCount: h.restarts ?? 0,
          ...(h.exitCode !== undefined ? { exitCode: h.exitCode } : {}),
        });
      }
    }
    await recomputeRunStatus(rt);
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

  async function createRun(config, { name, owner, description } = {}) {
    if (!config || typeof config !== 'object') throw new HttpError(400, 'config-invalid', 'config is required');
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
      lastActivityAt: now,
    });
    publish(runId, 'run.status', { runId, status: 'pending', reason: null });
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
    if (s.busy) throw new HttpError(409, 'service-busy', `Service ${serviceId} is already restarting`);
    s.busy = true;
    try {
      if (s.targetId) {
        await docker().stop(s.targetId, graceSec(s.cfg.stopGracePeriod)).catch(() => {});
        await docker().remove(s.targetId, { force: true });
        rt.resources.containers.delete(s.targetId);
        s.targetId = null;
      }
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
    return { runId, serviceId, containerId: s.targetId, imageId: s.imageId };
  }

  async function deleteRun(runId) {
    const run = await getRunDoc(runId);
    if (!TERMINAL.has(run.status)) throw new HttpError(409, 'run-active', `Run ${runId} is ${run.status}; stop it first`);
    const res = await listResources(`${RUN_LABEL}=${runId}`);
    if (res.containers.length || res.networks.length) await removeResources(res);
    await store().runs.delete(runId);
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
    const total = { runIds: [], removed: { containers: 0, networks: 0 }, failed: [] };
    for (const g of groups.values()) {
      const run = await store().runs.get(g.runId);
      if (run && !TERMINAL.has(run.status)) continue; // never touch active runs
      const r = await removeResources(g);
      total.runIds.push(g.runId);
      total.removed.containers += r.removed.containers;
      total.removed.networks += r.removed.networks;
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

  return {
    prepare,
    createRun,
    getRun,
    listRuns,
    stopRun,
    restartService,
    deleteRun,
    reconcile,
    orphans,
    listOrphans: orphans,
    prune,
    audit,
    settled,
  };
}
