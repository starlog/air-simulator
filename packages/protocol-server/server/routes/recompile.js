// Plan recompile of a running service (M3 §S7).
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { recompileService } from '../runs/recompile.js';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Creates the recompile router. Mounted at /api/sim/runs (before the runs router).
 * POST /:runId/services/:serviceId/plan/recompile { simulation?, targetVersions?, dryRun? } (owner/admin)
 * → { revision, plan } or { preview: plan }. Uses recompileService from ../runs/recompile.js.
 * Approving a Designer watcher alert = targetVersions: { '<protocolId>': '<available>' }.
 * @param {object} ctx Application context (store, auth).
 * @returns {import('express').Router}
 */
export function createRecompileRouter(ctx) {
  const router = Router({ mergeParams: true });

  router.post('/:runId/services/:serviceId/plan/recompile', async (req, res, next) => {
    try {
      const { runId, serviceId } = req.params;
      if (!ctx.store) throw new HttpError(503, 'store-unavailable', 'the run store is not available');
      const run = await ctx.store.runs.get(runId);
      if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
      if (!ctx.auth?.canControlRun?.(req.user, run)) {
        throw new HttpError(403, 'forbidden', `You cannot control run ${runId}`);
      }
      const body = req.body === undefined || req.body === null ? {} : req.body;
      if (!isObj(body)) throw new HttpError(400, 'bad-request', 'body must be a JSON object');
      for (const key of Object.keys(body)) {
        if (!['simulation', 'targetVersions', 'dryRun'].includes(key)) {
          throw new HttpError(400, 'bad-request', `unknown field "${key}" (expected simulation, targetVersions, dryRun)`);
        }
      }
      if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
        throw new HttpError(400, 'bad-request', 'dryRun must be a boolean');
      }
      const dryRun = body.dryRun === true;
      const actor = req.user ? { id: req.user.id, email: req.user.email ?? null, name: req.user.name ?? null } : undefined;
      const out = await recompileService(ctx, runId, serviceId, {
        ...(body.simulation !== undefined && { simulation: body.simulation }),
        ...(body.targetVersions !== undefined && { targetVersions: body.targetVersions }),
        dryRun,
        ...(actor && { actor }),
      });
      if (!dryRun) {
        await ctx.auth?.audit?.(req, 'run.plan.recompile', { kind: 'service', id: `${runId}:${serviceId}` }, {
          revision: out.revision,
          ...(body.targetVersions !== undefined && { targetVersions: body.targetVersions }),
          ...(body.simulation !== undefined && { simulation: Object.keys(isObj(body.simulation) ? body.simulation : {}) }),
        });
      }
      res.json(out);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
