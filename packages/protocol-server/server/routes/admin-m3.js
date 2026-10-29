// Admin capacity and service token API (M3 §S9).
import { Router } from 'express';
import { HttpError } from '../errors.js';

/**
 * Creates the M3 admin router. Mounted at /api/sim/admin. Admin only.
 * GET /capacity, GET /service-tokens, POST /service-tokens (raw token returned once), DELETE /service-tokens/:id.
 * Without the backing service (ctx.capacity / ctx.serviceTokens) the routes answer 501 not-implemented.
 * @param {object} ctx Application context (auth, capacity, serviceTokens).
 * @returns {import('express').Router}
 */
export function createAdminM3Router(ctx) {
  const router = Router({ mergeParams: true });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  // Falls back to a role check when no auth service is wired (fail closed).
  const requireAdmin = (req, res, next) => {
    if (typeof ctx.auth?.requireAdmin === 'function') return ctx.auth.requireAdmin(req, res, next);
    if (req.user?.role === 'admin') return next();
    return next(new HttpError(403, 'forbidden', 'admin role required'));
  };
  const audit = async (req, action, target, detail) => {
    try {
      await ctx.auth?.audit?.(req, action, target, detail);
    } catch {
      // audit failures never fail the request
    }
  };
  const service = (name, fn) => {
    const svc = ctx[name];
    if (typeof svc?.[fn] !== 'function') throw new HttpError(501, 'not-implemented', 'this admin endpoint is not implemented yet');
    return svc;
  };

  router.get('/capacity', requireAdmin, wrap(async (req, res) => {
    res.json(await service('capacity', 'summary').summary());
  }));

  router.get('/service-tokens', requireAdmin, wrap(async (req, res) => {
    res.json(await service('serviceTokens', 'list').list());
  }));

  router.post('/service-tokens', requireAdmin, wrap(async (req, res) => {
    const svc = service('serviceTokens', 'create');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const created = await svc.create({ name: body.name, maintainers: body.maintainers }, req.user);
    await audit(req, 'service-token.create', { kind: 'service-token', id: created.id }, { name: created.name, maintainers: created.maintainers });
    res.set('Cache-Control', 'no-store');
    res.status(201).json(created);
  }));

  router.delete('/service-tokens/:id', requireAdmin, wrap(async (req, res) => {
    await service('serviceTokens', 'revoke').revoke(req.params.id, req.user);
    await audit(req, 'service-token.revoke', { kind: 'service-token', id: req.params.id });
    res.status(204).end();
  }));

  return router;
}
