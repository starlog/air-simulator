// Live Target swap of one service (PRD FR-1.12b) (M3 §S6).
//
// Order (FR-1.12b):
//   1. validate (image exists + platform, metadata, plan compile) without touching the old Target;
//      a failure answers 404/409/422 and changes nothing;
//   2. service status `swapping` + control `{ type: 'swap.begin' }` to the service's proxy;
//   3. stop (and remove) the old Target;
//   4. save the new plan as revision +1 and send `plan.updated`;
//   5. create/start the new Target (files re-injected) - virtual -> real first creates the service network and
//      recreates the service's proxy with it (the proxy binds its interfaces only at start), waits for its ready
//      report and repeats swap.begin to it, all before plan.updated;
//   6. health -> `{ type: 'swap.end' }` -> status healthy.
// A failure after the stop rolls back to the previous image id and plan (saved as a new revision).
//
// The orchestration lives here (`runSwap`); the controller provides the Docker/runtime primitives (`ops`) and
// exposes `controller.swapService()`. `createSwap(ctx).swap()` is the entry point of the route.
import crypto from 'node:crypto';
import { HttpError } from '../errors.js';

/** Final swap statuses recorded in run.swaps (in-progress swaps carry 'running'). */
export const SWAP_STATUSES = ['running', 'done', 'failed', 'rolled-back'];

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Validates the swap target body: exactly `{ image: '<ref>' }` or `{ virtual: true }`.
 * @param {any} to
 * @returns {{ image: string } | { virtual: true }}
 * @throws {HttpError} 400 bad-request
 */
export function normalizeSwapTarget(to) {
  if (!isObj(to)) throw new HttpError(400, 'bad-request', 'body must be { image } or { virtual: true }');
  const hasImage = to.image !== undefined && to.image !== null && to.image !== '';
  const virtual = to.virtual === true;
  if (to.virtual !== undefined && to.virtual !== true && to.virtual !== false) {
    throw new HttpError(400, 'bad-request', '"virtual" must be true');
  }
  if (hasImage && virtual) throw new HttpError(400, 'bad-request', 'give either "image" or "virtual: true", not both');
  if (virtual) return { virtual: true };
  if (!hasImage) throw new HttpError(400, 'bad-request', 'body must be { image } or { virtual: true }');
  if (typeof to.image !== 'string' || !to.image.trim() || /\s/.test(to.image.trim())) {
    throw new HttpError(400, 'bad-request', '"image" must be an image reference');
  }
  return { image: to.image.trim() };
}

function errorInfo(err) {
  return {
    code: typeof err?.code === 'string' && err.code ? err.code : 'internal_error',
    message: err?.message || String(err),
    ...(err?.details ? { details: err.details } : {}),
  };
}

/** Per-run serialization of the run.swaps read-modify-write. */
const historyChains = new WeakMap(); // store -> Map(runId -> Promise)

function withRunLock(store, runId, fn) {
  let chains = historyChains.get(store);
  if (!chains) {
    chains = new Map();
    historyChains.set(store, chains);
  }
  const prev = chains.get(runId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const tail = next.catch(() => {});
  chains.set(runId, tail);
  tail.then(() => {
    if (chains.get(runId) === tail) chains.delete(runId);
  });
  return next;
}

/** Appends a swap record to run.swaps. */
async function pushSwap(store, runId, rec) {
  return withRunLock(store, runId, async () => {
    const run = await store.runs.get(runId);
    const swaps = Array.isArray(run?.swaps) ? run.swaps : [];
    await store.runs.update(runId, { swaps: [...swaps, rec] });
  });
}

/** Merges `patch` into the run.swaps entry `swapId`. */
async function patchSwap(store, runId, swapId, patch) {
  return withRunLock(store, runId, async () => {
    const run = await store.runs.get(runId);
    const swaps = Array.isArray(run?.swaps) ? run.swaps : [];
    const i = swaps.findIndex((s) => s?.swapId === swapId);
    if (i < 0) return;
    const next = swaps.slice();
    next[i] = { ...next[i], ...patch };
    await store.runs.update(runId, { swaps: next });
  });
}

/**
 * Runs a swap with the controller primitives.
 * @param {object} ops Controller primitives (see controller.js `swapOps`):
 *   { store, publish(runId, type, data), log,
 *     acquire(runId, serviceId) -> handle, release(handle), validate(handle, to) -> candidate,
 *     snapshot(handle) -> previous state, setStatus(handle, status, reason?, extra?), control(handle, command),
 *     removeTarget(handle), ensureServiceNetwork(handle), refreshProxy?(handle) -> recreated (boolean),
 *     applyPlan(handle, plan) -> revision,
 *     applyService(handle, state), startTarget(handle), targetHealth(handle) -> { state, ... },
 *     aborted(handle) -> boolean, finished(handle), replicas?(handle) -> number }
 * @param {{ runId: string, serviceId: string, to: object, actor?: object, swapId?: string }} req
 * @returns {Promise<{ swapId: string, done: Promise<object> }>} resolves once validation passed and the swap
 *   started; `done` resolves with the final run.swaps record (never rejects).
 * @throws {HttpError} validation failures (nothing changed), 422 swap-replicas-unsupported when the service runs
 *   more than one replica (M4 §S5).
 */
export async function runSwap(ops, { runId, serviceId, to, actor, swapId } = {}) {
  const target = normalizeSwapTarget(to);
  const id = swapId || `sw-${crypto.randomUUID()}`;
  const log = ops.log || {};
  const h = await ops.acquire(runId, serviceId);
  let candidate;
  let from;
  let record;
  try {
    // Replicas (M4 §S5): a service with more than one Target replica cannot be swapped.
    const replicas = typeof ops.replicas === 'function' ? Number(ops.replicas(h)) || 1 : 1;
    if (replicas > 1) {
      throw new HttpError(422, 'swap-replicas-unsupported', `service ${serviceId} runs ${replicas} replicas; swap supports single-replica services only`, {
        serviceId,
        replicas,
      });
    }
    // 1. Validation: nothing changes on failure.
    candidate = await ops.validate(h, target);
    from = ops.snapshot(h);
    record = {
      swapId: id,
      serviceId,
      from: { image: from.image?.ref ?? null, imageId: from.image?.id ?? null, planRevision: from.planRevision, virtual: from.virtual },
      to: {
        image: candidate.image?.ref ?? null,
        imageId: candidate.image?.id ?? null,
        planRevision: candidate.plan.revision,
        virtual: candidate.virtual,
      },
      actor: actor ?? null,
      startedAt: new Date(),
      finishedAt: null,
      status: 'running',
      ...(candidate.warnings?.length ? { warnings: candidate.warnings } : {}),
    };
    await pushSwap(ops.store, runId, record);
  } catch (err) {
    ops.release(h);
    throw err;
  }
  ops.publish(runId, 'swap', { serviceId, swapId: id, status: 'running' });

  const done = execute(ops, h, { runId, serviceId, swapId: id, candidate, from, record }).catch((err) => {
    log.error?.({ runId, serviceId, swapId: id, err: err?.message }, 'swap crashed');
    return { ...record, status: 'failed', error: errorInfo(err), finishedAt: new Date() };
  });
  return { swapId: id, done };
}

async function execute(ops, h, { runId, serviceId, swapId, candidate, from, record }) {
  const log = ops.log || {};
  const stage = { begun: false, stopped: false, planApplied: false, newTarget: false, proxyFailed: false };
  let outcome;
  try {
    // 2. swapping + swap.begin (the proxy answers bypass requests with 503 swapping).
    await ops.setStatus(h, 'swapping', `swap ${swapId}`);
    await ops.control(h, { type: 'swap.begin', swapId });
    stage.begun = true;
    abortCheck(ops, h);
    // 3. Stop the old Target.
    if (!from.virtual) {
      stage.stopped = true;
      await ops.removeTarget(h);
    }
    abortCheck(ops, h);
    // virtual -> real: service network + proxy connect before the Target exists.
    if (!candidate.virtual) {
      await ops.ensureServiceNetwork(h);
      // The proxy discovers its interfaces only at start: a proxy without the svc subnet is recreated with it and
      // must be ready (and swapping) before the new plan and Target. Real -> real keeps its proxy untouched.
      if (from.virtual && typeof ops.refreshProxy === 'function') {
        let recreated;
        try {
          recreated = await ops.refreshProxy(h);
        } catch (err) {
          stage.proxyFailed = !ops.aborted(h);
          throw err;
        }
        if (recreated) await ops.control(h, { type: 'swap.begin', swapId });
      }
    }
    // 4. New plan (revision +1) + plan.updated.
    stage.planApplied = true;
    stage.planRevision = await ops.applyPlan(h, candidate.plan);
    await ops.applyService(h, candidate);
    abortCheck(ops, h);
    // 5. New Target (files re-injected) + health.
    if (!candidate.virtual) {
      stage.newTarget = true;
      await ops.startTarget(h);
      const health = await ops.targetHealth(h);
      if (health.state === 'aborted') throw new HttpError(409, 'run-stopping', 'the run is stopping');
      if (health.state !== 'healthy') {
        throw new HttpError(504, 'swap-unhealthy', `the new Target of ${serviceId} is ${health.state}${health.exitCode !== undefined && health.exitCode !== null ? ` (exit code ${health.exitCode})` : ''}`, {
          serviceId,
          outcome: health.state,
        });
      }
    }
    // 6. swap.end + healthy.
    await ops.control(h, { type: 'swap.end', swapId });
    await ops.setStatus(h, 'healthy', `swapped ${swapId}`);
    outcome = { status: 'done' };
  } catch (err) {
    if (ops.aborted(h)) {
      outcome = { status: 'failed', error: errorInfo(err) };
    } else {
      log.warn?.({ runId, serviceId, swapId, err: err?.message, code: err?.code }, 'swap failed, rolling back');
      outcome = await rollback(ops, h, { swapId, from, stage, error: errorInfo(err) });
    }
  } finally {
    ops.release(h);
  }
  const to = { ...record.to, ...(stage.planRevision ? { planRevision: stage.planRevision } : {}) };
  const final = { ...record, ...outcome, to, finishedAt: new Date() };
  try {
    await patchSwap(ops.store, runId, swapId, {
      to,
      status: final.status,
      finishedAt: final.finishedAt,
      ...(final.error ? { error: final.error } : {}),
      ...(final.rollbackPlanRevision ? { rollbackPlanRevision: final.rollbackPlanRevision } : {}),
    });
  } catch (err) {
    log.warn?.({ runId, swapId, err: err?.message }, 'swap record update failed');
  }
  ops.publish(runId, 'swap', { serviceId, swapId, status: final.status, ...(final.error ? { error: final.error } : {}) });
  try {
    await ops.finished(h);
  } catch (err) {
    log.warn?.({ runId, swapId, err: err?.message }, 'run status recompute after swap failed');
  }
  return final;
}

function abortCheck(ops, h) {
  if (ops.aborted(h)) throw new HttpError(409, 'run-stopping', 'the run is stopping');
}

/** Restores the previous image id and plan (new revision with the old plan). */
async function rollback(ops, h, { swapId, from, stage, error }) {
  const out = { status: 'rolled-back', error };
  try {
    if (stage.newTarget) await ops.removeTarget(h);
    if (stage.planApplied) out.rollbackPlanRevision = await ops.applyPlan(h, from.plan, { rollback: true });
    if (stage.planApplied) await ops.applyService(h, from);
    // A proxy that was recreated but never became ready cannot be restored.
    let state = stage.proxyFailed ? 'proxy-failed' : 'healthy';
    if (!from.virtual && stage.stopped) {
      await ops.startTarget(h);
      const health = await ops.targetHealth(h);
      state = health.state;
    }
    if (stage.begun) await ops.control(h, { type: 'swap.end', swapId });
    if (state === 'healthy') {
      await ops.setStatus(h, 'healthy', `swap ${swapId} rolled back`);
    } else {
      out.status = 'failed';
      out.rollbackError = {
        code: 'rollback-unhealthy',
        message: state === 'proxy-failed' ? 'the service proxy is not ready after the rollback' : `the previous Target is ${state} after the rollback`,
      };
      await ops.setStatus(h, state === 'aborted' ? 'exited' : state, 'rollback-unhealthy');
    }
  } catch (err) {
    out.status = 'failed';
    out.rollbackError = errorInfo(err);
    try {
      if (stage.begun) await ops.control(h, { type: 'swap.end', swapId });
      await ops.setStatus(h, 'failed', `swap ${swapId} rollback failed: ${err?.message || err}`);
    } catch {
      // best effort
    }
  }
  if (out.rollbackError) out.error = { ...error, rollback: out.rollbackError };
  delete out.rollbackError;
  return out;
}

/**
 * Creates the swap service.
 * @param {object} ctx Application context (store, controller, images, ingest, hub, auth).
 * @returns {{
 *   swap: (runId: string, serviceId: string, to: { image: string } | { virtual: true }, opts?: { actor?: object }) =>
 *     Promise<{ swapId: string, done: Promise<object> }>
 * }}
 *   Resolves once validation passed and the swap started (route answers 202); progress via SSE `swap`.
 */
export function createSwap(ctx) {
  return {
    async swap(runId, serviceId, to, opts = {}) {
      const target = normalizeSwapTarget(to);
      if (typeof ctx.controller?.swapService !== 'function') {
        throw new HttpError(501, 'not-implemented', 'swap is not available (no run controller)');
      }
      return ctx.controller.swapService(runId, serviceId, target, { actor: opts.actor, swapId: opts.swapId });
    },
  };
}
