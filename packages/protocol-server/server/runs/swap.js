// Live Target swap of one service (PRD FR-1.12b) (M3 §S6).
// Stub created by server-wiring-m3; the swap feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

/**
 * Creates the swap service.
 * @param {object} ctx Application context (store, controller, images, ingest, hub, auth).
 * @returns {{
 *   swap: (runId: string, serviceId: string, to: { image: string } | { virtual: true }, opts?: { actor?: object }) =>
 *     Promise<{ swapId: string }>
 * }}
 *   Resolves once validation passed and the swap started (route answers 202); progress via SSE `swap`.
 */
export function createSwap(ctx) {
  return {
    async swap(runId, serviceId, to, opts) {
      throw new HttpError(501, 'not-implemented', 'swap is not implemented yet');
    },
  };
}
