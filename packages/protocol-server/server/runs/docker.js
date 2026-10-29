// Thin Docker adapter over dockerode.

/**
 * Creates the Docker adapter.
 * @param {object} [options] dockerode options (socketPath, ...).
 * @returns {object} Docker API (networks, containers, images, stats, ...).
 */
export function createDocker(options) {
  throw new Error('not implemented: createDocker');
}
