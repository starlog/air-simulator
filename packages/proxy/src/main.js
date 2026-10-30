// air-proxy entry point: wires config, interfaces, plan, control channel, ingest, metrics and listeners.
import { fileURLToPath } from 'node:url';
import { loadProxyConfig, PROXY_VERSION } from './config.js';
import { discoverInterfaces } from './netif.js';
import { createPlanClient } from './plan-client.js';
import { createIngestClient } from './ingest-client.js';
import { createMetrics } from './metrics.js';
import { connectControl } from './control.js';
import { createCapture, withLoadSampling } from './capture.js';
import { createValidator } from './validate.js';
import { createMatcher } from './matcher.js';
import { startIngress } from './ingress.js';
import { startEgress } from './egress.js';
import { startTcpRelay } from './tcp.js';
import { startExternalEgress } from './external.js';
import { createProber } from './probe.js';
import { runConformance, runScenario, runLoad, stopLoad } from './driver.js';
import { injectMessage } from './ws.js';
import { startDnsStub } from './dns.js';
import { handleReplay } from './replay.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function errText(err) {
  // Prefer the deepest cause with a code (fetch wraps ECONNREFUSED etc. in "fetch failed").
  let e = err;
  let best = err?.code && err.code !== 'unreachable' ? err.code : null;
  for (let i = 0; e?.cause && i < 5; i += 1) {
    e = e.cause;
    if (e?.code) best = e.code;
  }
  return best || err?.message || String(err);
}

/**
 * A stable reference to a value that is swapped atomically (plan, matcher, validator, capture).
 * Calling it returns the current value; property access delegates to the current value
 * (methods are bound to it), so callers may use either `ref()` or `ref.method()`.
 * @param {() => any} get
 * @returns {any}
 */
export function liveRef(get) {
  return new Proxy(() => {}, {
    apply: () => get(),
    get(_t, prop) {
      const cur = get();
      if (cur === null || cur === undefined) return undefined;
      const v = cur[prop];
      return typeof v === 'function' ? v.bind(cur) : v;
    },
    has: (_t, prop) => {
      const cur = get();
      return cur !== null && typeof cur === 'object' && prop in cur;
    },
  });
}

/**
 * Validators for every protocol of a plan, created lazily per (protocolId, against).
 * validateRequest validates against T; validateResponse against S unless opts.against === 'target'.
 * @param {object} plan
 * @returns {object} { forProtocol(protocolId, against), protocolOf(operation), validateRequest(), validateResponse() }
 */
export function createPlanValidators(plan) {
  const owner = new Map(); // operation object -> protocol
  for (const p of plan?.protocols || []) for (const op of p.operations || []) owner.set(op, p);
  const cache = new Map();
  function forProtocol(protocolId, against = 'target') {
    const key = `${protocolId}\u0000${against}`;
    if (cache.has(key)) return cache.get(key);
    const p = (plan?.protocols || []).find((x) => x.protocolId === protocolId);
    let v = null;
    if (p) {
      const models = against === 'supported' && p.supported ? p.supportedModels : p.targetModels;
      try {
        v = createValidator(models || []);
      } catch (err) {
        process.stderr.write(`validator-unavailable: ${protocolId} ${errText(err)}\n`);
        v = null;
      }
    }
    cache.set(key, v);
    return v;
  }
  const protocolOf = (operation) => owner.get(operation) || null;
  return {
    forProtocol,
    protocolOf,
    validateRequest(operation, request, opts = {}) {
      const p = opts.protocolId ? { protocolId: opts.protocolId } : protocolOf(operation);
      const v = p && forProtocol(p.protocolId, 'target');
      return v?.validateRequest ? v.validateRequest(operation, request, opts) : [];
    },
    validateResponse(operation, status, contentType, body, opts = {}) {
      const p = opts.protocolId ? { protocolId: opts.protocolId } : protocolOf(operation);
      const against = opts.against === 'target' ? 'target' : 'supported';
      const v = p && forProtocol(p.protocolId, against);
      return v?.validateResponse ? v.validateResponse(operation, status, contentType, body, opts) : [];
    },
  };
}

/**
 * Which listener groups a plan needs. Egress hops of mode 'protocol' (a consumer calling a
 * protocol service) and 'http' are both served by startEgress; only 'tcp' goes to the relay.
 * @param {object} plan
 * @returns {{ ingress: boolean, egress: boolean, tcp: boolean }}
 */
export function listenerKinds(plan) {
  const ingress = (plan?.ingress || []).map((l) => l.mode);
  const egress = (plan?.egress || []).map((l) => l.mode);
  return {
    ingress: ingress.some((m) => m !== 'tcp'),
    egress: egress.some((m) => m !== 'tcp'),
    tcp: ingress.includes('tcp') || egress.includes('tcp'),
  };
}

/**
 * Whether a plan asks for the external egress relay (M4 §P/§X8: `plan.system.externalEgress` present).
 * @param {object} plan
 * @returns {boolean}
 */
export function hasExternalEgress(plan) {
  const ext = plan?.system?.externalEgress;
  return !!ext && typeof ext === 'object';
}

function listenersOf(plan, ips) {
  const out = [];
  for (const l of plan?.ingress || []) {
    out.push({ direction: 'ingress', port: l.port, mode: l.mode, ips: [ips.sim, ips.ctl].filter(Boolean) });
  }
  for (const l of plan?.egress || []) {
    out.push({ direction: 'egress', port: l.port, mode: l.mode, ips: [ips.svc].filter(Boolean) });
  }
  return out;
}

/**
 * Control command handlers keyed by command type (dispatched by connectControl).
 * @param {object} ctx { cfg, ips, state (live { plan, validator, capture, prober, ingressListeners }), planClient,
 *   ingest, metrics, shutdown(code) }
 * @returns {object} { 'plan.updated', 'swap.begin', 'swap.end', flush, 'probe.meta', 'conform.run', 'scenario.run',
 *   'scenario.stop', 'ws.inject', replay, shutdown }
 */
export function createControlHandlers(ctx) {
  const { cfg, ips, state, planClient, ingest, metrics, shutdown } = ctx;
  return {
    'plan.updated': async () => {
      const plan = await planClient.get();
      // §X7: the swap is over once swap.end was seen and the new plan has been applied.
      if (state.swapEnded) {
        state.swapping = false;
        state.swapEnded = false;
      }
      return { revision: plan?.revision ?? null };
    },
    flush: async () => {
      await ingest.flush();
      return { queue: ingest.queueLength(), dropped: ingest.dropped() };
    },
    'probe.meta': async () => {
      if (!state.prober?.probeMeta) throw new Error('prober not available');
      return state.prober.probeMeta();
    },
    'conform.run': async (cmd) => {
      const job = cmd.job ? { reportId: cmd.reportId, ...cmd.job } : cmd;
      return runConformance(job, {
        cfg,
        ips,
        plan: state.plan,
        validator: state.validator,
        capture: state.capture,
        ingest,
        metrics,
      });
    },
    // §S16: scenario steps run in order; the ack result is { results: [one per step], vars }.
    // §X4: with job.load the driver runs the load test (runLoad); the ack result is { load, results: [] }.
    'scenario.run': async (cmd) => {
      const job = cmd.job ? { reportId: cmd.reportId, ...cmd.job } : cmd;
      const deps = {
        cfg,
        ips,
        plan: state.plan,
        validator: state.validator,
        capture: state.capture,
        ingest,
        metrics,
      };
      return job.load ? runLoad(job, deps) : runScenario(job, deps);
    },
    // §X4: { type: 'scenario.stop', reportId } ends a running load test; its scenario.run ack carries stopped.
    'scenario.stop': async (cmd) => stopLoad(cmd.reportId),
    // §X7: while swapping, ingress answers bypass/adapt requests with 503 swapping.
    'swap.begin': async () => {
      state.swapping = true;
      state.swapEnded = false;
      return { ok: true, swapping: true };
    },
    'swap.end': async () => {
      state.swapping = false;
      state.swapEnded = true; // a plan.updated that arrives after swap.end also clears (idempotent)
      return { ok: true, swapping: false };
    },
    // §X8: ack result { ok: true, eventId }; errors are acked with the code as the error text
    // ('connection-not-found' | 'message-not-server-direction' | 'message-not-found').
    'ws.inject': async (cmd) => {
      const { eventId } = injectMessage({ connectionId: cmd.connectionId, message: cmd.message, payload: cmd.payload });
      return { ok: true, eventId };
    },
    // §X3: { type: 'replay', requestId, eventId, request } → ack { ok: true, eventId: <new event id> };
    // failures are acked with the error text 'replay-failed: <reason>'.
    replay: async (cmd) =>
      handleReplay(cmd, {
        ips,
        plan: state.plan,
        listeners: state.ingressListeners,
      }),
    shutdown: async () => {
      setTimeout(() => shutdown(0), 50).unref?.();
      return { ok: true };
    },
  };
}

/**
 * Heartbeat payload fields derived from live state (§X7 adds `swapping`).
 * @param {object} state
 * @returns {{ planRevision: number|null, swapping: boolean }}
 */
export function heartbeatState(state) {
  return { planRevision: state.plan?.revision ?? null, swapping: state.swapping === true };
}

/**
 * Starts the DNS stub (§X12) when `cfg.dnsStub` is set: UDP `cfg.dnsPort` (default 53) on the svc IP.
 * Names are read from the live plan on every query (plan updates apply without a restart).
 * A bind failure never stops the proxy: it is logged (EACCES with the privilege hint) and null is returned.
 * @param {object} cfg { dnsStub, dnsPort, runId, serviceId }
 * @param {object} deps { ips, plan (liveRef/getter), ingest, metrics }
 * @param {(msg: string) => void} [log]
 * @param {object} [options] { host (bind address override), dedupeMs }
 * @returns {Promise<object|null>} startDnsStub() handle or null.
 */
export async function startDnsIfEnabled(cfg, deps, log = () => {}, options = {}) {
  if (!cfg?.dnsStub) return null;
  const host = options.host || deps?.ips?.svc;
  const port = cfg.dnsPort ?? 53;
  if (!host) {
    log('dns-stub-unavailable: no svc interface to bind');
    return null;
  }
  try {
    const stub = await startDnsStub({ ...deps, cfg, log }, { host, port, dedupeMs: options.dedupeMs });
    log(`dns-stub listening ${stub.address}:${stub.port}/udp`);
    return stub;
  } catch (err) {
    if (err?.code === 'EACCES') {
      log(`dns-stub-unavailable: bind ${host}:${port}/udp EACCES - the proxy runs as non-root with capDrop ALL; `
        + 'add CAP_NET_BIND_SERVICE or sysctl net.ipv4.ip_unprivileged_port_start=0 to the proxy container');
    } else {
      log(`dns-stub-unavailable: bind ${host}:${port}/udp ${errText(err)}`);
    }
    return null;
  }
}

let running = null;

/**
 * Starts the proxy. Calling it twice returns the same instance.
 * @param {object} [options] { env = process.env, ifaces, exit = process.exit, installSignals = true }
 * @returns {Promise<object>} Handle { cfg, ips, state, metrics, ingest, control, shutdown(code) }.
 */
export function main(options = {}) {
  if (!running) running = start(options);
  return running;
}

async function start(options) {
  const env = options.env || process.env;
  const exit = options.exit || ((code) => process.exit(code));
  const log = (msg) => process.stderr.write(`[air-proxy] ${msg}\n`);

  const cfg = loadProxyConfig(env);
  const ips = discoverInterfaces(cfg.subnets, options.ifaces);
  const metrics = createMetrics();
  const ingest = createIngestClient(cfg);
  const planClient = createPlanClient(cfg);
  const state = {
    plan: null,
    matcher: null,
    validator: null,
    capture: null,
    prober: null,
    swapping: false,
    swapEnded: false,
    ingressListeners: null,
  };
  const servers = [];
  let heartbeatTimer = null;
  let control = null;
  let poller = null;
  let stopping = null;

  // ---- plan application (atomic swap) ----
  function build(plan) {
    let matcher = null;
    let capture = null;
    try {
      capture = createCapture(plan, { serviceId: cfg.serviceId, runId: cfg.runId });
    } catch (err) {
      log(`capture-unavailable: ${errText(err)}`);
    }
    if (cfg.mode === 'proxy') {
      try {
        matcher = createMatcher(plan);
      } catch (err) {
        log(`matcher-unavailable: ${errText(err)}`);
      }
    }
    return { plan, matcher, capture, validator: createPlanValidators(plan) };
  }

  function applyPlan(plan) {
    if (!plan) return;
    const next = build(plan);
    // Single synchronous assignment: requests in flight keep the objects they already hold.
    Object.assign(state, next);
  }

  planClient.onUpdate((plan) => {
    try {
      applyPlan(plan);
    } catch (err) {
      log(`plan-apply-failed: revision ${plan?.revision} ${errText(err)}`);
    }
  });

  // ---- initial plan: retry until available ----
  let delay = 1000;
  for (;;) {
    try {
      const plan = await planClient.get();
      if (plan) break;
    } catch (err) {
      if (err.code === 'unreachable') process.stderr.write(`ingest-unreachable: ${cfg.ingestUrl} ${errText(err)}\n`);
      else log(`plan-unavailable: ${errText(err)}`);
    }
    await sleep(delay);
    delay = Math.min(delay * 2, 5000);
  }

  const deps = {
    cfg,
    ips,
    plan: liveRef(() => state.plan),
    matcher: liveRef(() => state.matcher),
    validator: liveRef(() => state.validator),
    capture: liveRef(() => state.capture),
    swapping: liveRef(() => state.swapping === true),
    // §X4: load-mode events dropped by the capture's load sampling are never enqueued (metrics still count them).
    ingest: withLoadSampling(ingest),
    metrics,
    targetHost: cfg.targetHost,
  };

  // ---- control channel ----
  const handlers = createControlHandlers({ cfg, ips, state, planClient, ingest, metrics, shutdown: (code) => shutdown(code) });
  control = connectControl(cfg, handlers, {
    onConnect: () => {
      // A plan.updated may have been missed while disconnected.
      planClient.get().catch(() => {});
    },
    onError: () => {},
  });
  poller = planClient.poll(5000, { when: () => !control.connected() });

  // ---- listeners ----
  if (cfg.mode === 'proxy') {
    const need = listenerKinds(state.plan);
    if (need.ingress) {
      const ingress = await startIngress(deps);
      servers.push(ingress);
      // §X3: replayed requests go to the bound ingress listeners.
      state.ingressListeners = ingress.listeners;
    }
    if (need.egress) servers.push(await startEgress(deps));
    if (need.tcp) servers.push(await startTcpRelay(deps));
    // M4 §X8: external egress listeners on the svc IP for the allowed ports no peer egress listener uses.
    const external = hasExternalEgress(state.plan);
    if (external) servers.push(await startExternalEgress({ ...deps, log }));
    // §X12: DNS stub on the svc IP (no `listeners` property: not part of the ready listener report).
    // M4 §P: a service with external egress always gets the stub (allowed names resolve to the svc IP).
    const dns = await startDnsIfEnabled(external && !cfg.dnsStub ? { ...cfg, dnsStub: true } : cfg, deps, log);
    if (dns) servers.push({ close: () => dns.close() });
    try {
      state.prober = createProber({
        ...deps,
        plan: state.plan,
        getPlan: () => state.plan,
        postMeta: (result) => ingest.post('/probe/meta', result),
      });
      state.prober?.start?.();
    } catch (err) {
      log(`prober-unavailable: ${errText(err)}`);
      state.prober = null;
    }
  }

  // ---- ready ----
  const reported = servers.flatMap((s) => (Array.isArray(s?.listeners) ? s.listeners : []));
  const ready = {
    listeners: reported.length ? reported : cfg.mode === 'proxy' ? listenersOf(state.plan, ips) : [],
    ips,
    version: PROXY_VERSION,
    epoch: metrics.epoch,
    mode: cfg.mode,
    planRevision: state.plan?.revision ?? null,
  };
  delay = 500;
  for (;;) {
    try {
      await ingest.post('/proxy/ready', ready);
      break;
    } catch (err) {
      if (err.status === undefined) process.stderr.write(`ingest-unreachable: ${cfg.ingestUrl} ${errText(err)}\n`);
      else log(`ready-failed: ${errText(err)}`);
    }
    await sleep(delay);
    delay = Math.min(delay * 2, 5000);
  }

  // ---- heartbeat ----
  function healthOf() {
    try {
      const p = state.prober;
      const h = p?.current?.() ?? p?.status?.();
      if (!h) return null;
      return typeof h === 'string' ? { status: h, detail: null } : h;
    } catch {
      return null;
    }
  }
  let beating = false;
  async function beat() {
    if (beating) return;
    beating = true;
    try {
      await ingest.heartbeat({
        ...metrics.snapshot(),
        queue: ingest.queueLength(),
        dropped: ingest.dropped(),
        ...heartbeatState(state),
        health: healthOf(),
        controlConnected: control.connected(),
        version: PROXY_VERSION,
        mode: cfg.mode,
      });
    } finally {
      beating = false;
    }
  }
  heartbeatTimer = setInterval(() => {
    beat().catch(() => {});
  }, cfg.heartbeatMs);
  beat().catch(() => {});

  // ---- shutdown ----
  async function shutdown(code = 0) {
    if (stopping) return stopping;
    stopping = (async () => {
      clearInterval(heartbeatTimer);
      poller?.stop();
      control?.close();
      try {
        state.prober?.stop?.();
      } catch {
        // ignore
      }
      await Promise.race([
        Promise.allSettled(servers.map((s) => s?.close?.())),
        sleep(5000),
      ]);
      await ingest.flush();
      await Promise.race([beat().catch(() => {}), sleep(2000)]);
      exit(code);
    })();
    return stopping;
  }

  if (options.installSignals !== false) {
    process.once('SIGTERM', () => shutdown(0));
    process.once('SIGINT', () => shutdown(0));
  }

  log(`ready mode=${cfg.mode} service=${cfg.serviceId} revision=${state.plan?.revision} ips=${JSON.stringify(ips)}`);
  return { cfg, ips, state, metrics, ingest, control, planClient, shutdown };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
