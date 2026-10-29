// HTTP client for the Protocol Server /api/sim API.

/**
 * Creates the API client.
 * @param {{ baseUrl?: string, fetch?: typeof fetch, token?: string }} [options]
 * @returns {object} { get(path, query), post(path, body), del(path), stream(path, onEvent) }
 */
export function createApi(options) {
  throw new Error('not implemented: createApi');
}
