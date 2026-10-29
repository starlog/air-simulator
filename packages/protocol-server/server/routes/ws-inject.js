// WS frame injection into an open connection (M3 §S19, §X8).
import { Router } from 'express';
import { HttpError } from '../errors.js';

/**
 * Creates the WS inject router. Mounted at /api/sim/runs (before the runs router).
 * POST /:runId/services/:serviceId/ws/:connectionId/inject { message, payload? } (owner/admin)
 * → control ws.inject → 200 { eventId } / 404.
 * @param {object} ctx Application context (store, ingest, auth).
 * @returns {import('express').Router}
 */
export function createWsInjectRouter(ctx) {
  const router = Router({ mergeParams: true });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);
  const canControl = (user, run) => {
    if (typeof ctx.auth?.canControlRun === 'function') return ctx.auth.canControlRun(user, run);
    if (!user) return false;
    return user.role === 'admin' || (run?.owner?.id !== undefined && run.owner.id === user.id);
  };

  router.post('/:runId/services/:serviceId/ws/:connectionId/inject', wrap(async (req, res) => {
    const { runId, serviceId, connectionId } = req.params;
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (typeof body.message !== 'string' || !body.message.trim()) {
      throw new HttpError(400, 'invalid_request', 'message is required ("<channel> › <message>")');
    }
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    if (run.owner?.kind === 'service') await ctx.serviceTokens?.ready?.();
    if (!canControl(req.user, run)) throw new HttpError(403, 'forbidden', `you cannot control run ${runId}`);
    const svc = await ctx.store.services.get(runId, serviceId);
    if (!svc) throw new HttpError(404, 'service-not-found', `Service ${serviceId} not found in run ${runId}`);
    const command = { type: 'ws.inject', connectionId, message: body.message };
    if (body.payload !== undefined) command.payload = body.payload;
    let result;
    try {
      result = await ctx.ingest.control.send(runId, serviceId, command);
    } catch (err) {
      const text = String(err?.message || '');
      if (text === 'connection-not-found' || text === 'message-not-found') throw new HttpError(404, text, `ws.inject: ${text}`);
      if (text === 'message-not-server-direction') throw new HttpError(400, text, `ws.inject: ${text}`);
      if (text.startsWith('control channel not connected')) throw new HttpError(404, 'proxy-not-connected', text);
      if (text.startsWith('control command timed out')) throw new HttpError(504, 'control-timeout', text);
      throw new HttpError(502, 'inject-failed', text || 'ws.inject failed');
    }
    res.json({ eventId: result?.eventId ?? null });
  }));

  return router;
}
