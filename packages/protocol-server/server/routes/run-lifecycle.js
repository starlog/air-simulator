// Run lifecycle routes: TTL extension (POST /:id/extend).
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { MAX_RUN_TTL_MS, runTtlMs } from '../runs/lifecycle.js';

const EXTENDABLE = new Set(['pending', 'preparing', 'starting', 'running', 'degraded']);
const UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000 };

/** Parses a duration (ms number or '500ms'/'30s'/'15m'/'24h'); null when invalid. */
export function parseDuration(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/^\d+$/.test(s)) return Number(s) > 0 ? Number(s) : null;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(s);
  if (!m) return null;
  const ms = Math.round(Number(m[1]) * UNITS[m[2]]);
  return ms > 0 ? ms : null;
}

const toMs = (v) => {
  if (v === undefined || v === null) return null;
  const n = v instanceof Date ? v.getTime() : new Date(v).getTime();
  return Number.isFinite(n) ? n : null;
};

/**
 * Creates the run lifecycle router. Mounted at /api/sim/runs before the other runs routers,
 * so it must only define its own routes (POST /:id/extend).
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createRunLifecycleRouter(ctx) {
  const router = Router({ mergeParams: true });

  router.post('/:id/extend', async (req, res, next) => {
    try {
      const runId = req.params.id;
      const run = await ctx.store?.runs?.get(runId);
      if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
      if (!ctx.auth?.canControlRun?.(req.user, run)) {
        throw new HttpError(403, 'forbidden', `You cannot control run ${runId}`);
      }
      if (!EXTENDABLE.has(run.status)) {
        throw new HttpError(409, 'run-not-active', `Run ${runId} is ${run.status}`);
      }
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      let ttl;
      if (body.ttl === undefined || body.ttl === null || body.ttl === '') {
        ttl = runTtlMs(run);
      } else {
        ttl = parseDuration(body.ttl);
        if (ttl === null) {
          throw new HttpError(400, 'bad-request', `invalid ttl "${body.ttl}" (expected e.g. "30m", "2h" or milliseconds)`);
        }
      }
      const now = Date.now();
      const cap = now + MAX_RUN_TTL_MS;
      // Extending never shortens the current lifetime, and never goes beyond now + 24h.
      const current = toMs(run.expiresAt) ?? 0;
      const expiresAtMs = Math.min(Math.max(now + ttl, current), cap);
      const expiresAt = new Date(expiresAtMs);
      await ctx.store.runs.update(runId, { expiresAt });
      // Extending is an owner action: it counts as activity.
      try {
        ctx.lifecycle?.touch?.(runId, now);
      } catch {
        // best effort
      }
      await ctx.auth?.audit?.(req, 'run.extend', { kind: 'run', id: runId }, {
        ttl,
        previousExpiresAt: run.expiresAt ? new Date(toMs(run.expiresAt)).toISOString() : null,
        expiresAt: expiresAt.toISOString(),
      });
      try {
        ctx.hub?.publish?.(runId, 'run.status', { runId, status: run.status, expiresAt: expiresAt.toISOString() });
      } catch {
        // best effort
      }
      res.json({ runId, expiresAt: expiresAt.toISOString() });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
