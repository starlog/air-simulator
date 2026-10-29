// MongoDB persistence for configs, plans, runs, events, metrics and conformance reports.

/**
 * Creates the store.
 * @param {import('mongodb').Db} db Simulator database.
 * @returns {object} Store API (ensureIndexes, configs, plans, runs, events, metrics, reports, ...).
 */
export function createStore(db) {
  throw new Error('not implemented: createStore');
}
