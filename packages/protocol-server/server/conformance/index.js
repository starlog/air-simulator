// Conformance testing: drives operations against modules through their proxies and builds reports.
import crypto from 'node:crypto';
import { compileSelector } from '@airsim/shared/opkey';
import { HttpError } from '../errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ACTIVE_RUN = new Set(['running', 'degraded']);
const STATUSES = ['passed', 'failed', 'inconclusive', 'skipped'];
const GRACE_MS = 30000;
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Computes { passed, failed, inconclusive, skipped } from result entries. */
export function summarize(results = []) {
  const summary = { passed: 0, failed: 0, inconclusive: 0, skipped: 0 };
  for (const r of results) if (STATUSES.includes(r.status)) summary[r.status] += 1;
  return summary;
}

/** Merges fixture requests in order: path/body replace, query/headers merge. */
function mergeFixtures(fixtures) {
  if (!fixtures.length) return null;
  const out = {};
  for (const f of fixtures) {
    const r = f.request;
    if (!r) continue;
    if (r.path !== undefined) out.path = r.path;
    if (r.body !== undefined) out.body = structuredClone(r.body);
    for (const k of ['query', 'headers']) {
      if (isPlain(r[k])) out[k] = { ...(out[k] || {}), ...structuredClone(r[k]) };
    }
  }
  return Object.keys(out).length ? out : null;
}

function operationPath(op) {
  const t = op.target;
  if (t && typeof t.path === 'string') return t.path;
  const key = String(op.key || '');
  const i = key.indexOf(' ');
  return i < 0 ? key : key.slice(i + 1);
}

/** A fixture applies on an exact operation key match, or when its operation is a selector/glob matching the op. */
function fixtureMatches(selector, op, view) {
  if (selector === op.key) return true;
  if (typeof selector !== 'string' || !/[*?]|^[a-z]+:/.test(selector)) return false;
  try {
    return compileSelector(selector)(view);
  } catch {
    return false;
  }
}

function operationMethod(op) {
  const m = op.target?.method ?? op.match?.method ?? String(op.key || '').split(' ')[0];
  return String(m).toUpperCase();
}

/**
 * Creates the conformance service.
 * @param {object} ctx { config, store, controller, catalog, hub, ingest, log, ... }.
 * @returns {object} Conformance API (startJob, recordResults, getReport, listReports).
 */
export function createConformance(ctx) {
  const log = ctx.log || { info() {}, warn() {}, error() {}, debug() {} };
  /** reportId -> { timer, operations: [{ operation, protocolId }] } */
  const pending = new Map();

  async function loadRun(runId) {
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'not_found', `run ${runId} not found`);
    return run;
  }

  /** Builds the driver job for a service. Auth headers live only in the returned job. */
  async function buildJob(run, runId, serviceId, opts, reportId) {
    const plan = await ctx.store.plans.latest(runId, serviceId);
    const svc = await ctx.store.services.get(runId, serviceId);
    if (!plan || !svc) throw new HttpError(404, 'not_found', `service ${serviceId} not found in run ${runId}`);
    const conf = run.config?.conformance || {};
    const timeoutMs = conf.timeout ?? 10000;
    const fixtures = conf.fixtures || [];
    const auth = conf.auth?.headers || null;
    const selectors = (opts.select || []).map((s) => compileSelector(s));
    const operations = [];
    for (const proto of plan.protocols || []) {
      if (proto.type !== 'rest') continue;
      if (opts.protocol && proto.protocolId !== opts.protocol) continue;
      const basePath = proto.target?.basePath ?? '';
      for (const op of proto.operations || []) {
        if (!op.target) continue;
        if (!opts.all && op.decision !== 'bypass') continue;
        const view = { ...op, tags: op.target?.tags };
        if (selectors.length && !selectors.some((f) => f(view))) continue;
        const method = operationMethod(op);
        const fx = fixtures.filter(
          (f) => fixtureMatches(f.operation, op, view) && (!f.protocol || f.protocol === proto.protocolId),
        );
        const authApplies = auth && (!conf.auth.protocol || conf.auth.protocol === proto.protocolId);
        // Shape consumed by the driver proxy's runConformance (packages/proxy/src/driver.js).
        operations.push({
          key: op.key,
          protocolId: proto.protocolId,
          method,
          path: operationPath(op),
          basePath,
          target: structuredClone(op.target),
          models: structuredClone(proto.targetModels || []),
          fixtures: mergeFixtures(fx) || {},
          ...(authApplies ? { auth: { headers: { ...auth } } } : {}),
          safe: SAFE_METHODS.has(method),
        });
      }
    }
    const ingress =
      (plan.ingress || []).find((i) => (i.protocols || []).length && operations.some((o) => i.protocols.includes(o.protocolId))) ||
      (plan.ingress || [])[0];
    if (!ingress) throw new HttpError(409, 'no_ingress', `service ${serviceId} has no ingress port`);
    return {
      job: {
        runId,
        serviceId,
        planRevision: plan.revision,
        includeUnsafe: opts.includeUnsafe === true || run.config?.run?.allowUnsafe === true,
        timeoutMs,
        destination: { simIp: svc.docker?.simIp, port: ingress.port },
        operations,
      },
      plan,
      svc,
      timeoutMs,
    };
  }

  async function finish(reportId, results) {
    const entry = pending.get(reportId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    pending.delete(reportId);
    const report = await ctx.store.reports.get(reportId);
    if (!report) return null;
    const byKey = new Map();
    const byOperation = new Map();
    for (const r of results || []) {
      if (r.protocolId != null) byKey.set(`${r.protocolId}|${r.operation}`, r);
      else if (!byOperation.has(r.operation)) byOperation.set(r.operation, r);
    }
    const final = entry.operations.map((o) => {
      const r = byKey.get(`${o.protocolId}|${o.operation}`) ?? byOperation.get(o.operation);
      if (!r) return { ...o, status: 'failed', reason: 'timeout', eventIds: [], violations: [] };
      return {
        operation: r.operation,
        protocolId: r.protocolId ?? o.protocolId,
        status: r.status,
        ...(r.reason !== undefined && { reason: r.reason }),
        ...(r.traceId !== undefined && { traceId: r.traceId }),
        eventIds: r.eventIds || [],
        violations: r.violations || [],
      };
    });
    const doc = { ...report, finishedAt: new Date(), results: final, summary: summarize(final) };
    await ctx.store.reports.save(doc);
    ctx.hub?.publish?.(report.runId, 'conformance.finished', { reportId, summary: doc.summary });
    return doc;
  }

  return {
    /**
     * Starts a conformance job. Returns { reportId }.
     * @param {string} runId
     * @param {{ service: string, protocol?: string, select?: string[], includeUnsafe?: boolean, all?: boolean }} body
     * @param {{ actor?: string }} [meta]
     */
    async startJob(runId, body = {}, meta = {}) {
      const run = await loadRun(runId);
      if (!ACTIVE_RUN.has(run.status)) throw new HttpError(409, 'run_not_active', `run ${runId} is ${run.status}`);
      if (typeof body.service !== 'string' || !body.service) throw new HttpError(400, 'invalid_request', 'service is required');
      if (body.select !== undefined && !Array.isArray(body.select)) throw new HttpError(400, 'invalid_request', 'select must be an array');
      const opts = {
        service: body.service,
        protocol: body.protocol,
        select: body.select || [],
        includeUnsafe: body.includeUnsafe === true,
        all: body.all === true,
      };
      let built;
      try {
        built = await buildJob(run, runId, body.service, opts, null);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, 'invalid_selector', err.message);
      }
      const { job, plan, svc, timeoutMs } = built;
      const driver = await ctx.store.services.get(runId, 'driver');
      if (!driver) throw new HttpError(409, 'no_driver', 'run has no driver proxy');
      const reportId = `cf-${crypto.randomUUID()}`;
      const operations = job.operations.map((o) => ({ operation: o.key, protocolId: o.protocolId }));
      const report = {
        _id: reportId,
        runId,
        serviceId: body.service,
        kind: 'conformance',
        actor: meta.actor ?? null,
        options: opts,
        target: {
          serverName: svc.metadata?.serverName ?? null,
          releaseVersion: svc.metadata?.releaseVersion ?? null,
          image: { ref: svc.image?.ref ?? null, id: svc.image?.id ?? null },
        },
        planRevision: plan.revision,
        protocols: [...new Set(operations.map((o) => o.protocolId))],
        startedAt: new Date(),
        finishedAt: null,
        summary: { passed: 0, failed: 0, inconclusive: 0, skipped: 0 },
        results: [],
      };
      await ctx.store.reports.save(report);
      const ackMs = operations.length * timeoutMs + GRACE_MS;
      const timer = setTimeout(() => {
        finish(reportId, []).catch((err) => log.error({ err }, 'conformance timeout finish failed'));
      }, ackMs);
      timer.unref?.();
      pending.set(reportId, { timer, operations });
      if (!operations.length) {
        await finish(reportId, []);
        return { reportId };
      }
      Promise.resolve()
        .then(() => ctx.ingest.control.send(runId, 'driver', { type: 'conform.run', reportId, job }, { timeoutMs: ackMs }))
        .then((res) => {
          if (res && Array.isArray(res.results)) return finish(reportId, res.results);
          return null;
        })
        .catch((err) => log.warn({ err }, 'conform.run send failed'));
      return { reportId };
    },

    /** Called by the ingest layer when the driver acknowledges conform.run. */
    async recordResults(reportId, result) {
      return finish(reportId, result?.results || []);
    },

    async getReport(runId, reportId) {
      const r = await ctx.store.reports.get(reportId);
      if (!r || r.runId !== runId || r.kind !== 'conformance') return null;
      return r;
    },

    async listReports(runId) {
      const list = await ctx.store.reports.listByRun(runId);
      return list.filter((r) => r.kind === 'conformance');
    },

    /** Clears pending timers. */
    close() {
      for (const e of pending.values()) clearTimeout(e.timer);
      pending.clear();
    },
  };
}
