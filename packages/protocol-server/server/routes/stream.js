// Server-sent event stream for a run.
import { Router } from 'express';
import { createHub } from '../stream/hub.js';

/**
 * Creates the stream router. Mounted at /api/sim/runs; defines routes under /:runId/stream.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createStreamRouter(ctx) {
  const router = Router({ mergeParams: true });
  const hub = ctx.hub ?? (ctx.hub = createHub());

  router.get('/:runId/stream', async (req, res, next) => {
    const { runId } = req.params;
    try {
      let run = null;
      let services = [];
      if (runId !== '*') {
        run = typeof ctx.controller?.getRun === 'function'
          ? await ctx.controller.getRun(runId)
          : await ctx.store?.runs?.get(runId);
        services = (await ctx.store?.services?.listByRun?.(runId)) ?? [];
      }
      res.status(200).set({
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders?.();
      res.write(`event: snapshot\ndata: ${JSON.stringify({ run, services })}\n\n`);
      hub.subscribe(runId, res, { lastEventId: req.get?.('Last-Event-ID') || req.headers?.['last-event-id'] || undefined });
    } catch (err) {
      if (res.headersSent) res.end();
      else next(err);
    }
  });

  return router;
}
