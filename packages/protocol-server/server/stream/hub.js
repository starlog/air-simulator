// In-process pub/sub hub feeding the SSE stream.

/**
 * Creates the hub.
 * @returns {{ publish: (runId: string, message: object) => void,
 *   subscribe: (runId: string, listener: (message: object) => void) => () => void }}
 */
export function createHub() {
  throw new Error('not implemented: createHub');
}
