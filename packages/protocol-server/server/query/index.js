// Read-side queries over events and metrics for the GUI, CLI and API.

/**
 * Creates the query service.
 * @param {object} ctx { store, ... }.
 * @returns {object} Query API (searchEvents, getEvent, metricsSeries, summary, ...).
 */
export function createQuery(ctx) {
  throw new Error('not implemented: createQuery');
}
