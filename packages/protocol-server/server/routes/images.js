// image registry (stub: answers 501 until implemented).
import { Router } from 'express';

/**
 * Creates the image registry router. Mounted at /api/sim/images.
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createImagesRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.use((req, res) => {
    res.status(501).json({ error: 'not implemented', code: 'not-implemented' });
  });
  return router;
}
