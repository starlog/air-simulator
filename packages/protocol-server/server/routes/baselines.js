// baselines (stub: answers 501 until implemented).
import { Router } from 'express';

/**
 * Creates the baselines router. Mounted at /api/sim/baselines.
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createBaselinesRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.use((req, res) => {
    res.status(501).json({ error: 'not implemented', code: 'not-implemented' });
  });
  return router;
}
