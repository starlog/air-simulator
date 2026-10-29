// Ingest API used by air-proxy instances (events, heartbeats, plan fetch, control channel).
import express, { Router } from 'express';
import { HttpError } from '../errors.js';
import { createIngest } from '../ingest/index.js';

const MAX_BODY = '10mb';

/**
 * Creates the ingest router. Mounted at /ingest/v1 on the ingest listener.
 * @param {object} ctx Application context (config, store, hub, ingest, ...). ctx.ingest is created when missing.
 * @returns {import('express').Router}
 */
export function createIngestRouter(ctx) {
  const router = Router({ mergeParams: true });
  if (!ctx.ingest && ctx.store) ctx.ingest = createIngest(ctx);
  const ingest = ctx.ingest;
  const json = express.json({ limit: MAX_BODY });
  // NDJSON body: express.raw inflates Content-Encoding gzip and enforces the size limit.
  const raw = express.raw({ type: () => true, limit: MAX_BODY });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  router.use(wrap((req, res, next) => ingest.auth(req, res, next)));

  router.get('/plans/:serviceId', wrap(async (req, res) => {
    const { runId, serviceId } = req.proxy;
    if (req.params.serviceId !== serviceId) throw new HttpError(403, 'forbidden', 'token is scoped to another service');
    const plan = await ctx.store.plans.latest(runId, serviceId);
    if (!plan) throw new HttpError(404, 'not_found', 'no plan for service');
    const etag = `"${plan.revision}"`;
    res.set('ETag', etag);
    const inm = String(req.headers['if-none-match'] || '').replace(/^W\//, '');
    if (inm === etag || inm === String(plan.revision)) {
      res.status(304).end();
      return;
    }
    res.json(plan);
  }));

  router.get('/control', (req, res) => ingest.attachControl(req, res));
  router.post('/control/ack', json, wrap(async (req, res) => {
    res.json(await ingest.handleAck(req.proxy, req.body));
  }));
  router.post('/proxy/ready', json, wrap(async (req, res) => {
    res.json(await ingest.handleReady(req.proxy, req.body));
  }));
  router.post('/events', raw, wrap(async (req, res) => {
    const text = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    res.json(await ingest.ingestEvents(req.proxy, text));
  }));
  router.post('/heartbeat', json, wrap(async (req, res) => {
    res.json(await ingest.ingestHeartbeat(req.proxy, req.body));
  }));
  router.post('/probe/meta', json, wrap(async (req, res) => {
    res.json(await ingest.storeProbeMeta(req.proxy, req.body));
  }));

  return router;
}
