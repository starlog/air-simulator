// Run archives API (M3 §S12).
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { createArchives, isSafeRunId } from '../archives/index.js';
import { serviceTokenIdOf } from '../auth/service-tokens.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Creates the archives router. Mounted at /api/sim/archives.
 * GET / → { items } (all users; ?owner=me|all|<id>, ?limit=), GET /:runId (download, owner/admin),
 * POST /:runId/import → restores a read-only run (owner/admin; 409 run-exists; audit archive.import).
 * @param {object} ctx Application context (archives, auth).
 * @returns {import('express').Router}
 */
export function createArchivesRouter(ctx) {
  const router = Router({ mergeParams: true });
  let own = null;
  const archives = () => ctx.archives || (own ??= createArchives(ctx));
  const canControl = (user, run) => {
    if (typeof ctx.auth?.canControlRun === 'function') return ctx.auth.canControlRun(user, run);
    if (!user) return false;
    return user.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user.id);
  };

  /** Loads the archive entry and enforces owner/admin access (404 archive-not-found, 403 forbidden). */
  async function controlledArchive(req) {
    const { runId } = req.params;
    if (!isSafeRunId(runId)) throw new HttpError(404, 'archive-not-found', `no archive for run ${runId}`);
    const entry = await archives().get(runId);
    if (!entry) throw new HttpError(404, 'archive-not-found', `no archive for run ${runId}`);
    if (entry.owner?.kind === 'service') await ctx.serviceTokens?.ready?.();
    if (!canControl(req.user, { owner: entry.owner })) {
      throw new HttpError(403, 'forbidden', `you cannot access the archive of run ${runId}`);
    }
    return entry;
  }

  router.get('/', wrap(async (req, res) => {
    const ownerParam = req.query.owner !== undefined && req.query.owner !== '' ? String(req.query.owner) : 'all';
    let owner;
    if (ownerParam === 'me') owner = serviceTokenIdOf(req.user) ?? req.user?.id;
    else if (ownerParam !== 'all') owner = ownerParam;
    const out = await archives().list({ ...(owner !== undefined ? { owner } : {}), limit: req.query.limit });
    res.json({ items: out.items ?? [] });
  }));

  router.get('/:runId', wrap(async (req, res) => {
    await controlledArchive(req);
    const file = await archives().open(req.params.runId);
    res.status(200);
    res.setHeader('Content-Type', file.contentType || 'application/octet-stream');
    res.setHeader('Content-Length', String(file.size));
    res.setHeader('Content-Disposition', `attachment; filename="${String(file.filename).replace(/[^A-Za-z0-9._-]/g, '_')}"`);
    await new Promise((resolve) => {
      file.stream.on('error', (err) => {
        ctx.log?.warn?.({ err: err?.message, runId: req.params.runId }, 'archive download failed');
        res.destroy(err);
        resolve();
      });
      res.on('close', () => {
        file.stream.destroy();
        resolve();
      });
      file.stream.pipe(res);
    });
  }));

  router.post('/:runId/import', wrap(async (req, res) => {
    await controlledArchive(req);
    const out = await archives().importArchive(req.params.runId, req.user ?? null);
    try {
      await ctx.auth?.audit?.(req, 'archive.import', { kind: 'run', id: req.params.runId }, {
        events: out.events ?? null,
        metrics: out.metrics ?? null,
        reports: out.reports ?? null,
        bodies: out.bodies ?? null,
      });
    } catch {
      // audit failures never fail the request
    }
    res.json(out);
  }));

  return router;
}
