// Run controller: lifecycle state machine (start, stop, restart, prune, reconcile).

/**
 * Creates the run controller.
 * @param {object} ctx { config, store, docker, catalog, hub, log, ... }.
 * @returns {object} Controller API (createRun, stopRun, restartService, listOrphans, prune, ...).
 */
export function createRunController(ctx) {
  throw new Error('not implemented: createRunController');
}
