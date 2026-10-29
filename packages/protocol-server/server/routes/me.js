// current user and personal API tokens (stub: answers 501 until implemented).
import { Router } from 'express';

/**
 * Creates the current user and personal API tokens router. Mounted at /api/sim/me.
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createMeRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.use((req, res) => {
    res.status(501).json({ error: 'not implemented', code: 'not-implemented' });
  });
  return router;
}
