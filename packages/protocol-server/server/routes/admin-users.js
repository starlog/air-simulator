// admin users and audit (stub: answers 501 until implemented).
import { Router } from 'express';

/**
 * Creates the admin users and audit router. Mounted at /api/sim/admin.
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createAdminUsersRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.use((req, res) => {
    res.status(501).json({ error: 'not implemented', code: 'not-implemented' });
  });
  return router;
}
