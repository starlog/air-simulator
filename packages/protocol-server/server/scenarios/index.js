// Scenario runs executed by the driver (control 'scenario.run', reports kind 'scenario') (M3 §S16).
//
// A scenario is `{ name, steps: [{ call: '<operationKey>', service, protocol?, request?: { path?, query?, headers?,
// body? }, capture?: { var: '$.json.path' }, expect?: { status?, schema?: true, jsonPath?: { '$.x': value } } }] }`.
// The server resolves every step against the latest plan of its service (REST operations of the T spec), builds a
// job and sends it to the run's driver proxy (`{ type: 'scenario.run', reportId, job }`); the driver
// (packages/proxy/src/driver.js runScenario) executes the steps in order through the services' proxies, expanding
// `{{var}}` templates from earlier captures, and acks `{ results: [one per step] }`. Reports live in `reports`
// (`_id 'sc-<uuid>'`, `kind: 'scenario'`, `scenario: name`) like conformance reports.
//
// Load mode (M4 §S2/§X4): with `load: { concurrency, duration }` the job carries `load = { concurrency, durationMs,
// progressMs: 1000 }`; the driver (runLoad) repeats the scenario with N workers until the duration ends or the
// server sends `{ type: 'scenario.stop', reportId }`, posts progress to ingest `/ingest/v1/load/progress` (hub
// `load.progress`) and acks `{ load: { iterations, requests, errors, durationMs, steps, decisions }, results: [] }`.
// The report gets `mode: 'load'`, `load` (the ack's load object), `stopped`, and `status` 'passed' when errors = 0.
// One load test per run at a time (409 load-running); the ack timeout is duration + grace.
import crypto from 'node:crypto';
import { HttpError } from '../errors.js';
import { summarize } from '../conformance/index.js';

const ACTIVE_RUN = new Set(['running', 'degraded']);
/** Ack grace added to the step timeouts (normal scenarios) or to the load duration (load mode). */
export const GRACE_MS = 30000;
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_STEPS = 200;
/** Defaults of SIM_LOAD_MAX_CONCURRENCY / SIM_LOAD_MAX_DURATION (ctx.config.loadMaxConcurrency/loadMaxDurationMs). */
export const LOAD_MAX_CONCURRENCY = 50;
export const LOAD_MAX_DURATION_MS = 30 * 60 * 1000;
/** Driver progress interval sent in job.load.progressMs (§X4). */
export const LOAD_PROGRESS_MS = 1000;
const STOP_ACK_MS = 10000;
const STEP_STATUSES = new Set(['passed', 'failed', 'inconclusive', 'skipped']);
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const invalid = (message, details) => new HttpError(400, 'invalid-scenario', message, details);

/** T path of a plan operation ('/orders/{orderId}'). */
function operationPath(op) {
  if (typeof op.target?.path === 'string') return op.target.path;
  const key = String(op.key || '');
  const i = key.indexOf(' ');
  return i < 0 ? key : key.slice(i + 1);
}

function operationMethod(op) {
  const m = op.target?.method ?? op.match?.method ?? String(op.key || '').split(' ')[0];
  return String(m).toUpperCase();
}

const appliesTo = (protocol, proto) => !protocol || protocol === proto.protocolId || protocol === proto.name;

/**
 * Validates a scenario body and returns a normalized copy.
 * @param {any} scenario
 * @returns {{ name: string, vars?: object, timeoutMs?: number, steps: object[] }}
 */
export function validateScenario(scenario) {
  if (!isPlain(scenario)) throw invalid('scenario must be an object');
  if (typeof scenario.name !== 'string' || !scenario.name.trim()) throw invalid('scenario.name is required');
  if (!Array.isArray(scenario.steps) || !scenario.steps.length) throw invalid('scenario.steps must be a non-empty array');
  if (scenario.steps.length > MAX_STEPS) throw invalid(`a scenario has at most ${MAX_STEPS} steps`);
  if (scenario.vars !== undefined && !isPlain(scenario.vars)) throw invalid('scenario.vars must be an object');
  if (scenario.timeoutMs !== undefined && !(Number.isFinite(scenario.timeoutMs) && scenario.timeoutMs > 0)) {
    throw invalid('scenario.timeoutMs must be a positive number');
  }
  const steps = scenario.steps.map((s, step) => {
    const bad = (message) => invalid(`steps[${step}]: ${message}`, { step });
    if (!isPlain(s)) throw bad('a step must be an object');
    if (typeof s.call !== 'string' || !s.call.trim()) throw bad('call (operation key) is required');
    if (typeof s.service !== 'string' || !s.service.trim()) throw bad('service is required');
    if (s.protocol !== undefined && typeof s.protocol !== 'string') throw bad('protocol must be a string');
    const out = { call: s.call.trim(), service: s.service.trim(), ...(s.protocol && { protocol: s.protocol }) };
    if (s.request !== undefined) {
      const r = s.request;
      if (!isPlain(r)) throw bad('request must be an object');
      if (r.path !== undefined && typeof r.path !== 'string') throw bad('request.path must be a string');
      for (const k of ['query', 'headers']) if (r[k] !== undefined && !isPlain(r[k])) throw bad(`request.${k} must be an object`);
      out.request = structuredClone({
        ...(r.path !== undefined && { path: r.path }),
        ...(r.query !== undefined && { query: r.query }),
        ...(r.headers !== undefined && { headers: r.headers }),
        ...(r.body !== undefined && { body: r.body }),
      });
    }
    if (s.capture !== undefined) {
      if (!isPlain(s.capture)) throw bad('capture must be an object { var: "$.json.path" }');
      for (const [name, path] of Object.entries(s.capture)) {
        if (!/^[A-Za-z_$][\w$-]*$/.test(name)) throw bad(`capture variable name "${name}" is invalid`);
        if (typeof path !== 'string' || !path.trim().startsWith('$')) throw bad(`capture.${name} must be a JSON path starting with $`);
      }
      out.capture = { ...s.capture };
    }
    if (s.expect !== undefined) {
      const e = s.expect;
      if (!isPlain(e)) throw bad('expect must be an object');
      const statusOk = (v) => (Number.isInteger(v) && v >= 100 && v <= 599) || (typeof v === 'string' && /^([1-5]\d\d|[1-5]xx)$/i.test(v));
      if (e.status !== undefined && !(Array.isArray(e.status) ? e.status.length && e.status.every(statusOk) : statusOk(e.status))) {
        throw bad('expect.status must be an HTTP status (or "2xx", or a list of them)');
      }
      if (e.schema !== undefined && typeof e.schema !== 'boolean') throw bad('expect.schema must be a boolean');
      if (e.jsonPath !== undefined) {
        if (!isPlain(e.jsonPath)) throw bad('expect.jsonPath must be an object { "$.x": value }');
        for (const p of Object.keys(e.jsonPath)) if (!p.trim().startsWith('$')) throw bad(`expect.jsonPath key "${p}" must start with $`);
      }
      out.expect = structuredClone({
        ...(e.status !== undefined && { status: e.status }),
        ...(e.schema !== undefined && { schema: e.schema }),
        ...(e.jsonPath !== undefined && { jsonPath: e.jsonPath }),
      });
    }
    return out;
  });
  return {
    name: scenario.name.trim(),
    ...(scenario.vars !== undefined && { vars: structuredClone(scenario.vars) }),
    ...(scenario.timeoutMs !== undefined && { timeoutMs: scenario.timeoutMs }),
    steps,
  };
}

// ── Load mode (docs/m4-contracts.md §S2, §X4) ───────────────────────────────

const DURATION_UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000 };

/** Parses a config-style duration ("60s", "500ms", "5m", "1h" or a number of ms); null when invalid. */
function parseDurationMs(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  if (typeof v !== 'string') return null;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(v.trim());
  return m ? Math.round(Number(m[1]) * DURATION_UNITS[m[2]]) : null;
}

const loadInvalid = (message, details) => new HttpError(400, 'load-invalid', message, details);

/**
 * Validates the `load` option of POST /:runId/scenarios and returns the job's load settings.
 * @param {any} load `{ concurrency, duration }` (duration like config durations, e.g. '60s').
 * @param {{ maxConcurrency?: number, maxDurationMs?: number }} [limits] SIM_LOAD_MAX_CONCURRENCY /
 *   SIM_LOAD_MAX_DURATION (defaults 50 and 30 min).
 * @returns {{ concurrency: number, durationMs: number, progressMs: number }}
 */
export function validateLoad(load, limits = {}) {
  const maxConcurrency = Number(limits.maxConcurrency) > 0 ? Number(limits.maxConcurrency) : LOAD_MAX_CONCURRENCY;
  const maxDurationMs = Number(limits.maxDurationMs) > 0 ? Number(limits.maxDurationMs) : LOAD_MAX_DURATION_MS;
  if (!isPlain(load)) throw loadInvalid('load must be an object { concurrency, duration }');
  const { concurrency, duration } = load;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > maxConcurrency) {
    throw loadInvalid(`load.concurrency must be an integer between 1 and ${maxConcurrency}`, { field: 'concurrency', max: maxConcurrency });
  }
  if (duration === undefined || duration === null || duration === '') {
    throw loadInvalid('load.duration is required (e.g. "60s")', { field: 'duration' });
  }
  const durationMs = parseDurationMs(duration);
  if (durationMs === null || durationMs <= 0) {
    throw loadInvalid(`load.duration "${duration}" is not a duration (expected e.g. "500ms", "60s", "5m")`, { field: 'duration' });
  }
  if (durationMs > maxDurationMs) {
    throw loadInvalid(`load.duration must be at most ${maxDurationMs} ms`, { field: 'duration', maxDurationMs });
  }
  return { concurrency, durationMs, progressMs: LOAD_PROGRESS_MS };
}

/**
 * Report fields derived from a driver load ack (`{ load: { iterations, requests, errors, durationMs, steps,
 * decisions }, results: [] }`): `load` is the ack's load object as is, status 'passed' when errors = 0.
 * @param {any} result Driver ack result (or undefined on timeout / driver error).
 * @param {{ stopped?: boolean, failure?: string }} [opts]
 * @returns {{ status: 'passed'|'failed', load: object|null, stopped: boolean, reason?: string }}
 */
export function loadReportFields(result, opts = {}) {
  const load = isPlain(result?.load) ? structuredClone(result.load) : null;
  const stopped = opts.stopped === true || load?.stopped === true;
  if (!load) return { status: 'failed', load: null, stopped, reason: opts.failure || 'no-result' };
  const errors = Number(load.errors);
  return { status: Number.isFinite(errors) && errors === 0 ? 'passed' : 'failed', load, stopped };
}

/**
 * Builds the driver job of a scenario from already loaded plans (pure; the proxy contract-tests its driver
 * against it). With `load` the job gets `load = { concurrency, durationMs, progressMs: 1000 }` (§X4).
 * @param {{
 *   runId: string,
 *   scenario: object,
 *   run?: object,
 *   services: Map<string, { plan: object|null, svc: object|null }> | Record<string, { plan: object|null, svc: object|null }>,
 *   load?: object|null,
 *   limits?: { maxConcurrency?: number, maxDurationMs?: number }
 * }} input
 * @returns {{ scenario: object, job: object, load: object|null }}
 */
export function buildScenarioJob({ runId, scenario, run, services, load, limits } = {}) {
  const sc = validateScenario(scenario);
  const loadSettings = load === undefined || load === null ? null : validateLoad(load, limits);
  const lookup = (id) => (services instanceof Map ? services.get(id) : services?.[id]) || {};
  const conf = run?.config?.conformance || {};
  const timeoutMs = sc.timeoutMs ?? conf.timeout ?? DEFAULT_TIMEOUT_MS;
  const authHeaders = isPlain(conf.auth?.headers) ? conf.auth.headers : null;
  const steps = [];
  for (const [index, step] of sc.steps.entries()) {
    const { plan, svc } = lookup(step.service);
    if (!plan || !svc) {
      throw new HttpError(404, 'service-not-found', `steps[${index}]: service ${step.service} not found in run ${runId}`, { step: index });
    }
    let found = null;
    let outOfScope = false;
    for (const proto of plan.protocols || []) {
      if (!appliesTo(step.protocol, proto)) continue;
      const op = (proto.operations || []).find((o) => o.key === step.call || o.displayKey === step.call);
      if (op) {
        found = { proto, op };
        break;
      }
      if ((proto.scope?.outOfScope || []).includes(step.call)) outOfScope = true;
    }
    if (!found) {
      throw new HttpError(
        404,
        outOfScope ? 'operation-out-of-scope' : 'operation-not-found',
        `steps[${index}]: operation "${step.call}" is ${outOfScope ? 'out of scope for' : 'not served by'} service ${step.service}`,
        { step: index, operation: step.call, service: step.service },
      );
    }
    const { proto, op } = found;
    if (proto.type !== 'rest' || !op.target) {
      throw new HttpError(422, 'unsupported-operation', `steps[${index}]: scenarios support REST operations of the target spec only`, {
        step: index,
        operation: step.call,
      });
    }
    const ingress = (plan.ingress || []).find((i) => (i.protocols || []).includes(proto.protocolId)) || (plan.ingress || [])[0];
    if (!ingress) throw new HttpError(409, 'no_ingress', `service ${step.service} has no ingress port`);
    steps.push({
      index,
      call: op.key,
      service: step.service,
      protocolId: proto.protocolId,
      method: operationMethod(op),
      path: operationPath(op),
      basePath: proto.target?.basePath ?? '',
      target: structuredClone(op.target),
      models: structuredClone(proto.targetModels || []),
      destination: { simIp: svc.docker?.simIp ?? null, port: ingress.port },
      timeoutMs,
      ...(step.request && { request: step.request }),
      ...(step.capture && { capture: step.capture }),
      ...(step.expect && { expect: step.expect }),
      ...(authHeaders && appliesTo(conf.auth?.protocol, proto) && { auth: { headers: { ...authHeaders } } }),
    });
  }
  return {
    scenario: sc,
    load: loadSettings,
    job: {
      runId,
      name: sc.name,
      timeoutMs,
      ...(sc.vars && { vars: sc.vars }),
      steps,
      ...(loadSettings && { load: { ...loadSettings } }),
    },
  };
}

/**
 * Creates the scenario service.
 * @param {object} ctx Application context (store, ingest, hub, log, config.loadMaxConcurrency/loadMaxDurationMs).
 * @returns {{
 *   runScenario: (runId: string, scenario: { name: string, steps: object[] }, opts?: { actor?: object,
 *     load?: { concurrency: number, duration: string|number } }) => Promise<{ reportId: string }>,
 *   buildJob: (runId: string, scenario: object, opts?: { load?: object }) => Promise<{ job: object, run: object }>,
 *   stopScenario: (runId: string, reportId: string) => Promise<{ reportId: string }>,
 *   recordProgress: (runId: string, progress: object) => boolean,
 *   activeLoad: (runId: string) => string|null,
 *   recordResults: (reportId: string, result: object) => Promise<object|null>,
 *   getReport: (runId: string, reportId: string) => Promise<object|null>,
 *   listReports: (runId: string) => Promise<object[]>,
 *   stop: () => Promise<void>
 * }}
 */
export function createScenarios(ctx) {
  const log = ctx.log || { info() {}, warn() {}, error() {}, debug() {} };
  /** reportId -> { runId, timer, steps, load?: true, stopped?: boolean, progress?: object } */
  const pending = new Map();
  /** runId -> reportId of the running load test ('' while it is being prepared). One load test per run. */
  const activeLoads = new Map();

  const limits = () => ({
    maxConcurrency: ctx.config?.loadMaxConcurrency ?? LOAD_MAX_CONCURRENCY,
    maxDurationMs: ctx.config?.loadMaxDurationMs ?? LOAD_MAX_DURATION_MS,
  });

  async function loadRun(runId) {
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    return run;
  }

  /** Resolves every step against its service's latest plan; auth headers live only in the returned job. */
  async function buildJob(runId, scenario, run, load) {
    run ||= await loadRun(runId);
    const sc = validateScenario(scenario);
    const services = new Map();
    for (const step of sc.steps) {
      if (services.has(step.service)) continue;
      const [plan, svc] = await Promise.all([
        ctx.store.plans.latest(runId, step.service),
        ctx.store.services.get(runId, step.service),
      ]);
      services.set(step.service, { plan, svc });
    }
    const built = buildScenarioJob({ runId, scenario, run, services, load, limits: limits() });
    return { run, ...built };
  }

  function release(runId, reportId) {
    if (activeLoads.get(runId) === reportId) activeLoads.delete(runId);
  }

  async function finish(reportId, results, failure) {
    const entry = pending.get(reportId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    pending.delete(reportId);
    const report = await ctx.store.reports.get(reportId);
    if (!report) return null;
    const byStep = new Map();
    for (const r of Array.isArray(results) ? results : []) if (isPlain(r) && Number.isInteger(r.step)) byStep.set(r.step, r);
    const final = entry.steps.map((s) => {
      const r = byStep.get(s.step);
      if (!r || !STEP_STATUSES.has(r.status)) {
        return { ...s, status: 'failed', reason: failure || 'timeout', eventIds: [], violations: [] };
      }
      return {
        ...s,
        status: r.status,
        ...(r.reason !== undefined && { reason: r.reason }),
        ...(isPlain(r.captured) && { captured: r.captured }),
        ...(r.httpStatus !== undefined && { httpStatus: r.httpStatus }),
        ...(r.traceId !== undefined && { traceId: r.traceId }),
        eventIds: Array.isArray(r.eventIds) ? r.eventIds : [],
        violations: Array.isArray(r.violations) ? r.violations : [],
      };
    });
    const summary = summarize(final);
    const doc = {
      ...report,
      finishedAt: new Date(),
      status: summary.failed === 0 && summary.passed === final.length ? 'passed' : 'failed',
      results: final,
      summary,
    };
    await ctx.store.reports.save(doc);
    ctx.hub?.publish?.(report.runId, 'scenario.finished', { reportId, scenario: report.scenario, status: doc.status, summary });
    return doc;
  }

  /** Finishes a load report from the driver ack `{ load, results: [] }` (§X4). */
  async function finishLoad(reportId, result, failure) {
    const entry = pending.get(reportId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    pending.delete(reportId);
    release(entry.runId, reportId);
    const report = await ctx.store.reports.get(reportId);
    if (!report) return null;
    const fields = loadReportFields(result, { stopped: entry.stopped, failure });
    const summary = { passed: 0, failed: 0, inconclusive: 0, skipped: 0 };
    const doc = {
      ...report,
      finishedAt: new Date(),
      status: fields.status,
      load: fields.load,
      stopped: fields.stopped,
      ...(fields.reason && { reason: fields.reason }),
      ...(entry.progress && { progress: entry.progress }),
      results: Array.isArray(result?.results) ? result.results : [],
      summary,
    };
    await ctx.store.reports.save(doc);
    ctx.hub?.publish?.(report.runId, 'scenario.finished', {
      reportId,
      scenario: report.scenario,
      status: doc.status,
      summary,
      mode: 'load',
      load: doc.load,
      stopped: doc.stopped,
    });
    return doc;
  }

  const finishAny = (reportId, result, failure) =>
    pending.get(reportId)?.load ? finishLoad(reportId, result, failure) : finish(reportId, result?.results, failure);

  return {
    buildJob: (runId, scenario, opts = {}) => buildJob(runId, scenario, null, opts.load),

    /**
     * Starts a scenario on the run's driver. Returns { reportId } once the report is stored.
     * With opts.load the scenario runs in load mode (one load test per run at a time, 409 load-running).
     * @param {string} runId
     * @param {object} scenario { name, steps, vars?, timeoutMs? }
     * @param {{ actor?: object|string, load?: { concurrency: number, duration: string|number }|null }} [opts]
     */
    async runScenario(runId, scenario, opts = {}) {
      const loadMode = opts.load !== undefined && opts.load !== null;
      if (loadMode) validateLoad(opts.load, limits());
      const run = await loadRun(runId);
      if (run.archived) throw new HttpError(409, 'run-archived', `run ${runId} is archived`);
      if (!ACTIVE_RUN.has(run.status)) throw new HttpError(409, 'run_not_active', `run ${runId} is ${run.status}`);
      const reportId = `sc-${crypto.randomUUID()}`;
      if (loadMode) {
        if (activeLoads.has(runId)) {
          const current = activeLoads.get(runId) || null;
          throw new HttpError(409, 'load-running', `run ${runId} already has a running load test`, { reportId: current });
        }
        activeLoads.set(runId, reportId);
      }
      try {
        const { job, scenario: sc, load } = await buildJob(runId, scenario, run, opts.load);
        const driver = await ctx.store.services.get(runId, 'driver');
        if (!driver) throw new HttpError(409, 'no_driver', 'run has no driver proxy');
        const steps = job.steps.map((s) => ({ step: s.index, operation: s.call, service: s.service, protocolId: s.protocolId }));
        const report = {
          _id: reportId,
          runId,
          kind: 'scenario',
          scenario: sc.name,
          ...(load && { mode: 'load', loadSettings: { concurrency: load.concurrency, durationMs: load.durationMs }, load: null, stopped: false }),
          services: [...new Set(steps.map((s) => s.service))],
          protocols: [...new Set(steps.map((s) => s.protocolId))],
          actor: opts.actor ?? null,
          definition: sc,
          startedAt: new Date(),
          finishedAt: null,
          status: 'running',
          summary: { passed: 0, failed: 0, inconclusive: 0, skipped: 0 },
          results: [],
        };
        await ctx.store.reports.save(report);
        // Load tests end after their duration: the ack timeout is duration + grace (§S2).
        const ackMs = load
          ? load.durationMs + GRACE_MS
          : job.steps.reduce((sum, s) => sum + (s.timeoutMs || DEFAULT_TIMEOUT_MS), 0) + GRACE_MS;
        const timer = setTimeout(() => {
          finishAny(reportId, undefined, 'timeout').catch((err) => log.error({ err }, 'scenario timeout finish failed'));
        }, ackMs);
        timer.unref?.();
        pending.set(reportId, { runId, timer, steps, ...(load && { load: true, stopped: false }) });
        Promise.resolve()
          .then(() => ctx.ingest.control.send(runId, 'driver', { type: 'scenario.run', reportId, job }, { timeoutMs: ackMs }))
          .then((res) => finishAny(reportId, res, 'no-result'))
          .catch((err) => {
            log.warn({ err }, 'scenario.run failed');
            const timedOut = /timed out/i.test(String(err?.message || ''));
            return finishAny(reportId, undefined, timedOut ? 'timeout' : 'driver-error').catch(() => {});
          });
        return { reportId };
      } catch (err) {
        if (loadMode) release(runId, reportId);
        throw err;
      }
    },

    /**
     * Stops a running load test: control `{ type: 'scenario.stop', reportId }` to the driver. The report is
     * finished by the driver's scenario.run ack (with `stopped: true`).
     * Errors: 404 not_found, 409 not-load (normal scenario) / scenario-not-running, 404 proxy-not-connected,
     * 502 stop-failed.
     */
    async stopScenario(runId, reportId) {
      const report = await ctx.store.reports.get(reportId);
      if (!report || report.runId !== runId || report.kind !== 'scenario') {
        throw new HttpError(404, 'not_found', 'report not found');
      }
      if (report.mode !== 'load') throw new HttpError(409, 'not-load', `report ${reportId} is not a load test`);
      const entry = pending.get(reportId);
      if (!entry || report.finishedAt) {
        throw new HttpError(409, 'scenario-not-running', `load test ${reportId} is not running`);
      }
      const wasStopped = entry.stopped;
      entry.stopped = true;
      try {
        await ctx.ingest.control.send(runId, 'driver', { type: 'scenario.stop', reportId }, { timeoutMs: STOP_ACK_MS });
      } catch (err) {
        if (pending.get(reportId) === entry) entry.stopped = wasStopped;
        const msg = String(err?.message || err);
        if (/not connected/i.test(msg)) throw new HttpError(404, 'proxy-not-connected', 'the driver proxy is not connected');
        throw new HttpError(502, 'stop-failed', `scenario.stop failed: ${msg}`);
      }
      return { reportId };
    },

    /**
     * Records a driver progress report (ingest load.progress) and publishes hub `load.progress`.
     * Returns false when `reportId` is not the run's running load test (nothing is published).
     */
    recordProgress(runId, progress) {
      const entry = pending.get(progress?.reportId);
      if (!entry?.load || entry.runId !== runId) return false;
      const frame = {
        reportId: progress.reportId,
        elapsedMs: progress.elapsedMs,
        iterations: progress.iterations,
        requests: progress.requests,
        errors: progress.errors,
        rps: progress.rps,
      };
      entry.progress = frame;
      ctx.hub?.publish?.(runId, 'load.progress', frame);
      return true;
    },

    /** reportId of the run's running load test, or null. */
    activeLoad: (runId) => activeLoads.get(runId) || null,

    /** Records a driver ack delivered out of band ({ results } or, in load mode, { load, results }). */
    async recordResults(reportId, result) {
      return finishAny(reportId, result || {}, 'no-result');
    },

    async getReport(runId, reportId) {
      const r = await ctx.store.reports.get(reportId);
      if (!r || r.runId !== runId || r.kind !== 'scenario') return null;
      const live = pending.get(reportId);
      if (live?.load && live.progress && !r.finishedAt) return { ...r, progress: live.progress };
      return r;
    },

    async listReports(runId) {
      const list = await ctx.store.reports.listByRun(runId);
      return list.filter((r) => r.kind === 'scenario');
    },

    // Cancels pending scenario timers on shutdown.
    async stop() {
      for (const e of pending.values()) clearTimeout(e.timer);
      pending.clear();
      activeLoads.clear();
    },
  };
}
