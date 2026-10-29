// Scenario runs executed by the driver (control 'scenario.run', reports kind 'scenario') (M3 §S16).
//
// A scenario is `{ name, steps: [{ call: '<operationKey>', service, protocol?, request?: { path?, query?, headers?,
// body? }, capture?: { var: '$.json.path' }, expect?: { status?, schema?: true, jsonPath?: { '$.x': value } } }] }`.
// The server resolves every step against the latest plan of its service (REST operations of the T spec), builds a
// job and sends it to the run's driver proxy (`{ type: 'scenario.run', reportId, job }`); the driver
// (packages/proxy/src/driver.js runScenario) executes the steps in order through the services' proxies, expanding
// `{{var}}` templates from earlier captures, and acks `{ results: [one per step] }`. Reports live in `reports`
// (`_id 'sc-<uuid>'`, `kind: 'scenario'`, `scenario: name`) like conformance reports.
import crypto from 'node:crypto';
import { HttpError } from '../errors.js';
import { summarize } from '../conformance/index.js';

const ACTIVE_RUN = new Set(['running', 'degraded']);
const GRACE_MS = 30000;
const DEFAULT_TIMEOUT_MS = 10000;
const MAX_STEPS = 200;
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

/**
 * Creates the scenario service.
 * @param {object} ctx Application context (store, ingest, hub, log).
 * @returns {{
 *   runScenario: (runId: string, scenario: { name: string, steps: object[] }, opts?: { actor?: object }) =>
 *     Promise<{ reportId: string }>,
 *   buildJob: (runId: string, scenario: object) => Promise<{ job: object, run: object }>,
 *   recordResults: (reportId: string, result: object) => Promise<object|null>,
 *   getReport: (runId: string, reportId: string) => Promise<object|null>,
 *   listReports: (runId: string) => Promise<object[]>,
 *   stop: () => Promise<void>
 * }}
 */
export function createScenarios(ctx) {
  const log = ctx.log || { info() {}, warn() {}, error() {}, debug() {} };
  /** reportId -> { timer, steps: [{ step, operation, service, protocolId }] } */
  const pending = new Map();

  async function loadRun(runId) {
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    return run;
  }

  /** Resolves every step against its service's latest plan; auth headers live only in the returned job. */
  async function buildJob(runId, scenario, run) {
    run ||= await loadRun(runId);
    const sc = validateScenario(scenario);
    const conf = run.config?.conformance || {};
    const timeoutMs = sc.timeoutMs ?? conf.timeout ?? DEFAULT_TIMEOUT_MS;
    const authHeaders = isPlain(conf.auth?.headers) ? conf.auth.headers : null;
    const services = new Map();
    const steps = [];
    for (const [index, step] of sc.steps.entries()) {
      if (!services.has(step.service)) {
        const [plan, svc] = await Promise.all([
          ctx.store.plans.latest(runId, step.service),
          ctx.store.services.get(runId, step.service),
        ]);
        services.set(step.service, { plan, svc });
      }
      const { plan, svc } = services.get(step.service);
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
      run,
      scenario: sc,
      job: { runId, name: sc.name, timeoutMs, ...(sc.vars && { vars: sc.vars }), steps },
    };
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

  return {
    buildJob: (runId, scenario) => buildJob(runId, scenario),

    /**
     * Starts a scenario on the run's driver. Returns { reportId } once the report is stored.
     * @param {string} runId
     * @param {object} scenario { name, steps, vars?, timeoutMs? }
     * @param {{ actor?: object|string }} [opts]
     */
    async runScenario(runId, scenario, opts = {}) {
      const run = await loadRun(runId);
      if (run.archived) throw new HttpError(409, 'run-archived', `run ${runId} is archived`);
      if (!ACTIVE_RUN.has(run.status)) throw new HttpError(409, 'run_not_active', `run ${runId} is ${run.status}`);
      const { job, scenario: sc } = await buildJob(runId, scenario, run);
      const driver = await ctx.store.services.get(runId, 'driver');
      if (!driver) throw new HttpError(409, 'no_driver', 'run has no driver proxy');
      const reportId = `sc-${crypto.randomUUID()}`;
      const steps = job.steps.map((s) => ({ step: s.index, operation: s.call, service: s.service, protocolId: s.protocolId }));
      const report = {
        _id: reportId,
        runId,
        kind: 'scenario',
        scenario: sc.name,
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
      const ackMs = job.steps.reduce((sum, s) => sum + (s.timeoutMs || DEFAULT_TIMEOUT_MS), 0) + GRACE_MS;
      const timer = setTimeout(() => {
        finish(reportId, [], 'timeout').catch((err) => log.error({ err }, 'scenario timeout finish failed'));
      }, ackMs);
      timer.unref?.();
      pending.set(reportId, { timer, steps });
      Promise.resolve()
        .then(() => ctx.ingest.control.send(runId, 'driver', { type: 'scenario.run', reportId, job }, { timeoutMs: ackMs }))
        .then((res) => finish(reportId, res?.results, 'no-result'))
        .catch((err) => {
          log.warn({ err }, 'scenario.run failed');
          const timedOut = /timed out/i.test(String(err?.message || ''));
          return finish(reportId, [], timedOut ? 'timeout' : 'driver-error').catch(() => {});
        });
      return { reportId };
    },

    /** Records a driver ack delivered out of band ({ results }). */
    async recordResults(reportId, result) {
      return finish(reportId, result?.results || [], 'no-result');
    },

    async getReport(runId, reportId) {
      const r = await ctx.store.reports.get(reportId);
      if (!r || r.runId !== runId || r.kind !== 'scenario') return null;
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
    },
  };
}
