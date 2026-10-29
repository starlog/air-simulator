// Compat registry API (M3 §S4). Stub created by server-wiring-m3 (501 until implemented).
import { Router } from 'express';
import { HttpError } from '../errors.js';

const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'compat registry is not implemented yet'));

/**
 * Creates the compat router. Mounted at /api/sim/compat.
 * GET / → { items }, POST / → 201 { rule, warnings }, PUT /:id → { rule, warnings }, DELETE /:id
 * (admins, or members for rules they created).
 * @param {object} ctx Application context (compat, auth).
 * @returns {import('express').Router}
 */
export function createCompatRouter(ctx) {
  const router = Router({ mergeParams: true });
  router.get('/', notImplemented);
  router.post('/', notImplemented);
  router.put('/:id', notImplemented);
  router.delete('/:id', notImplemented);
  return router;
}
