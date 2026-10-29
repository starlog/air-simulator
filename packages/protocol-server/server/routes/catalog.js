// Protocol catalog (read from Protocol Designer).
import { Router } from 'express';
import { HttpError } from '../errors.js';

/**
 * Creates the catalog router. Mounted at /api/sim/catalog.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createCatalogRouter(ctx) {
  const router = Router({ mergeParams: true });
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

  router.get('/protocols', wrap(async (req, res) => {
    res.json(await ctx.catalog.listProtocols());
  }));

  router.get('/protocols/:ref/versions', wrap(async (req, res) => {
    res.json(await ctx.catalog.listVersions(req.params.ref));
  }));

  router.get('/protocols/:ref/versions/:version', wrap(async (req, res) => {
    res.json(await ctx.catalog.getVersion(req.params.ref, req.params.version));
  }));

  router.get('/protocols/:ref/diff', wrap(async (req, res) => {
    const { from, to } = req.query;
    if (!from || !to) throw new HttpError(400, 'bad-request', 'Query parameters "from" and "to" are required');
    res.json(await ctx.catalog.diff(req.params.ref, String(from), String(to)));
  }));

  return router;
}
