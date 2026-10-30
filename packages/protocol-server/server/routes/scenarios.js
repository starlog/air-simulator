// Scenario run API (M3 §S16; load mode and stop M4 §S2).
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { createScenarios } from '../scenarios/index.js';

/**
 * Creates the scenarios router. Mounted at /api/sim/runs (before the runs router).
 * POST /:runId/scenarios { scenario, load?: { concurrency, duration } } (owner/admin, audit scenario.run) → 202
 * { reportId }. `load` runs the scenario in load mode (400 load-invalid, 409 load-running).
 * POST /:runId/scenarios/:reportId/stop (owner/admin, audit scenario.stop) → 202 { reportId } (control scenario.stop).
 * GET /:runId/scenarios/:reportId → the scenario report (404 not_found). There is no list route: GET /:runId/scenarios
 * stays 404 (asserted by test/wiring-m3.test.js); listReports() is available on ctx.scenarios.
 * @param {object} ctx Application context (store, scenarios, auth).
 * @returns {import('express').Router}
 */
export function createScenariosRouter(ctx) {
  const router = Router({ mergeParams: true });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const svc = () => {
    if (typeof ctx.scenarios?.runScenario !== 'function' && ctx.store) ctx.scenarios = createScenarios(ctx);
    if (typeof ctx.scenarios?.runScenario !== 'function') {
      throw new HttpError(501, 'not-implemented', 'scenarios are not available on this server');
    }
    return ctx.scenarios;
  };
  const canControl = (user, run) => {
    if (typeof ctx.auth?.canControlRun === 'function') return ctx.auth.canControlRun(user, run);
    if (!user) return false;
    return user.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user.id);
  };

  router.post('/:runId/scenarios', wrap(async (req, res) => {
    const { runId } = req.params;
    const service = svc();
    const body = req.body || {};
    // `{ scenario }` per the contract; a bare scenario document is accepted too.
    const scenario = body.scenario !== undefined ? body.scenario : body.steps !== undefined ? body : undefined;
    if (scenario === undefined) throw new HttpError(400, 'invalid-scenario', 'scenario is required');
    const load = body.load ?? undefined;
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    // Service-owned runs: maintainers are resolved from the service token cache; make sure it is loaded.
    if (run.owner?.kind === 'service') await ctx.serviceTokens?.ready?.();
    if (!canControl(req.user, run)) throw new HttpError(403, 'forbidden', `you cannot control run ${runId}`);
    const actor = req.user?.email ?? req.user?.name ?? null;
    const { reportId } = await service.runScenario(runId, scenario, { actor, ...(load !== undefined && { load }) });
    try {
      await ctx.auth?.audit?.(req, 'scenario.run', { kind: 'run', id: runId }, {
        reportId,
        scenario: typeof scenario?.name === 'string' ? scenario.name : null,
        ...(load !== undefined && { load: { concurrency: load.concurrency, duration: load.duration } }),
      });
    } catch {
      // audit failures never fail the request
    }
    try {
      Promise.resolve(ctx.lifecycle?.touch?.(runId)).catch(() => {});
    } catch {
      // ignore
    }
    res.status(202).json({ reportId });
  }));

  router.post('/:runId/scenarios/:reportId/stop', wrap(async (req, res) => {
    const { runId, reportId } = req.params;
    const service = svc();
    if (typeof service.stopScenario !== 'function') {
      throw new HttpError(501, 'not-implemented', 'stopping scenarios is not available on this server');
    }
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    if (run.owner?.kind === 'service') await ctx.serviceTokens?.ready?.();
    if (!canControl(req.user, run)) throw new HttpError(403, 'forbidden', `you cannot control run ${runId}`);
    await service.stopScenario(runId, reportId);
    try {
      await ctx.auth?.audit?.(req, 'scenario.stop', { kind: 'run', id: runId }, { reportId });
    } catch {
      // audit failures never fail the request
    }
    res.status(202).json({ reportId });
  }));

  router.get('/:runId/scenarios/:reportId', wrap(async (req, res) => {
    const r = await svc().getReport(req.params.runId, req.params.reportId);
    if (!r) throw new HttpError(404, 'not_found', 'report not found');
    res.json(r);
  }));

  return router;
}
