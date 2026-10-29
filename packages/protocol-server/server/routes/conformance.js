// Conformance jobs and reports for a run.
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { createConformance } from '../conformance/index.js';

/**
 * Creates the conformance router. Mounted at /api/sim/runs; defines routes under /:runId/conformance.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createConformanceRouter(ctx) {
  const router = Router({ mergeParams: true });
  const svc = () => (ctx.conformance ||= createConformance(ctx));
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

  const canControl = (user, run) => {
    if (typeof ctx.auth?.canControlRun === 'function') return ctx.auth.canControlRun(user, run);
    if (!user) return false;
    return user.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user.id);
  };

  router.post('/:runId/conformance', wrap(async (req, res) => {
    const { runId } = req.params;
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    if (!canControl(req.user, run)) throw new HttpError(403, 'forbidden', `you cannot control run ${runId}`);
    try {
      Promise.resolve(ctx.lifecycle?.touch?.(runId)).catch(() => {});
    } catch {
      // ignore
    }
    const actor = req.user?.email ?? null;
    const out = await svc().startJob(runId, req.body || {}, { actor });
    try {
      await ctx.auth?.audit?.(req, 'conformance.run', { kind: 'run', id: runId }, {
        reportId: out.reportId,
        service: typeof req.body?.service === 'string' ? req.body.service : null,
      });
    } catch {
      // audit failures never fail the request
    }
    res.status(202).json({ reportId: out.reportId });
  }));

  router.get('/:runId/conformance', wrap(async (req, res) => {
    const items = await svc().listReports(req.params.runId);
    res.json({ items });
  }));

  router.get('/:runId/conformance/:reportId', wrap(async (req, res) => {
    const r = await svc().getReport(req.params.runId, req.params.reportId);
    if (!r) throw new HttpError(404, 'not_found', 'report not found');
    res.json(r);
  }));

  return router;
}
