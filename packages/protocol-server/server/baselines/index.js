// Baseline resolution service (stub until implemented).
import { HttpError } from '../errors.js';

/**
 * Creates the baselines service.
 * @param {object} ctx Application context (team, config, ...).
 * @returns {{ resolveRunConfig: (opts: { ref: string, set?: object, overlay?: object, pin?: boolean }) =>
 *   Promise<{ config: object, baseline: { name: string, revision: number }, warnings: object[] }> }}
 */
export function createBaselines(ctx) {
  return {
    // eslint-disable-next-line no-unused-vars
    async resolveRunConfig({ ref, set, overlay, pin } = {}) {
      throw new HttpError(501, 'not-implemented', 'baselines are not implemented');
    },
  };
}
