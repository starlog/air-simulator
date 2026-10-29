// Live Target swap API (M3 §S6, PRD FR-1.12b).
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { normalizeSwapTarget } from '../runs/swap.js';

/**
 * Creates the swap router. Mounted at /api/sim/runs (before the runs router).
 * POST /:runId/services/:serviceId/swap { image } | { virtual: true } (owner/admin, audit run.swap) → 202 { swapId }.
 * Validation failures answer 400/404/409/422 and change nothing; progress is published as SSE `swap`.
 * @param {object} ctx Application context (store, swap, auth).
 * @returns {import('express').Router}
 */
export function createSwapRouter(ctx) {
  const router = Router({ mergeParams: true });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const canControl = (user, run) => {
    if (typeof ctx.auth?.canControlRun === 'function') return ctx.auth.canControlRun(user, run);
    if (!user) return false;
    return user.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user.id);
  };

  router.post('/:runId/services/:serviceId/swap', wrap(async (req, res) => {
    const { runId, serviceId } = req.params;
    if (typeof ctx.swap?.swap !== 'function' || !ctx.store?.runs) {
      throw new HttpError(501, 'not-implemented', 'swap is not available on this server');
    }
    const to = normalizeSwapTarget(req.body);
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    // Service-owned runs: maintainers are resolved from the service token cache; make sure it is loaded.
    if (run.owner?.kind === 'service') await ctx.serviceTokens?.ready?.();
    if (!canControl(req.user, run)) throw new HttpError(403, 'forbidden', `you cannot control run ${runId}`);
    const user = req.user || null;
    const actor = user
      ? { kind: user.kind ?? 'user', id: user.id ?? null, email: user.email ?? null, name: user.name ?? null }
      : null;
    const { swapId } = await ctx.swap.swap(runId, serviceId, to, { actor });
    try {
      await ctx.auth?.audit?.(req, 'run.swap', { kind: 'run', id: runId }, { serviceId, swapId, ...to });
    } catch {
      // audit failures never fail the request
    }
    try {
      Promise.resolve(ctx.lifecycle?.touch?.(runId)).catch(() => {});
    } catch {
      // ignore
    }
    res.status(202).json({ swapId });
  }));

  return router;
}
