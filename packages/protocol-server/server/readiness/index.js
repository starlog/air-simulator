// Readiness matrix (collection readiness) per PRD 6.8 / FR-8.21 (M3 §S8).
// Stub created by server-wiring-m3; the readiness feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

/** Readiness cell states. */
export const READINESS_STATES = Object.freeze(['verified', 'unverified', 'overridden', 'declared-pending', 'simulated', 'failed']);

/**
 * Creates the readiness service.
 * @param {object} ctx Application context (db, store, log).
 * @returns {{
 *   recordRun: (runId: string) => Promise<void>,
 *   recordReport: (runId: string, reportId: string) => Promise<void>,
 *   query: (q: { baseline?: string, protocol?: string, version?: string }) => Promise<{
 *     protocol: { id: string, name: string, version: string }, baseline: string, operations: string[],
 *     modules: string[], cells: object[], progress: { verified: number, total: number },
 *     remaining: Array<{ operation: string, serviceId: string }> }>
 * }}
 *   recordRun is called when a run stops; recordReport when a conformance report finishes.
 */
export function createReadiness(ctx) {
  return {
    async recordRun(runId) {},
    async recordReport(runId, reportId) {},
    async query(q) {
      throw new HttpError(501, 'not-implemented', 'readiness is not implemented yet');
    },
  };
}
