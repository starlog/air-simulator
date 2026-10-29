// Compat registry API (M3 §S4, AC-P1-2).
import { Router } from 'express';
import { HttpError } from '../errors.js';

/**
 * Creates the compat router. Mounted at /api/sim/compat (behind the auth middleware).
 * GET / (?serverName=&protocol=) → { items }, POST / → 201 { rule, warnings }, PUT /:id → { rule, warnings },
 * DELETE /:id → 204. Every authenticated user may read and create; PUT/DELETE are for admins, or members for rules
 * they created (checked by ctx.compat). Writes are audited as compat.create|update|delete.
 * @param {object} ctx Application context (compat, auth).
 * @returns {import('express').Router}
 */
export function createCompatRouter(ctx) {
  const router = Router({ mergeParams: true });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const service = (fn) => {
    const svc = ctx.compat;
    if (typeof svc?.[fn] !== 'function') throw new HttpError(501, 'not-implemented', 'compat registry is not available');
    return svc;
  };
  const requireUser = (req) => {
    if (!req.user) throw new HttpError(401, 'unauthorized', 'authentication required');
  };
  const audit = async (req, action, id, detail) => {
    try {
      await ctx.auth?.audit?.(req, action, { kind: 'compat-rule', id }, detail);
    } catch {
      // audit failures never fail the request
    }
  };
  const summary = (rule) => ({
    serverName: rule.serverName,
    releaseRange: rule.releaseRange,
    protocol: rule.protocol,
    protocolVersion: rule.protocolVersion,
    ...(rule.note !== undefined && { note: rule.note }),
  });
  const body = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null);

  router.get('/', wrap(async (req, res) => {
    requireUser(req);
    const q = req.query || {};
    const filter = {
      ...(typeof q.serverName === 'string' && q.serverName && { serverName: q.serverName }),
      ...(typeof q.protocol === 'string' && q.protocol && { protocol: q.protocol }),
    };
    res.json(await service('list').list(filter));
  }));

  router.post('/', wrap(async (req, res) => {
    requireUser(req);
    const out = await service('create').create(body(req), req.user);
    await audit(req, 'compat.create', out.rule._id, { ...summary(out.rule), warnings: out.warnings });
    res.status(201).json(out);
  }));

  router.put('/:id', wrap(async (req, res) => {
    requireUser(req);
    const out = await service('update').update(req.params.id, body(req), req.user);
    await audit(req, 'compat.update', out.rule._id, { ...summary(out.rule), warnings: out.warnings });
    res.json(out);
  }));

  router.delete('/:id', wrap(async (req, res) => {
    requireUser(req);
    const removed = await service('remove').remove(req.params.id, req.user);
    await audit(req, 'compat.delete', req.params.id, removed ? summary(removed) : undefined);
    res.status(204).end();
  }));

  return router;
}
