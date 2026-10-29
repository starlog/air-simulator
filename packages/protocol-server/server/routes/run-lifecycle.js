// Run lifecycle routes (TTL extension) (stub: answers 501 until implemented).
import { Router } from 'express';

/**
 * Creates the run lifecycle router. Mounted at /api/sim/runs before the other runs routers,
 * so it must only define its own routes (POST /:id/extend).
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createRunLifecycleRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.post('/:id/extend', (req, res) => {
    res.status(501).json({ error: 'not implemented', code: 'not-implemented' });
  });
  return router;
}
