// Cross-service trace assembly from events sharing a traceId (M3 §S2).
// Stub created by server-wiring-m3; the traces feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

/**
 * Creates the traces service.
 * @param {object} ctx Application context (store, query).
 * @returns {{
 *   getTrace: (runId: string, traceId: string) => Promise<{ traceId: string, spans: Array<{ eventId: string,
 *     serviceId: string, direction: string, peer: object, operationKey: string|null, decision: string|null,
 *     status: number|null, ts: string, endTs: string|null, durationMs: number|null, depth: number,
 *     parentEventId: string|null }> }>
 * }}
 */
export function createTraces(ctx) {
  return {
    async getTrace(runId, traceId) {
      throw new HttpError(501, 'not-implemented', 'traces are not implemented yet');
    },
  };
}
