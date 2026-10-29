// Operation matcher: maps incoming requests/messages to plan operations.

/**
 * Operation matcher: maps incoming requests/messages to plan operations.
 * @param {object} plan Compiled service plan.
 * @returns {object} { matchRest(method, path), matchRpc(method), matchWs(channel, direction, message) }
 */
export function createMatcher(plan) {
  throw new Error('not implemented: createMatcher');
}
