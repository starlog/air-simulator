// Full request/response bodies and TCP payloads stored in the GridFS bucket `event_bodies` (M3 §S1).
// Stub created by server-wiring-m3; the bodies feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

/** Body parts accepted by the ingest route. */
export const BODY_PARTS = Object.freeze(['request', 'response', 'tcp-in', 'tcp-out']);

const notImplemented = (what) => new HttpError(501, 'not-implemented', `${what} is not implemented yet`);

/**
 * Creates the bodies service.
 * @param {object} ctx Application context (db, store, config, log).
 * @returns {{
 *   put: (runId: string, eventId: string, part: string, readable: import('node:stream').Readable,
 *     meta: { size: number, sha256: string, chunks?: Array<{ offset: number, length: number, ts: string }> }) =>
 *     Promise<{ fileId: string, size: number, sha256: string, chunks?: object[] }>,
 *   open: (runId: string, eventId: string, part: string) =>
 *     Promise<{ stream: import('node:stream').Readable, size: number, sha256: string, contentType: string }>,
 *   remove: (runId: string) => Promise<void>
 * }}
 */
export function createBodies(ctx) {
  return {
    async put(runId, eventId, part, readable, meta) {
      throw notImplemented('bodies.put');
    },
    async open(runId, eventId, part) {
      throw notImplemented('bodies.open');
    },
    // No-op until implemented: deleting a run must not fail because of the stub.
    async remove(runId) {},
  };
}
