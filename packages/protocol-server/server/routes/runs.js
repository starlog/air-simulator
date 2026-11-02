// Run lifecycle API.
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { serviceTokenIdOf } from '../auth/service-tokens.js';
import { createRunService } from '../runs/service.js';
import { configToYaml } from '../runs/config-yaml.js';

/** Default SIM_SERVICE_MAX_RUNS (defined by the run service). */
export { DEFAULT_SERVICE_MAX_RUNS } from '../runs/service.js';

/**
 * Returns a copy of a run config without services[].files[].content (path, size and mode kept).
 * @param {object} config
 * @returns {object}
 */
export function redactConfigFiles(config) {
  if (!config || typeof config !== 'object' || !Array.isArray(config.services)) return config;
  return {
    ...config,
    services: config.services.map((s) => {
      if (!s || !Array.isArray(s.files)) return s;
      return {
        ...s,
        files: s.files.map((f) => {
          if (!f || typeof f !== 'object') return f;
          const { content, ...rest } = f;
          const size = rest.size ?? (typeof content === 'string' ? Buffer.byteLength(content, 'utf8') : undefined);
          return { ...rest, ...(size !== undefined ? { size } : {}) };
        }),
      };
    }),
  };
}

/**
 * Creates the runs router. Mounted at /api/sim/runs (shared with events, metrics, conformance, stream).
 * @param {object} ctx Application context (config, store, catalog, controller, auth, baselines, lifecycle, ...).
 * @returns {import('express').Router}
 */
export function createRunsRouter(ctx) {
  const router = Router({ mergeParams: true });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const isGoogle = () => ctx.config?.authMode === 'google';
  // Create/stop and the control checks are shared with the MCP tools.
  const runs = createRunService(ctx);
  const { canControl, touch, requireNotArchived } = runs;
  const audit = (req, action, target, detail) => runs.audit({ req, user: req.user }, action, target, detail);
  /** Hides file contents from users who cannot control the run. */
  const visibleConfig = (req, run) => (run?.config && !canControl(req.user, run) ? redactConfigFiles(run.config) : run?.config);
  const publicRun = (r) => {
    if (!r) return r;
    const { _id, ...rest } = r;
    return { runId: _id, ...rest };
  };
  // List rows also carry the summary columns shown in the Run list.
  const listRun = (req, r) => {
    const out = publicRun(r);
    if (!out) return out;
    const services = r.config?.services;
    if (out.config !== undefined) out.config = visibleConfig(req, r);
    return {
      ...out,
      owner: r.owner ?? null,
      expiresAt: r.expiresAt ?? null,
      serviceCount: Array.isArray(services) ? services.length : null,
      targetVersions: (r.protocols || []).map((p) => `${p.name}@${p.targetVersion}`),
    };
  };
  /** Loads a run and enforces canControlRun (404 run-not-found, 403 forbidden). */
  const controlledRun = (req) => runs.controlledRun(req.params.runId, req.user);
  /** Secrets masking of a run response (M3 §S11); without a secrets service the run is returned as is. */
  const maskRun = async (req, run) => (run ? ((await ctx.secrets?.maskRun?.(run, req.user)) ?? run) : run);

  router.post('/', wrap(async (req, res) => {
    const out = await runs.createRun(req.body || {}, { user: req.user, req });
    res.status(202).json(out);
  }));

  router.get('/', wrap(async (req, res) => {
    const { status, limit, cursor } = req.query;
    const statuses = status ? String(status).split(',').filter(Boolean) : undefined;
    const ownerParam = req.query.owner !== undefined && req.query.owner !== '' ? String(req.query.owner) : (isGoogle() ? 'me' : 'all');
    let owner;
    if (ownerParam === 'me') owner = serviceTokenIdOf(req.user) ?? req.user?.id;
    else if (ownerParam !== 'all') owner = ownerParam;
    const { items, nextCursor } = await ctx.controller.listRuns({
      status: statuses && statuses.length === 1 ? statuses[0] : statuses,
      ...(owner !== undefined ? { owner } : {}),
      limit: limit ? Number(limit) : undefined,
      cursor: cursor ? String(cursor) : undefined,
    });
    const rows = await Promise.all((items || []).map((r) => maskRun(req, listRun(req, r))));
    res.json({ items: rows, nextCursor: nextCursor ?? null });
  }));

  router.get('/:runId', wrap(async (req, res) => {
    const run = await ctx.controller.getRun(req.params.runId);
    const services = [];
    for (const s of run.services || []) {
      const plan = await ctx.store.plans.latest(run._id ?? run.runId, s.serviceId);
      services.push({ ...s, planRevision: plan?.revision ?? null, plan: plan ? { revision: plan.revision, savedAt: plan.savedAt } : null });
    }
    const { _id, ...rest } = run;
    const out = { ...rest, runId: run.runId ?? _id, services, expose: run.expose || [], owner: run.owner ?? null, expiresAt: run.expiresAt ?? null };
    if (out.config !== undefined) out.config = visibleConfig(req, run);
    res.json(await maskRun(req, out));
  }));

  router.get('/:runId/config-yaml', wrap(async (req, res) => {
    const run = await ctx.controller.getRun(req.params.runId);
    if (!run?.config) throw new HttpError(404, 'run-config-missing', `Run ${req.params.runId} has no stored config`);
    const visible = await maskRun(req, { ...run, config: visibleConfig(req, run) });
    res.json(configToYaml(visible.config));
  }));

  router.post('/:runId/stop', wrap(async (req, res) => {
    res.json(await runs.stopRun(req.params.runId, { user: req.user, req }));
  }));

  router.post('/:runId/rerun', wrap(async (req, res) => {
    res.status(202).json(await runs.rerunRun(req.params.runId, { user: req.user, req }));
  }));

  router.delete('/:runId', wrap(async (req, res) => {
    const run = await controlledRun(req);
    if (!['stopped', 'failed'].includes(run.status)) {
      throw new HttpError(409, 'run-active', `Run ${run._id} is ${run.status}; stop it first`);
    }
    touch(run._id);
    // Archive before the data goes away (M3 §S12); an imported (archived) run already is an archive.
    // Deleting an imported run only drops the restored copy, its archive file stays.
    if (!run.archived && run.config?.run?.archive !== false && ctx.archives) {
      const ensure = ctx.archives.ensureArchived ?? ctx.archives.archiveRun;
      try {
        if (typeof ensure === 'function') await ensure.call(ctx.archives, run._id);
      } catch (err) {
        ctx.log?.warn?.({ err: err?.message, runId: run._id }, 'archive before delete failed');
      }
    }
    const out = await ctx.controller.deleteRun(req.params.runId);
    // Full bodies (GridFS event_bodies) of the run.
    try {
      await ctx.bodies?.remove?.(run._id);
    } catch (err) {
      ctx.log?.warn?.({ err: err?.message, runId: run._id }, 'body removal failed');
    }
    await audit(req, 'run.delete', { kind: 'run', id: run._id });
    res.json(out);
  }));

  router.post('/:runId/services/:serviceId/restart', wrap(async (req, res) => {
    const run = await controlledRun(req);
    requireNotArchived(run);
    touch(run._id);
    const out = await ctx.controller.restartService(req.params.runId, req.params.serviceId);
    await audit(req, 'run.restart', { kind: 'run', id: run._id }, { serviceId: req.params.serviceId });
    res.json(out);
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
