// Operation keys and selectors shared by the compiler, proxy and GUI.
// REST: "METHOD /path" (path normalized, e.g. "GET /products/{productId}").
// JSON-RPC: method name (key and routeKey identical). WebSocket: "<channel address> › <message name>".
// See docs/PRD.md FR-5-A.

/**
 * Builds the canonical REST operation key.
 * @param {string} method HTTP method (any case).
 * @param {string} path Path template (normalized via protocol-designer/openapi normalizePath).
 * @returns {string} e.g. "GET /products/{productId}".
 */
export function restKey(method, path) {
  throw new Error('not implemented: restKey');
}

/**
 * Builds a REST routing key where parameter names are erased (so "/a/{id}" and "/a/{x}" collide).
 * @param {string} method HTTP method.
 * @param {string} path Path template.
 * @returns {string} e.g. "GET /products/{}".
 */
export function restRouteKey(method, path) {
  throw new Error('not implemented: restRouteKey');
}

/**
 * Builds the canonical WebSocket operation key.
 * @param {string} channel Channel address.
 * @param {string} message Message name.
 * @returns {string} "<channel> › <message>".
 */
export function wsKey(channel, message) {
  throw new Error('not implemented: wsKey');
}

/**
 * Builds a WebSocket routing key including the message direction.
 * @param {string} channel Channel address.
 * @param {string} direction Message direction (e.g. 'send' | 'receive').
 * @param {string} message Message name.
 * @returns {string} "<channel>|<direction>|<message>".
 */
export function wsRouteKey(channel, direction, message) {
  throw new Error('not implemented: wsRouteKey');
}

/**
 * Compiles a path template into a matcher.
 * @param {string} path Path template, e.g. "/products/{productId}".
 * @returns {{ regex: RegExp, literalSegments: number, params: string[] }}
 *   regex matches concrete paths (capture groups in params order); literalSegments counts
 *   non-parameter segments (used for match specificity).
 */
export function pathPattern(path) {
  throw new Error('not implemented: pathPattern');
}

/**
 * Compiles an operation selector (key string, glob, or object form) into a predicate.
 * @param {string | object} selector Selector from the simulation config.
 * @returns {(op: { key: string, [k: string]: unknown }) => boolean}
 */
export function compileSelector(selector) {
  throw new Error('not implemented: compileSelector');
}
