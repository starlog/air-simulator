// Recompiles one service's plan with new simulation settings / Target versions (M3 §S7).
// Stub created by server-wiring-m3; the recompile feature task replaces the body, keeping the export name.
import { HttpError } from '../errors.js';

/**
 * Recompiles a service plan: saves revision +1, pushes plan.updated to the proxy and publishes SSE.
 * With dryRun the plan is only compiled and returned as { preview }.
 * @param {object} ctx Application context (store, catalog, ingest, hub, config).
 * @param {string} runId
 * @param {string} serviceId
 * @param {{ simulation?: object, targetVersions?: Record<string, string>, dryRun?: boolean }} [opts]
 * @returns {Promise<{ revision: number, plan: object } | { preview: object }>}
 */
export async function recompileService(ctx, runId, serviceId, opts = {}) {
  throw new HttpError(501, 'not-implemented', 'plan recompile is not implemented yet');
}
