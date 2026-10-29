// Health endpoint.
import fs from 'node:fs';
import { Router } from 'express';

let cachedVersion;
function readVersion() {
  if (cachedVersion === undefined) {
    try {
      const url = new URL('../../package.json', import.meta.url);
      cachedVersion = JSON.parse(fs.readFileSync(url, 'utf8')).version || 'unknown';
    } catch {
      cachedVersion = 'unknown';
    }
  }
  return cachedVersion;
}

/**
 * Creates the health router. Mounted at /api/sim/health.
 * @param {object} ctx Application context (config, store, catalog, controller, ...).
 * @returns {import('express').Router}
 */
export function createHealthRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/', async (req, res) => {
    let mongo = 'error';
    try {
      await ctx.db.command({ ping: 1 });
      mongo = 'ok';
    } catch {
      mongo = 'error';
    }
    let docker = 'unknown';
    if (typeof ctx.docker?.ping === 'function') {
      try {
        await ctx.docker.ping();
        docker = 'ok';
      } catch {
        docker = 'error';
      }
    }
    res.json({
      ok: mongo === 'ok',
      version: readVersion(),
      mongo,
      docker,
      authMode: ctx.config?.authMode,
      time: new Date().toISOString(),
    });
  });
  return router;
}
