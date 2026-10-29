// Traffic event queries for a run.
import { Router } from 'express';
import { createGzip } from 'node:zlib';
import { once } from 'node:events';
import { createQuery, toHarEntry, EXPORT_MAX_EVENTS } from '../query/index.js';
import { HttpError } from '../errors.js';

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Creates the events router. Mounted at /api/sim/runs; defines routes under /:runId/events.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createEventsRouter(ctx) {
  const router = Router({ mergeParams: true });
  const query = ctx.query || createQuery(ctx);

  async function requireRun(runId) {
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'not_found', `run not found: ${runId}`);
    return run;
  }

  router.get('/:runId/events', wrap(async (req, res) => {
    await requireRun(req.params.runId);
    res.json(await query.listEvents(req.params.runId, req.query));
  }));

  router.get('/:runId/events/search', wrap(async (req, res) => {
    await requireRun(req.params.runId);
    res.json(await query.searchEvents(req.params.runId, req.query));
  }));

  router.get('/:runId/events/export', wrap(async (req, res) => {
    const { runId } = req.params;
    await requireRun(runId);
    const format = String(req.query.format || 'ndjson');
    if (format !== 'ndjson' && format !== 'har') throw new HttpError(400, 'bad_request', 'invalid format');
    let params = req.query;
    if (format === 'har') {
      // HAR holds HTTP exchanges only: keep the requested kinds (a comma list) that HAR can represent.
      if (req.query.kind) {
        const wanted = String(req.query.kind).split(',').map((s) => s.trim()).filter(Boolean);
        const keep = wanted.filter((k) => query.harKinds.includes(k));
        params = { ...req.query, kind: keep.length ? keep.join(',') : '__none__' };
      }
    }
    const extra = format === 'har' && !req.query.kind ? () => ({ kind: { $in: query.harKinds } }) : null;
    const events = query.iterateEvents(runId, params, EXPORT_MAX_EVENTS, extra);
    // NDJSON: `fullBodies=true` adds `fullBody: { request|response: base64 }` (§S1). HAR always uses the
    // full stored body text when one exists.
    const fullBodies = format === 'har' || String(req.query.fullBodies) === 'true';
    const attach = fullBodies && typeof query.withFullBodies === 'function' ? query.withFullBodies : null;

    let out = res;
    let gzip = null;
    if (format === 'ndjson') {
      res.setHeader('Content-Type', 'application/x-ndjson');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Disposition', `attachment; filename="air-${runId}.ndjson.gz"`);
      gzip = createGzip();
      gzip.pipe(res);
      out = gzip;
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Disposition', `attachment; filename="air-${runId}.har"`);
    }
    let closed = false;
    res.on('close', () => {
      closed = true;
    });
    const write = async (chunk) => {
      if (!out.write(chunk)) await once(out, 'drain');
    };
    try {
      if (format === 'har') {
        await write('{"log":{"version":"1.2","creator":{"name":"air-simulator","version":"1"},"entries":[');
      }
      let first = true;
      for await (const raw of events) {
        if (closed) break;
        const e = attach ? await attach(raw) : raw;
        if (format === 'ndjson') await write(`${JSON.stringify(e)}\n`);
        else {
          await write(`${first ? '' : ','}${JSON.stringify(toHarEntry(e))}`);
          first = false;
        }
      }
      if (format === 'har') await write(']}}');
    } catch (err) {
      out.destroy(err);
      return;
    }
    out.end();
  }));

  router.get('/:runId/events/:eventId', wrap(async (req, res) => {
    const e = await query.getEvent(req.params.runId, req.params.eventId);
    if (!e) throw new HttpError(404, 'not_found', 'event not found');
    res.json(e);
  }));

  return router;
}
