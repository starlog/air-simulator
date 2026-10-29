// Readiness matrix API (M3 §S8).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const str = (v) => (typeof v === 'string' ? v : undefined);

/**
 * Creates the readiness router. Mounted at /api/sim/readiness.
 * GET /?baseline=&protocol=&version= → { protocol, baseline, operations, modules, cells, progress, remaining }.
 * @param {object} ctx Application context (readiness).
 * @returns {import('express').Router}
 */
export function createReadinessRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/', wrap(async (req, res) => {
    if (!ctx.readiness?.query) throw new HttpError(501, 'not-implemented', 'readiness is not available');
    const q = req.query || {};
    res.json(await ctx.readiness.query({ baseline: str(q.baseline), protocol: str(q.protocol), version: str(q.version) }));
  }));
  return router;
}
