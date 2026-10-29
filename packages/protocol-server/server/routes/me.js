// current user, quota and personal API tokens.
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { activeRunCount, maxRunsFor } from '../runs/quota.js';

const ACTIVE = ['pending', 'preparing', 'starting', 'running', 'degraded', 'stopping'];
const DAY_MS = 86400000;

/**
 * Counts the runs of every owner that count against the quota: active runs plus failed or
 * stopped runs whose cleanup is 'skipped'.
 * @param {object} ctx Application context.
 * @returns {Promise<Map<string, number>>} owner id -> count.
 */
export async function countActiveRunsByOwner(ctx) {
  const counts = new Map();
  const runs = ctx.store?.runs;
  if (!runs?.list) return counts;
  const { items } = await runs.list({ status: [...ACTIVE, 'failed', 'stopped'], limit: 1000 });
  for (const r of items || []) {
    const active = ACTIVE.includes(r.status) || r.cleanup === 'skipped';
    const id = r.owner?.id;
    if (!active || id === undefined || id === null) continue;
    counts.set(id, (counts.get(id) || 0) + 1);
  }
  return counts;
}

function normalizeArch(a) {
  const s = String(a || '').toLowerCase();
  if (s === 'x86_64' || s === 'amd64') return 'amd64';
  if (s === 'aarch64' || s === 'arm64') return 'arm64';
  return s;
}

async function serverPlatform(ctx) {
  if (ctx.config?.serverPlatform) return ctx.config.serverPlatform;
  try {
    const info = await ctx.docker?.info?.();
    if (!info) return null;
    const os = /windows/i.test(String(info.os)) ? 'windows' : 'linux';
    const arch = normalizeArch(info.arch);
    return arch ? `${os}/${arch}` : null;
  } catch {
    return null;
  }
}

function wrap(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
}

/**
 * Creates the current user and personal API tokens router. Mounted at /api/sim/me.
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createMeRouter(ctx) {
  const router = Router({ mergeParams: true });

  router.get('/', wrap(async (req, res) => {
    const u = req.user;
    // Same numbers the quota check enforces (runs/quota.js).
    res.json({
      user: { id: u.id, email: u.email, name: u.name, role: u.role },
      quota: { maxRuns: await maxRunsFor(ctx, u), activeRuns: await activeRunCount(ctx, u.id) },
      server: { authMode: ctx.config?.authMode ?? 'none', platform: await serverPlatform(ctx) },
    });
  }));

  router.get('/tokens', wrap(async (req, res) => {
    const docs = await ctx.team.tokens.listByUser(req.user.id);
    res.json({
      items: docs.map((t) => ({
        id: t._id, name: t.name, createdAt: t.createdAt, expiresAt: t.expiresAt,
        lastUsedAt: t.lastUsedAt ?? null, revokedAt: t.revokedAt ?? null,
      })),
    });
  }));

  router.post('/tokens', wrap(async (req, res) => {
    const { name, expiresInDays } = req.body || {};
    if (typeof name !== 'string' || !name.trim()) throw new HttpError(400, 'bad_request', 'name is required');
    let days = 90;
    if (expiresInDays !== undefined && expiresInDays !== null) {
      if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > 365) {
        throw new HttpError(400, 'bad_request', 'expiresInDays must be an integer between 1 and 365');
      }
      days = expiresInDays;
    }
    const expiresAt = new Date(Date.now() + days * DAY_MS);
    const { doc, token } = await ctx.team.tokens.create({ userId: req.user.id, name: name.trim(), expiresAt });
    await ctx.auth.audit(req, 'token.create', { kind: 'token', id: doc._id }, { name: doc.name, expiresAt });
    res.status(201).json({ id: doc._id, name: doc.name, token, expiresAt: doc.expiresAt });
  }));

  router.delete('/tokens/:id', wrap(async (req, res) => {
    const ok = await ctx.team.tokens.revoke(req.params.id, req.user.id);
    if (!ok) throw new HttpError(404, 'not_found', 'token not found');
    await ctx.auth.audit(req, 'token.revoke', { kind: 'token', id: req.params.id });
    res.status(204).end();
  }));

  return router;
}
