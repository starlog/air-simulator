// Event replay (docs/m4-contracts.md §S1). Stub until the server-replay task fills it in.
import { HttpError } from '../errors.js';

/**
 * Creates the replay service.
 * @param {object} ctx Application context (store, bodies, ingest, auth, ...).
 * @returns {{ replay: (runId: string, eventId: string, opts: { user: object }) =>
 *   Promise<{ eventId: string, replayOf: string, skippedHeaders: string[] }> }}
 */
export function createReplay(ctx) {
  void ctx;
  /**
   * Replays a recorded ingress event through the event's service proxy.
   * Errors: 403 forbidden, 404 run/event not found, 409 run-not-running / not-replayable / body-truncated,
   * 504 replay-timeout.
   * @param {string} runId
   * @param {string} eventId
   * @param {{ user: object }} opts
   * @returns {Promise<{ eventId: string, replayOf: string, skippedHeaders: string[] }>}
   */
  async function replay(runId, eventId, opts) {
    void runId;
    void eventId;
    void opts;
    throw new HttpError(501, 'not-implemented', 'event replay is not implemented yet');
  }

  return { replay };
}
