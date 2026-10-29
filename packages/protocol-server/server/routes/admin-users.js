// admin users and audit.
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { countActiveRunsByOwner } from './me.js';

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
}

function toItem(u, activeRuns) {
  return {
    id: u._id, email: u.email, name: u.name, role: u.role, quota: u.quota ?? {},
    createdAt: u.createdAt, lastLoginAt: u.lastLoginAt ?? null, activeRuns,
  };
}

/**
 * Creates the admin users and audit router. Mounted at /api/sim/admin.
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createAdminUsersRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.use(ctx.auth.requireAdmin);

  router.get('/users', wrap(async (req, res) => {
    const [users, counts] = await Promise.all([ctx.team.users.list(), countActiveRunsByOwner(ctx)]);
    res.json({ items: users.map((u) => toItem(u, counts.get(u._id) || 0)) });
  }));

  router.put('/users/:id', wrap(async (req, res) => {
    const body = req.body || {};
    const patch = {};
    if (body.role !== undefined) {
      if (body.role !== 'admin' && body.role !== 'member') throw new HttpError(400, 'bad_request', "role must be 'admin' or 'member'");
      patch.role = body.role;
    }
    if (body.quota !== undefined) {
      if (!body.quota || typeof body.quota !== 'object' || Array.isArray(body.quota)) throw new HttpError(400, 'bad_request', 'quota must be an object');
      const q = {};
      if (body.quota.maxRuns !== undefined) {
        if (!Number.isInteger(body.quota.maxRuns) || body.quota.maxRuns < 0) throw new HttpError(400, 'bad_request', 'quota.maxRuns must be an integer >= 0');
        q.maxRuns = body.quota.maxRuns;
      }
      patch.quota = q;
    }
    const user = await ctx.team.users.update(req.params.id, patch);
    if (!user) throw new HttpError(404, 'not_found', 'user not found');
    await ctx.auth.audit(req, 'user.update', { kind: 'user', id: user._id }, patch);
    const counts = await countActiveRunsByOwner(ctx);
    res.json(toItem(user, counts.get(user._id) || 0));
  }));

  router.get('/audit', wrap(async (req, res) => {
    const { actor, action, from, to, limit } = req.query;
    const opts = {};
    if (actor) opts.actor = String(actor);
    if (action) opts.action = String(action);
    for (const [k, v] of [['from', from], ['to', to]]) {
      if (!v) continue;
      if (Number.isNaN(new Date(v).getTime())) throw new HttpError(400, 'bad_request', `${k} must be a date`);
      opts[k] = new Date(v);
    }
    if (limit !== undefined) {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1) throw new HttpError(400, 'bad_request', 'limit must be a positive integer');
      opts.limit = n;
    }
    res.json({ items: await ctx.team.audit.list(opts) });
  }));

  return router;
}
