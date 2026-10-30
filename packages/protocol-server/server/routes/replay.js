// Event replay route (docs/m4-contracts.md §S1).
import { Router } from 'express';
import { createReplay } from '../replay/index.js';

/**
 * Creates the replay router. Mounted at /api/sim/runs (before the runs router).
 * POST /:runId/events/:eventId/replay → 200 { eventId, replayOf, skippedHeaders } (owner/admin).
 * @param {object} ctx Application context (replay, store, bodies, ingest, auth).
 * @returns {import('express').Router}
 */
export function createReplayRouter(ctx) {
  const router = Router({ mergeParams: true });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  let own = null;
  const svc = () => ctx.replay || (own ??= createReplay(ctx));

  router.post('/:runId/events/:eventId/replay', wrap(async (req, res) => {
    const { runId, eventId } = req.params;
    res.json(await svc().replay(runId, eventId, { user: req.user }));
  }));

  return router;
}
