// Baseline notification settings (docs/m4-contracts.md §S4). Stub until the server-notify task fills it in.
import { Router } from 'express';
import { HttpError } from '../errors.js';

/**
 * Creates the baseline notify router. Mounted at /api/sim/baselines (before the baselines router).
 * PUT /:name/notify { slack: { webhook: string | null } } (maintainer/admin, audit baseline.notify; stored encrypted).
 * @param {object} ctx Application context (team, baselines, secrets, auth, config).
 * @returns {import('express').Router}
 */
export function createNotifyRouter(ctx) {
  void ctx;
  const router = Router({ mergeParams: true });

  router.put('/:name/notify', (req, res, next) => {
    next(new HttpError(501, 'not-implemented', 'baseline notifications are not implemented yet'));
  });

  return router;
}
