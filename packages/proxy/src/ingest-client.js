// Ingest client: batches events and heartbeats to the Protocol Server.

/**
 * Ingest client: batches events and heartbeats to the Protocol Server.
 * @param {object} cfg Proxy config.
 * @returns {object} { emit(event), heartbeat(payload), queueLength(), flush(), close() }
 */
export function createIngestClient(cfg) {
  throw new Error('not implemented: createIngestClient');
}
