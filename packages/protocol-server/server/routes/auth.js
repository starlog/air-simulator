// OIDC login/callback/logout (stub: answers 501 until implemented).
import { Router } from 'express';

/**
 * Creates the OIDC login/callback/logout router. Mounted at /api/sim/auth.
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createAuthRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.use((req, res) => {
    res.status(501).json({ error: 'not implemented', code: 'not-implemented' });
  });
  return router;
}
