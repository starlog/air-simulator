// Ingest pipeline: validates and persists proxy events and heartbeats (metric deltas).

/**
 * Creates the ingest service.
 * @param {object} ctx { config, store, hub, log, ... }.
 * @returns {object} Ingest API (ingestEvents, ingestHeartbeat, ...).
 */
export function createIngest(ctx) {
  throw new Error('not implemented: createIngest');
}
