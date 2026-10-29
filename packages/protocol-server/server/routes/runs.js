// Run lifecycle API.
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { requireValidConfig } from './configs.js';

/**
 * Creates the runs router. Mounted at /api/sim/runs (shared with events, metrics, conformance, stream).
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createRunsRouter(ctx) {
  const router = Router({ mergeParams: true });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const publicRun = (r) => {
    if (!r) return r;
    const { _id, ...rest } = r;
    return { runId: _id, ...rest };
  };
  // List rows also carry the summary columns shown in the Run list.
  const listRun = (r) => {
    const out = publicRun(r);
    if (!out) return out;
    const services = r.config?.services;
    return {
      ...out,
      serviceCount: Array.isArray(services) ? services.length : null,
      targetVersions: (r.protocols || []).map((p) => `${p.name}@${p.targetVersion}`),
    };
  };

  router.post('/', wrap(async (req, res) => {
    const config = requireValidConfig(req.body || {});
    // CLI overlays (--image/--virtual/--only/--declare) are already applied to config; keep a record.
    const overlay = req.body.overlay;
    if (overlay && typeof overlay === 'object' && !Array.isArray(overlay)) {
      const { images, virtual, only, declare, warnings } = overlay;
      config.overlay = { images: images ?? {}, virtual: virtual ?? [], only: only ?? null, declare: declare ?? [], warnings: warnings ?? [] };
    }
    const name = typeof req.body.name === 'string' && req.body.name ? req.body.name : undefined;
    const { runId } = await ctx.controller.createRun(config, { name });
    res.status(202).json({ runId });
  }));

  router.get('/', wrap(async (req, res) => {
    const { status, limit, cursor } = req.query;
    const statuses = status ? String(status).split(',').filter(Boolean) : undefined;
    const { items, nextCursor } = await ctx.controller.listRuns({
      status: statuses && statuses.length === 1 ? statuses[0] : statuses,
      limit: limit ? Number(limit) : undefined,
      cursor: cursor ? String(cursor) : undefined,
    });
    res.json({ items: (items || []).map(listRun), nextCursor: nextCursor ?? null });
  }));

  router.get('/:runId', wrap(async (req, res) => {
    const run = await ctx.controller.getRun(req.params.runId);
    const services = [];
    for (const s of run.services || []) {
      const plan = await ctx.store.plans.latest(run._id ?? run.runId, s.serviceId);
      services.push({ ...s, planRevision: plan?.revision ?? null, plan: plan ? { revision: plan.revision, savedAt: plan.savedAt } : null });
    }
    const { _id, ...rest } = run;
    res.json({ ...rest, runId: run.runId ?? _id, services, expose: run.expose || [] });
  }));

  router.post('/:runId/stop', wrap(async (req, res) => {
    const out = await ctx.controller.stopRun(req.params.runId);
    res.json(out);
  }));

  router.delete('/:runId', wrap(async (req, res) => {
    const run = await ctx.store.runs.get(req.params.runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${req.params.runId} not found`);
    if (!['stopped', 'failed'].includes(run.status)) {
      throw new HttpError(409, 'run-active', `Run ${run._id} is ${run.status}; stop it first`);
    }
    res.json(await ctx.controller.deleteRun(req.params.runId));
  }));

  router.post('/:runId/services/:serviceId/restart', wrap(async (req, res) => {
    res.json(await ctx.controller.restartService(req.params.runId, req.params.serviceId));
  }));

  router.get('/:runId/services/:serviceId/plan', wrap(async (req, res) => {
    const { runId, serviceId } = req.params;
    let plan;
    if (req.query.revision !== undefined) {
      const rev = Number(req.query.revision);
      if (!Number.isInteger(rev) || rev < 1) throw new HttpError(400, 'bad-request', 'revision must be a positive integer');
      plan = await ctx.store.plans.get(runId, serviceId, rev);
    } else {
      plan = await ctx.store.plans.latest(runId, serviceId);
    }
    if (!plan) throw new HttpError(404, 'plan-not-found', `No plan for ${runId}/${serviceId}`);
    res.json(plan);
  }));

  return router;
}
