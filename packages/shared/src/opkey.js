// Operation keys and selectors shared by the compiler, proxy and GUI.
// REST: "METHOD /path" (path normalized, e.g. "GET /products/{productId}").
// JSON-RPC: method name (key and routeKey identical). WebSocket: "<channel address> › <message name>".
// See docs/PRD.md FR-5-A.

import { normalizePath } from 'protocol-designer/openapi';

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Builds the canonical REST operation key.
 * @param {string} method HTTP method (any case).
 * @param {string} path Path template (normalized via protocol-designer/openapi normalizePath).
 * @returns {string} e.g. "GET /products/{productId}".
 */
export function restKey(method, path) {
  return `${String(method).toUpperCase()} ${normalizePath(path)}`;
}

/**
 * Builds a REST routing key where parameter names are erased (so "/a/{id}" and "/a/{x}" collide).
 * @param {string} method HTTP method.
 * @param {string} path Path template.
 * @returns {string} e.g. "GET /products/{}".
 */
export function restRouteKey(method, path) {
  return `${String(method).toUpperCase()} ${normalizePath(path).replace(/\{[^}]*\}/g, '{}')}`;
}

/**
 * Builds the canonical WebSocket operation key.
 * @param {string} channel Channel address.
 * @param {string} message Message name.
 * @returns {string} "<channel> › <message>".
 */
export function wsKey(channel, message) {
  return `${channel} › ${message}`;
}

/**
 * Builds a WebSocket routing key including the message direction.
 * @param {string} channel Channel address.
 * @param {string} direction Message direction (e.g. 'send' | 'receive').
 * @param {string} message Message name.
 * @returns {string} "<channel>|<direction>|<message>".
 */
export function wsRouteKey(channel, direction, message) {
  return `${channel}|${direction}|${message}`;
}

/**
 * Compiles a path template into a matcher.
 * @param {string} path Path template, e.g. "/products/{productId}".
 * @returns {{ regex: RegExp, literalSegments: number, params: string[] }}
 *   regex matches concrete paths (capture groups in params order); literalSegments counts
 *   non-parameter segments (used for match specificity).
 */
export function pathPattern(path) {
  const params = [];
  let literalSegments = 0;
  const segments = normalizePath(path).split('/').filter((seg) => seg !== '');
  const parts = segments.map((seg) => {
    const m = /^\{([^}]*)\}$/.exec(seg);
    if (m) {
      params.push(m[1]);
      return '([^/]+)';
    }
    literalSegments += 1;
    return escapeRe(seg);
  });
  const regex = new RegExp(`^/${parts.join('/')}${parts.length ? '' : ''}$`);
  return { regex, literalSegments, params };
}

/**
 * Compiles an operation selector (key string, glob, or object form) into a predicate.
 * @param {string | object} selector Selector from the simulation config.
 * @returns {(op: { key: string, [k: string]: unknown }) => boolean}
 */
export function compileSelector(selector) {
  if (typeof selector !== 'string' || selector.trim() === '') {
    throw new Error(`Unknown selector: ${JSON.stringify(selector)}`);
  }
  const sel = selector.trim();
  const bad = () => new Error(`Unknown selector: ${sel}`);
  if (sel.startsWith('tag:')) {
    const name = sel.slice(4);
    if (!name) throw bad();
    return (op) => op.kind === 'endpoint' && Array.isArray(op.tags) && op.tags[0] === name;
  }
  if (sel.startsWith('ns:')) {
    const prefix = sel.slice(3);
    if (!prefix) throw bad();
    return (op) => {
      if (op.kind !== 'method') return false;
      const name = String(op.method ?? op.key ?? '');
      return name.length > prefix.length + 1 && name.startsWith(`${prefix}.`);
    };
  }
  if (sel.startsWith('channel:')) {
    const address = sel.slice(8);
    if (!address) throw bad();
    return (op) => op.kind === 'message' && op.channel === address;
  }
  const glob = /^([A-Za-z]+) (\/.*)$/.exec(sel);
  if (glob && sel.includes('*')) {
    const method = glob[1].toUpperCase();
    const re = new RegExp(
      `^${glob[2].split('/').map((seg) => seg.split('*').map(escapeRe).join('[^/]+')).join('/')}$`,
    );
    return (op) => {
      if (op.kind !== 'endpoint') return false;
      const key = String(op.key ?? '');
      const i = key.indexOf(' ');
      if (i < 0) return false;
      return key.slice(0, i).toUpperCase() === method && re.test(key.slice(i + 1));
    };
  }
  if (sel.includes('*')) throw bad();
  return (op) => op.key === sel;
}
