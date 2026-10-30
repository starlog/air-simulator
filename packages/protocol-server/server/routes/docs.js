// Run config documentation for developers and AI assistants. Public: it holds no data of this server, and an assistant
// that is given the URL has no session.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Router } from 'express';
import { configJsonSchema } from '@airsim/shared/config-schema';

const RUN_CONFIG_DOC = fileURLToPath(new URL('../docs/run-config.md', import.meta.url));

/**
 * Creates the docs router. Mounted at /api/sim/docs.
 * @returns {import('express').Router}
 */
export function createDocsRouter() {
  const router = Router();
  const doc = readFileSync(RUN_CONFIG_DOC, 'utf8');
  const schema = configJsonSchema();
  router.get('/run-config.md', (req, res) => {
    res.type('text/markdown; charset=utf-8').send(doc);
  });
  router.get('/run-config.schema.json', (req, res) => {
    res.json(schema);
  });
  return router;
}
