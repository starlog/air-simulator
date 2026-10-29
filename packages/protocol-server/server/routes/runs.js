// Run lifecycle API.
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { requireValidConfigResult } from './configs.js';
import { activeRunCount, checkQuota, restrictedFieldErrors } from '../runs/quota.js';
import { serviceTokenIdOf } from '../auth/service-tokens.js';

/** Default SIM_SERVICE_MAX_RUNS. */
export const DEFAULT_SERVICE_MAX_RUNS = 4;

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
  const canControl = (user, run) => {
    if (typeof ctx.auth?.canControlRun === 'function') return ctx.auth.canControlRun(user, run);
    if (!user) return false;
    return user.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user.id);
  };
  const audit = async (req, action, target, detail) => {
    try {
      await ctx.auth?.audit?.(req, action, target, detail);
    } catch {
      // audit failures never fail the request
    }
  };
  const touch = (runId) => {
    try {
      Promise.resolve(ctx.lifecycle?.touch?.(runId)).catch(() => {});
    } catch {
      // ignore
    }
  };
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
  const controlledRun = async (req) => {
    const runId = req.params.runId;
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    // Service-owned runs: maintainers are resolved from the service token cache; make sure it is loaded.
    if (run.owner?.kind === 'service') await ctx.serviceTokens?.ready?.();
    if (!canControl(req.user, run)) throw new HttpError(403, 'forbidden', `you cannot control run ${runId}`);
    return run;
  };
  /** Imported archives are read-only (M3 §S12): control operations answer 409 run-archived. */
  const requireNotArchived = (run) => {
    if (run?.archived === true) {
      throw new HttpError(409, 'run-archived', `Run ${run._id} is a read-only archive`);
    }
  };
  /** Secrets masking of a run response (M3 §S11); without a secrets service the run is returned as is. */
  const maskRun = async (req, run) => (run ? ((await ctx.secrets?.maskRun?.(run, req.user)) ?? run) : run);
  const isPlainObject = (v) => v && typeof v === 'object' && !Array.isArray(v);
  /**
   * Per-token concurrent run limit for service tokens (SIM_SERVICE_MAX_RUNS): 429 quota-exceeded { limit, active }.
   * @param {string} tokenId
   */
  const checkServiceQuota = async (tokenId) => {
    const configured = ctx.config?.serviceMaxRuns;
    const limit = Number.isInteger(configured) && configured >= 0 ? configured : DEFAULT_SERVICE_MAX_RUNS;
    const active = await activeRunCount(ctx, tokenId);
    if (active >= limit) {
      throw new HttpError(429, 'quota-exceeded', `service token run limit exceeded: ${active} active run(s), limit ${limit}`, { limit, active });
    }
  };
  /** Run owner: the user, or for service-token requests the token ({ kind: 'service', id: tokenId, name }). */
  const ownerOf = (user) => {
    if (!user) return null;
    const tokenId = serviceTokenIdOf(user);
    if (tokenId) return { kind: 'service', id: tokenId, name: user.name ?? null };
    return { kind: 'user', id: user.id, email: user.email };
  };

  router.post('/', wrap(async (req, res) => {
    const body = req.body || {};
    const user = req.user;
    let config;
    let baseline = null;
    let warnings = [];
    if (body.baseline !== undefined && body.baseline !== null) {
      if (typeof body.baseline !== 'string' || !body.baseline.trim()) {
        throw new HttpError(400, 'config-invalid', 'baseline must be "name" or "name@revision"', {
          errors: [{ path: 'baseline', message: 'baseline must be "name" or "name@revision"' }],
        });
      }
      if (!ctx.baselines?.resolveRunConfig) throw new HttpError(501, 'not-implemented', 'baselines are not available');
      const resolved = await ctx.baselines.resolveRunConfig({
        ref: body.baseline.trim(),
        set: isPlainObject(body.set) ? body.set : undefined,
        overlay: isPlainObject(body.overlay) ? body.overlay : undefined,
        pin: body.pin === true,
      });
      config = resolved.config;
      baseline = resolved.baseline ? { name: resolved.baseline.name, revision: resolved.baseline.revision } : null;
      warnings = Array.isArray(resolved.warnings) ? resolved.warnings : [];
    } else {
      ({ config, warnings } = requireValidConfigResult(body));
    }
    // CLI overlays (--image/--virtual/--only/--declare) are already applied to config; keep a record.
    const overlay = body.overlay;
    if (isPlainObject(overlay) && config && typeof config === 'object' && !(baseline && config.overlay)) {
      const { images, virtual, only, declare, warnings: ow } = overlay;
      config.overlay = { images: images ?? {}, virtual: virtual ?? [], only: only ?? null, declare: declare ?? [], warnings: ow ?? [] };
    }
    const restricted = restrictedFieldErrors(config, user);
    if (restricted.length) {
      throw new HttpError(400, 'config-invalid', 'Simulation config uses admin-only fields', { errors: restricted });
    }
    const serviceTokenId = serviceTokenIdOf(user);
    if (serviceTokenId) await checkServiceQuota(serviceTokenId);
    else await checkQuota(ctx, user);
    // Host memory capacity (M3 §S9): throws 429 capacity-exceeded when the run does not fit.
    await ctx.capacity?.check?.(config, user);
    const name = typeof body.name === 'string' && body.name ? body.name : undefined;
    const owner = ownerOf(user);
    // Secret env values are stored encrypted (M3 §S11); the controller decrypts them for the targets.
    const storedConfig = ctx.secrets?.encryptConfig?.(config) ?? config;
    const { runId } = await ctx.controller.createRun(storedConfig, { name, owner, ...(baseline ? { baseline } : {}) });
    if (baseline && typeof ctx.store?.runs?.update === 'function') {
      await ctx.store.runs.update(runId, { baseline });
    }
    // Store the run's memory reservation (runs.reservationBytes) for later capacity checks.
    if (typeof ctx.capacity?.reserve === 'function') {
      try {
        await ctx.capacity.reserve(runId, config);
      } catch (err) {
        ctx.log?.warn?.({ err: err?.message, runId }, 'capacity reservation could not be stored');
      }
    }
    await audit(req, 'run.create', { kind: 'run', id: runId }, { name: name ?? config?.name ?? null, ...(baseline ? { baseline } : {}) });
    res.status(202).json({ runId, warnings });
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

  router.post('/:runId/stop', wrap(async (req, res) => {
    const run = await controlledRun(req);
    requireNotArchived(run);
    touch(run._id);
    const out = await ctx.controller.stopRun(req.params.runId);
    await audit(req, 'run.stop', { kind: 'run', id: run._id });
    res.json(out);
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
