// Assert summary of a run for CI gates (M3 §S17).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Counts the plan operations by decision. */
function countOperations(plan) {
  const out = { operations: 0, simulate: 0, reject: 0, bypass: 0 };
  for (const proto of plan?.protocols || []) {
    for (const op of proto.operations || []) {
      out.operations += 1;
      if (op.decision === 'simulate' || op.decision === 'reject' || op.decision === 'bypass') out[op.decision] += 1;
    }
  }
  return out;
}

/** conformance block of the latest finished conformance report of a service. */
function conformanceOf(reports, serviceId) {
  const finished = reports
    .filter((r) => r.kind === 'conformance' && r.serviceId === serviceId && r.finishedAt)
    .sort((a, b) => new Date(b.finishedAt) - new Date(a.finishedAt))[0];
  if (!finished) return { reportId: null, status: 'none', summary: null };
  const summary = finished.summary || { passed: 0, failed: 0, inconclusive: 0, skipped: 0 };
  const status = num(summary.failed) === 0 && num(summary.passed) > 0 ? 'pass' : 'fail';
  return { reportId: finished._id, status, summary };
}

/**
 * Creates the assert router. Mounted at /api/sim/runs (before the runs router).
 * GET /:runId/assert?service= → { runId, services: [...] }.
 * @param {object} ctx Application context (store, query).
 * @returns {import('express').Router}
 */
export function createAssertRouter(ctx) {
  const router = Router({ mergeParams: true });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

  router.get('/:runId/assert', wrap(async (req, res) => {
    const { runId } = req.params;
    const only = typeof req.query.service === 'string' && req.query.service ? req.query.service : null;
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    let services = await ctx.store.services.listByRun(runId);
    if (only) {
      services = services.filter((s) => s.serviceId === only);
      if (!services.length) throw new HttpError(404, 'service-not-found', `Service ${only} not found in run ${runId}`);
    }
    const rows = await ctx.store.metrics.series({ runId, step: 0, groupBy: ['serviceId'] });
    const violations = new Map();
    for (const r of rows) {
      const cur = violations.get(r.group.serviceId) || { request: 0, response: 0 };
      cur.request += num(r.violations?.request);
      cur.response += num(r.violations?.response);
      violations.set(r.group.serviceId, cur);
    }
    const reports = await ctx.store.reports.listByRun(runId);
    const out = [];
    for (const svc of services) {
      const serviceId = svc.serviceId;
      const plan = await ctx.store.plans.latest(runId, serviceId);
      if (!plan) continue;
      const c = countOperations(plan);
      out.push({
        serviceId,
        ...c,
        simulateRatio: c.operations ? (c.simulate + c.reject) / c.operations : 0,
        violations: violations.get(serviceId) || { request: 0, response: 0 },
        conformance: conformanceOf(reports, serviceId),
      });
    }
    res.json({ runId, services: out });
  }));

  return router;
}
