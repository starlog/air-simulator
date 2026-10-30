// Run create/stop service shared by the REST runs route (routes/runs.js) and the MCP tools (mcp/index.js).
// Both callers get the same validation, permission checks, quota/capacity checks, secret encryption and audit
// records; the REST route answers what this service returns.
import { HttpError } from '../errors.js';
import { requireValidConfigResult } from '../routes/configs.js';
import { activeRunCount, checkQuota, restrictedFieldErrors } from './quota.js';
import { serviceTokenIdOf } from '../auth/service-tokens.js';

/** Default SIM_SERVICE_MAX_RUNS. */
export const DEFAULT_SERVICE_MAX_RUNS = 4;

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Run owner: the user, or for service-token requests the token ({ kind: 'service', id: tokenId, name }).
 * @param {object|null|undefined} user
 * @returns {object|null}
 */
export function runOwnerOf(user) {
  if (!user) return null;
  const tokenId = serviceTokenIdOf(user);
  if (tokenId) return { kind: 'service', id: tokenId, name: user.name ?? null };
  return { kind: 'user', id: user.id, email: user.email };
}

/**
 * @typedef {object} RunCallOptions
 * @property {object} [user] Acting user (req.user for REST).
 * @property {object} [req] Request used for the audit record (ip, user); defaults to { user, ip: null }.
 * @property {string} [via] Channel recorded as audit detail.via (e.g. 'mcp'); omitted for REST.
 */

/**
 * Creates the run create/stop service. Every ctx member is read at call time, so services attached to ctx
 * after creation (secrets, capacity, baselines, ...) are used.
 * @param {object} ctx Application context (config, store, controller, auth, baselines, capacity, secrets,
 *   lifecycle, serviceTokens, log).
 * @returns {{
 *   createRun: (body: object, opts?: RunCallOptions) => Promise<{ runId: string, warnings: object[] }>,
 *   stopRun: (runId: string, opts?: RunCallOptions) => Promise<any>,
 *   canControl: (user: object, run: object) => boolean,
 *   controlledRun: (runId: string, user: object) => Promise<object>,
 *   requireNotArchived: (run: object) => void,
 *   touch: (runId: string) => void,
 *   audit: (opts: RunCallOptions, action: string, target: object, detail?: object) => Promise<void>,
 * }}
 */
export function createRunService(ctx) {
  const canControl = (user, run) => {
    if (typeof ctx.auth?.canControlRun === 'function') return ctx.auth.canControlRun(user, run);
    if (!user) return false;
    return user.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user.id);
  };

  /** Audit record; `via` is added to the detail only when set (REST records stay unchanged). */
  const audit = async (opts, action, target, detail) => {
    const req = opts?.req ?? { user: opts?.user, ip: null };
    const fullDetail = opts?.via ? { ...(detail || {}), via: opts.via } : detail;
    try {
      await ctx.auth?.audit?.(req, action, target, fullDetail);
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

  /** Loads a run and enforces canControlRun (404 run-not-found, 403 forbidden). */
  const controlledRun = async (runId, user) => {
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    // Service-owned runs: maintainers are resolved from the service token cache; make sure it is loaded.
    if (run.owner?.kind === 'service') await ctx.serviceTokens?.ready?.();
    if (!canControl(user, run)) throw new HttpError(403, 'forbidden', `you cannot control run ${runId}`);
    return run;
  };

  /** Imported archives are read-only (M3 §S12): control operations answer 409 run-archived. */
  const requireNotArchived = (run) => {
    if (run?.archived === true) {
      throw new HttpError(409, 'run-archived', `Run ${run._id} is a read-only archive`);
    }
  };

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

  /**
   * POST /api/sim/runs: validates the config (or resolves a baseline), checks admin-only fields, quota and
   * capacity, stores the run with encrypted secrets and records run.create.
   * @param {object} body Request body ({ config | yaml, baseline?, set?, overlay?, pin?, name? }).
   * @param {RunCallOptions} [opts]
   * @returns {Promise<{ runId: string, warnings: object[] }>} The 202 answer.
   */
  async function createRun(body, opts = {}) {
    body = body || {};
    const user = opts.user;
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
    const owner = runOwnerOf(user);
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
    await audit(opts, 'run.create', { kind: 'run', id: runId }, { name: name ?? config?.name ?? null, ...(baseline ? { baseline } : {}), ...(opts.rerunOf ? { rerunOf: opts.rerunOf } : {}) });
    return { runId, warnings };
  }

  /**
   * POST /api/sim/runs/:runId/stop: 404 run-not-found, 403 forbidden, 409 run-archived; records run.stop.
   * @param {string} runId
   * @param {RunCallOptions} [opts]
   * @returns {Promise<any>} The controller's stop answer.
   */
  async function stopRun(runId, opts = {}) {
    const run = await controlledRun(runId, opts.user);
    requireNotArchived(run);
    touch(run._id);
    const out = await ctx.controller.stopRun(runId);
    await audit(opts, 'run.stop', { kind: 'run', id: run._id });
    return out;
  }

  /**
   * POST /api/sim/runs/:runId/rerun: a new run from the stored config of a finished run. Containers of a stopped run are
   * gone, so this is a new run with its own id and events. Secrets stay encrypted (encrypt passes them through); the
   * config goes through the same validation, quota and capacity checks as any new run.
   * 404 run-not-found, 403 forbidden, 409 run-archived, 409 run-active.
   * @param {string} runId
   * @param {RunCallOptions} [opts]
   * @returns {Promise<{ runId: string, warnings: object[] }>} The 202 answer.
   */
  async function rerunRun(runId, opts = {}) {
    const run = await controlledRun(runId, opts.user);
    requireNotArchived(run);
    if (!['stopped', 'failed'].includes(run.status)) {
      throw new HttpError(409, 'run-active', `Run ${run._id} is ${run.status}; only a finished run can run again`);
    }
    // The record of the CLI overlays is not part of the config schema: it goes back in as the overlay.
    const { overlay, ...config } = structuredClone(run.config);
    const out = await createRun({ config, overlay, name: run.name }, { ...opts, rerunOf: run._id });
    if (run.baseline && typeof ctx.store?.runs?.update === 'function') await ctx.store.runs.update(out.runId, { baseline: run.baseline });
    return out;
  }

  return { createRun, stopRun, rerunRun, canControl, controlledRun, requireNotArchived, touch, audit };
}
