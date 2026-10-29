// Full body download of an event (M3 §S1).
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { BODY_PARTS, createBodies } from '../bodies/index.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Filename-safe version of an id for content-disposition. */
const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_');

/**
 * Creates the bodies router. Mounted at /api/sim/runs (before the runs router).
 * GET /:runId/events/:eventId/body/:part streams the stored bytes (content-disposition attachment;
 * 404 not_found for an unknown run, 404 body-not-found when no body is stored, 400 invalid-part).
 * @param {object} ctx Application context (store, bodies).
 * @returns {import('express').Router}
 */
export function createBodiesRouter(ctx) {
  const router = Router({ mergeParams: true });
  let own = null;
  const bodies = () => ctx.bodies || (own ??= createBodies(ctx));

  router.get('/:runId/events/:eventId/body/:part', wrap(async (req, res) => {
    const { runId, eventId, part } = req.params;
    if (!BODY_PARTS.includes(part)) {
      throw new HttpError(400, 'invalid-part', `part must be one of ${BODY_PARTS.join(', ')}`);
    }
    const run = await ctx.store?.runs?.get?.(runId);
    if (!run) throw new HttpError(404, 'not_found', `run not found: ${runId}`);
    const body = await bodies().open(runId, eventId, part);
    res.status(200);
    res.setHeader('Content-Type', body.contentType);
    res.setHeader('Content-Length', String(body.size));
    res.setHeader('Content-Disposition', `attachment; filename="${safeName(eventId)}.${part}"`);
    if (body.sha256) res.setHeader('X-Air-Sha256', body.sha256);
    if (body.chunks) res.setHeader('X-Air-Chunks', Buffer.from(JSON.stringify(body.chunks)).toString('base64'));
    await new Promise((resolve) => {
      body.stream.on('error', (err) => {
        ctx.log?.warn?.({ err: err?.message, runId, eventId, part }, 'body download failed');
        res.destroy(err);
        resolve();
      });
      res.on('close', () => {
        body.stream.destroy();
        resolve();
      });
      body.stream.pipe(res);
    });
  }));

  return router;
}
