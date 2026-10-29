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

  router.post('/:runId/conformance', wrap(async (req, res) => {
    const actor = req.user?.name ?? req.get?.('x-actor') ?? null;
    const out = await svc().startJob(req.params.runId, req.body || {}, { actor });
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
