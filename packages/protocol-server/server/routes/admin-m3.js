// Admin capacity and service token API (M3 §S9). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'this admin endpoint is not implemented yet'));

/**
 * Creates the M3 admin router. Mounted at /api/sim/admin. Admin only.
 * GET /capacity, GET /service-tokens, POST /service-tokens (raw token returned once), DELETE /service-tokens/:id.
 * @param {object} ctx Application context (auth, capacity, serviceTokens).
 * @returns {import('express').Router}
 */
export function createAdminM3Router(ctx) {
  const router = Router({ mergeParams: true });
  // Falls back to a role check when no auth service is wired (fail closed).
  const requireAdmin = (req, res, next) => {
    if (typeof ctx.auth?.requireAdmin === 'function') return ctx.auth.requireAdmin(req, res, next);
    if (req.user?.role === 'admin') return next();
    return next(new HttpError(403, 'forbidden', 'admin role required'));
  };
  router.get('/capacity', requireAdmin, notImplemented);
  router.get('/service-tokens', requireAdmin, notImplemented);
  router.post('/service-tokens', requireAdmin, notImplemented);
  router.delete('/service-tokens/:id', requireAdmin, notImplemented);
  return router;
}
