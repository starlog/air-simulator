// Response synthesis for simulated operations and reject responses.

/**
 * Synthesizes a response for a simulated operation from the T schema.
 * @param {object} operation Plan operation (decision 'simulate').
 * @param {object} request Parsed request/message.
 * @param {object} ctx { models, stubs, wire settings, ... }.
 * @returns {object} Synthesized response { status, headers, body } (or message for WS / JSON-RPC result).
 */
export function synthesize(operation, request, ctx) {
  throw new Error('not implemented: synthesize');
}

/**
 * Builds the reject response for a protocol type.
 * REST: 410, JSON-RPC: HTTP 200 + error -32601, WS handshake: 404.
 * @param {'rest'|'jsonrpc'|'websocket'|string} protocolType
 * @param {object} policy Reject policy from the plan.
 * @param {object} ctx { request, operation, ... }.
 * @returns {object} { status, headers, body }.
 */
export function rejectResponse(protocolType, policy, ctx) {
  throw new Error('not implemented: rejectResponse');
}
