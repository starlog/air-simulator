// Target health prober.
import net from 'node:net';
import http from 'node:http';

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

function toMs(v, fallback) {
  if (typeof v === 'number' && v > 0) return v;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/.exec(String(v ?? '').trim());
  if (!m) return fallback;
  const n = Number(m[1]);
  return Math.round(m[2] === 'ms' ? n : m[2] === 'm' ? n * 60000 : n * (m[2] ? 1000 : 1));
}

function httpGet(host, port, path, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const req = http.request({ host, port, path, method: 'GET', timeout: timeoutMs }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        ms: Date.now() - started,
      }));
      res.on('error', (err) => resolve({ error: err, ms: Date.now() - started }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => resolve({ error: err, ms: Date.now() - started }));
    req.end();
  });
}

function tcpConnect(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const s = net.connect({ host, port });
    const done = (r) => { s.destroy(); resolve({ ...r, ms: Date.now() - started }); };
    s.setTimeout(timeoutMs, () => done({ error: new Error('timeout') }));
    s.once('connect', () => done({ ok: true }));
    s.once('error', (error) => done({ error }));
  });
}

/**
 * Target health prober and metadata probe (FR-2.3).
 *
 * When the Target becomes healthy (starting -> healthy, unhealthy -> healthy, or healthy again after
 * failed probes, i.e. a Target restart) and plan.system.metaEndpoint is set, probeMeta() runs
 * automatically. probeMeta() posts { ok, status?, metadata?, error?, attempts } through postMeta.
 * @param {object} deps { plan, capture, ingest, targetHost, postMeta, metaRetries, metaDelayMs, autoMeta = true }.
 * @returns {object} { start(), stop(), current(), status(), tick(), probeMeta(), metaIdle() }
 */
export function createProber(deps = {}) {
  const targetHost = deps.targetHost || deps.cfg?.targetHost || 'target';
  const getPlan = () => {
    if (typeof deps.getPlan === 'function') return deps.getPlan();
    return typeof deps.plan === 'function' ? deps.plan() : deps.plan;
  };
  const getCapture = () => (typeof deps.capture === 'function' ? deps.capture() : deps.capture);

  let state = { status: 'starting', detail: null, lastCheckedAt: null };
  let failures = 0;
  let timer = null;
  let stopped = true;
  let running = false;
  let metaInFlight = null;
  const autoMeta = deps.autoMeta !== false;

  function emitSystem(path, res, method = 'GET') {
    const capture = getCapture();
    if (!capture || !deps.ingest) return;
    try {
      const rec = capture.startHttp({
        method,
        path,
        headers: {},
        system: true,
        direction: 'ingress',
        peer: { from: 'proxy', to: deps.cfg?.serviceId },
      });
      rec.setDecision({ decision: 'passthrough', system: true, reason: 'health probe' });
      if (res.error) rec.setError('probe-failed', String(res.error.message || res.error));
      else rec.setResponse(res.status, res.headers || {});
      rec.setTiming({ totalMs: res.ms || 0, upstreamMs: res.ms || 0 });
      rec.finish().then((ev) => deps.ingest.enqueue(ev)).catch(() => {});
    } catch {
      /* never fail the prober on capture errors */
    }
  }

  async function probeOnce(health) {
    const timeoutMs = toMs(health.timeout, 3000);
    if (health.http) {
      const path = health.http.path || '/';
      const r = await httpGet(targetHost, health.http.port, path, timeoutMs);
      emitSystem(path, r);
      if (r.error) return { ok: false, detail: String(r.error.message) };
      return r.status >= 200 && r.status < 400
        ? { ok: true, detail: `HTTP ${r.status}` }
        : { ok: false, detail: `HTTP ${r.status}` };
    }
    if (health.tcp) {
      const r = await tcpConnect(targetHost, health.tcp.port, timeoutMs);
      return r.ok ? { ok: true, detail: 'tcp connect ok' } : { ok: false, detail: String(r.error?.message) };
    }
    return null;
  }

  async function tick() {
    if (running || stopped) return;
    const health = getPlan()?.system?.health;
    if (!health) return;
    running = true;
    try {
      const r = await probeOnce(health);
      if (!r || stopped) return;
      const retries = Number.isInteger(health.retries) && health.retries > 0 ? health.retries : 3;
      if (r.ok) {
        // Became healthy (first time, after unhealthy, or after failed probes = Target restart).
        const recovered = state.status !== 'healthy' || failures > 0;
        failures = 0;
        state = { status: 'healthy', detail: r.detail, lastCheckedAt: new Date().toISOString() };
        if (recovered) autoProbeMeta();
      } else {
        failures += 1;
        const status = failures >= retries ? 'unhealthy' : state.status;
        state = { status, detail: r.detail, lastCheckedAt: new Date().toISOString() };
      }
    } finally {
      running = false;
    }
  }

  function autoProbeMeta() {
    if (!autoMeta || metaInFlight || stopped) return;
    if (!getPlan()?.system?.metaEndpoint) return;
    metaInFlight = prober
      .probeMeta()
      .catch(() => null)
      .finally(() => {
        metaInFlight = null;
      });
  }

  function schedule() {
    if (stopped) return;
    const health = getPlan()?.system?.health;
    const interval = toMs(health?.interval, 5000);
    timer = setTimeout(async () => {
      await tick().catch(() => {});
      schedule();
    }, interval);
    timer.unref?.();
  }

  const prober = {
    start() {
      if (!stopped) return;
      stopped = false;
      tick().catch(() => {}).finally(schedule);
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    },
    current() {
      return { ...state };
    },
    status() {
      return { ...state };
    },
    /** Runs one probe cycle immediately (also used by tests). */
    tick,
    /** Resolves when no automatic metadata probe is running. */
    metaIdle() {
      return metaInFlight ? metaInFlight.then(() => undefined) : Promise.resolve();
    },
    async probeMeta() {
      const plan = getPlan();
      const ep = plan?.system?.metaEndpoint;
      if (!ep) return null;
      const m = /^:(\d+)(\/.*)?$/.exec(ep);
      if (!m) return null;
      const port = Number(m[1]);
      const path = m[2] || '/';
      const attempts = deps.metaRetries ?? 5;
      const delay = deps.metaDelayMs ?? 2000;
      let result = null;
      for (let i = 0; i < attempts; i++) {
        const r = await httpGet(targetHost, port, path, toMs(plan.system?.health?.timeout, 3000));
        emitSystem(path, r);
        if (!r.error && r.status >= 200 && r.status < 300) {
          try {
            const metadata = JSON.parse(r.body);
            result = { ok: true, status: r.status, metadata, attempts: i + 1 };
            // Deprecated in-process alias (pre-M2 name); non-enumerable so it is never sent on the wire.
            Object.defineProperty(result, 'meta', { value: metadata, enumerable: false });
            break;
          } catch (err) {
            result = { ok: false, status: r.status, error: `invalid JSON: ${err.message}`, attempts: i + 1 };
          }
        } else {
          result = {
            ok: false,
            ...(r.error ? {} : { status: r.status }),
            error: r.error ? String(r.error.message) : `HTTP ${r.status}`,
            attempts: i + 1,
          };
        }
        if (i < attempts - 1) await sleepMs(delay);
      }
      if (deps.postMeta) {
        try {
          await deps.postMeta(result);
        } catch {
          /* ingest failures are tolerated */
        }
      }
      return result;
    },
  };
  return prober;
}
