// Operation matcher: maps incoming requests/messages to plan operations.
import { pathPattern } from '@airsim/shared/opkey';

const METHODS_WITH_BODY_OMITTED = new Set(['HEAD']);

function normBase(b) {
  if (!b || b === '/') return '';
  let s = b.startsWith('/') ? b : `/${b}`;
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

/** Returns the remainder after base, or null when path is not under base. */
function stripBase(path, base) {
  if (base === '') return path === '' ? '/' : path;
  if (path === base) return '/';
  if (path.startsWith(`${base}/`)) return path.slice(base.length);
  return null;
}

function paramNamesFromKey(key) {
  const names = [];
  const re = /\{([^}/]+)\}/g;
  let m;
  while ((m = re.exec(key || '')) !== null) names.push(m[1]);
  return names;
}

function countLiteral(op) {
  const m = op.match || {};
  if (Number.isInteger(m.literalSegments)) return m.literalSegments;
  if (Number.isInteger(op.literalSegments)) return op.literalSegments;
  const p = (op.key || '').split(' ').slice(1).join(' ');
  return p.split('/').filter((s) => s && !s.startsWith('{')).length;
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function splitUrl(url) {
  const s = String(url || '/');
  const q = s.indexOf('?');
  const hash = s.indexOf('#');
  let end = s.length;
  if (q >= 0) end = Math.min(end, q);
  if (hash >= 0) end = Math.min(end, hash);
  const path = s.slice(0, end) || '/';
  const query = q >= 0 ? s.slice(q, hash >= 0 && hash > q ? hash : s.length) : '';
  return { path, query };
}

function trimSlash(p) {
  return p.length > 1 && p.endsWith('/') ? p.replace(/\/+$/, '') || '/' : p;
}

/**
 * Operation matcher: maps incoming requests/messages to plan operations.
 * Keys listed in a protocol's `scope.outOfScope` (§P2) match with reason 'out-of-scope' and the
 * decision of policies.scopePolicy ('reject' → reject with status 404, 'unknown' → unknownPolicy).
 * @param {object} plan Compiled service plan.
 * @returns {object} { matchRest(method, url, headers), selectProtocol(req), selectProtocolByBody(body, candidates),
 *   matchRpc(protocol, methodName), matchChannel(protocol, path), matchWsMessage(protocol, channel, direction, message) }
 */
export function createMatcher(plan) {
  const policies = plan.policies || {};
  const system = plan.system || {};
  const systemPaths = new Set();
  for (const p of system.healthPaths || []) systemPaths.add(trimSlash(p));
  if (system.metaEndpoint) {
    try {
      systemPaths.add(trimSlash(system.metaEndpoint.startsWith('/') ? system.metaEndpoint : new URL(system.metaEndpoint).pathname));
    } catch {
      systemPaths.add(trimSlash(system.metaEndpoint));
    }
  }
  for (const p of system.systemPaths || []) systemPaths.add(trimSlash(p));
  for (const ing of plan.ingress || []) for (const p of ing.systemPaths || []) systemPaths.add(trimSlash(p));
  for (const s of plan.serves || []) for (const p of s.systemPaths || []) systemPaths.add(trimSlash(p));

  const protocols = [];
  let order = 0;
  for (const proto of plan.protocols || []) {
    if (proto.type !== 'rest') continue;
    const tBase = normBase(proto.target && proto.target.basePath);
    const sBase = proto.supported ? normBase(proto.supported.basePath) : null;
    const routes = [];
    for (const op of proto.operations || []) {
      const m = op.match || {};
      if (!m.pattern || !m.method) continue;
      const src = m.pattern.startsWith('^') ? m.pattern : `^${m.pattern}`;
      const full = src.endsWith('$') ? src : `${src}$`;
      routes.push({
        op,
        method: String(m.method).toUpperCase(),
        re: new RegExp(full),
        names: paramNamesFromKey(op.key || op.displayKey),
        literal: countLiteral(op),
        order: order++,
      });
    }
    // Out-of-scope operations (§P2) are not in `operations`; their keys still claim their paths.
    const inPlan = new Set((proto.operations || []).map((op) => op.key));
    for (const key of outOfScopeKeys(proto)) {
      if (inPlan.has(key)) continue;
      const route = outOfScopeRoute(key);
      if (route) routes.push({ ...route, order: order++ });
    }
    routes.sort((a, b) => b.literal - a.literal || a.order - b.order);
    protocols.push({ proto, tBase, sBase, routes });
  }

  function outOfScopeKeys(proto) {
    const list = proto && proto.scope && proto.scope.outOfScope;
    return Array.isArray(list) ? list.filter((k) => typeof k === 'string') : [];
  }

  /** Route of an out-of-scope REST key ('METHOD /path'), or null when the key is not an endpoint key. */
  function outOfScopeRoute(key) {
    const m = /^([A-Za-z]+)\s+(\/\S*)$/.exec(key.trim());
    if (!m) return null;
    try {
      const pp = pathPattern(m[2]);
      return { op: null, outOfScope: true, key, method: m[1].toUpperCase(), re: pp.regex, names: pp.params, literal: pp.literalSegments };
    } catch {
      return null;
    }
  }

  /**
   * Answer for an operation removed by serves[].scope (§P2): scopePolicy 'reject' rejects it with
   * 404 { code: 'out-of-scope' } (JSON-RPC -32601); 'unknown' treats it as an unknown operation.
   */
  function outOfScopeResult(extra = {}) {
    const scopePolicy = policies.scopePolicy || 'reject';
    return {
      operation: null,
      decision: scopePolicy === 'unknown' ? policies.unknownPolicy || 'reject' : 'reject',
      classification: 'unknown',
      reason: 'out-of-scope',
      decidedBy: 'policy',
      outOfScope: true,
      scopePolicy,
      status: 404,
      ...extra,
    };
  }

  function extractParams(route, m) {
    const params = {};
    if (m.groups) {
      for (const [k, v] of Object.entries(m.groups)) if (v !== undefined) params[k] = safeDecode(v);
      return params;
    }
    route.names.forEach((n, i) => {
      if (m[i + 1] !== undefined) params[n] = safeDecode(m[i + 1]);
    });
    return params;
  }

  function baseMode(p, path) {
    if (p.sBase !== null && p.sBase === p.tBase) {
      const r = stripBase(path, p.tBase);
      return r === null ? null : { mode: 'target', rest: r };
    }
    const t = stripBase(path, p.tBase);
    if (t !== null) return { mode: 'target', rest: t };
    if (p.sBase !== null) {
      const s = stripBase(path, p.sBase);
      if (s !== null) return { mode: 'legacy', rest: s };
    }
    return null;
  }

  function unknown(extra = {}) {
    return {
      decision: policies.unknownPolicy || 'reject',
      classification: 'unknown',
      reason: 'unknown-operation',
      decidedBy: 'policy',
      ...extra,
    };
  }

  function rewrite(p, rest, query) {
    const base = p.sBase !== null ? p.sBase : p.tBase;
    return (base + (rest === '/' ? '' : rest) || '/') + query;
  }

  function build(p, route, mode, rest, query, params, origUrl) {
    const op = route.op;
    const res = {
      operation: op,
      protocol: p.proto,
      decision: op.decision,
      classification: op.classification,
      decidedBy: op.decidedBy,
      params,
      mode,
      rewritePath: null,
    };
    if (mode === 'legacy') {
      res.legacyPath = true;
      res.rewritePath = origUrl;
      const policy = policies.legacyPathPolicy || 'bypass';
      if (policy === 'reject') {
        res.decision = 'reject';
        res.decidedBy = 'policy';
        res.reason = 'legacy-path';
      } else {
        res.decision = 'bypass';
        res.decidedBy = 'policy';
      }
    } else if (res.decision === 'bypass') {
      res.rewritePath = rewrite(p, rest, query);
    }
    return res;
  }

  function matchRest(method, url, headers) {
    const m = String(method || 'GET').toUpperCase();
    const { path: rawPath, query } = splitUrl(url);
    const path = trimSlash(rawPath);

    // 1. System paths.
    if (systemPaths.has(path)) return { decision: 'passthrough', system: true };

    // 2-3. Base path then operation patterns across all REST protocols.
    const pathMatches = [];
    for (const p of protocols) {
      const bm = baseMode(p, path);
      if (!bm) continue;
      for (const route of p.routes) {
        const rm = route.re.exec(bm.rest);
        if (rm) pathMatches.push({ p, route, bm, rm });
      }
    }
    pathMatches.sort((a, b) => b.route.literal - a.route.literal || a.route.order - b.route.order);

    if (pathMatches.length === 0) return unknown();

    const lookup = m === 'HEAD' ? 'GET' : m;
    const hit = pathMatches.find((x) => x.route.method === lookup);

    const scoped = (x) => outOfScopeResult({
      key: x.route.key,
      protocol: x.p.proto,
      mode: x.bm.mode,
      params: extractParams(x.route, x.rm),
      ...(METHODS_WITH_BODY_OMITTED.has(m) && { headOnly: true }),
    });
    if (hit && hit.route.outOfScope) return scoped(hit);
    const inScope = pathMatches.filter((x) => !x.route.outOfScope);
    // Paths claimed only by out-of-scope operations answer like them (any method).
    if (!inScope.length) return scoped(hit || pathMatches[0]);
    pathMatches.splice(0, pathMatches.length, ...inScope);

    if (m === 'OPTIONS') {
      const anyBypass = pathMatches.some((x) => x.route.op.decision === 'bypass');
      const first = pathMatches[0];
      if (anyBypass) {
        const b = pathMatches.find((x) => x.route.op.decision === 'bypass');
        const res = build(b.p, b.route, b.bm.mode, b.bm.rest, query, extractParams(b.route, b.rm), url);
        res.decision = 'bypass';
        res.options = true;
        if (b.bm.mode === 'target') {
          res.rewritePath = rewrite(b.p, b.bm.rest, query);
        }
        return res;
      }
      const allow = new Set();
      for (const x of pathMatches) {
        if (x.route.op.classification === 'removed') continue;
        allow.add(x.route.method);
        if (x.route.method === 'GET') allow.add('HEAD');
      }
      allow.add('OPTIONS');
      return {
        decision: 'simulate',
        synthesized: true,
        options: true,
        status: 204,
        allow: [...allow],
        classification: first.route.op.classification,
        protocol: first.p.proto,
        mode: first.bm.mode,
        params: extractParams(first.route, first.rm),
        reason: 'options',
      };
    }

    if (!hit) {
      const allow = new Set();
      for (const x of pathMatches) {
        if (x.route.op.classification === 'removed' && x.bm.mode === 'target') continue;
        allow.add(x.route.method);
        if (x.route.method === 'GET') allow.add('HEAD');
      }
      allow.add('OPTIONS');
      return {
        decision: 'reject',
        reason: 'method-not-allowed',
        classification: 'unknown',
        decidedBy: 'policy',
        status: 405,
        allow: [...allow],
      };
    }

    const res = build(hit.p, hit.route, hit.bm.mode, hit.bm.rest, query, extractParams(hit.route, hit.rm), url);
    if (METHODS_WITH_BODY_OMITTED.has(m)) res.headOnly = true;
    return res;
  }

  // ── Protocol selection (FR-5.4) ────────────────────────────────────────────

  const allProtocols = (plan.protocols || []).map((proto) => ({
    proto,
    type: proto.type,
    tBase: normBase(proto.target && proto.target.basePath),
    sBase: proto.supported ? normBase(proto.supported.basePath) : null,
  }));
  const infoByProto = new Map(allProtocols.map((p) => [p.proto, p]));

  function infoOf(protocol) {
    if (!protocol) return null;
    if (typeof protocol === 'string') {
      return allProtocols.find((p) => p.proto.protocolId === protocol || p.proto.name === protocol) || null;
    }
    if (infoByProto.has(protocol)) return infoByProto.get(protocol);
    const proto = protocol;
    return {
      proto,
      type: proto.type,
      tBase: normBase(proto.target && proto.target.basePath),
      sBase: proto.supported ? normBase(proto.supported.basePath) : null,
    };
  }

  /**
   * Protocols served on a listener port: the ingress entry's `protocols` list when present,
   * else protocols whose `port` equals the listener port, else every protocol of the plan.
   */
  function protocolsForPort(port) {
    if (port === undefined || port === null) return allProtocols;
    const ids = new Set();
    for (const ing of plan.ingress || []) {
      if (ing.port !== port || !Array.isArray(ing.protocols)) continue;
      for (const id of ing.protocols) ids.add(id);
    }
    if (ids.size) {
      const listed = allProtocols.filter((p) => ids.has(p.proto.protocolId) || ids.has(p.proto.name));
      if (listed.length) return listed;
    }
    const byPort = allProtocols.filter((p) => p.proto.port !== undefined && p.proto.port === port);
    return byPort.length ? byPort : allProtocols;
  }

  /** Length of the longest base path (T or S) of p that prefixes path, or -1. */
  function baseMatchLength(p, path) {
    let best = -1;
    if (stripBase(path, p.tBase) !== null) best = p.tBase.length;
    if (p.sBase !== null && stripBase(path, p.sBase) !== null) best = Math.max(best, p.sBase.length);
    return best;
  }

  function headerValue(headers, name) {
    if (!headers) return '';
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === name) return Array.isArray(v) ? v.join(', ') : String(v ?? '');
    }
    return '';
  }

  function selection(p) {
    return { protocol: p.proto, type: p.type };
  }

  /**
   * Picks the protocol of a request on a listener port.
   * @param {{ method?: string, url?: string, headers?: object, port?: number }} req
   * @returns {{ protocol: object|null, type: 'rest'|'jsonrpc'|'websocket'|null, needsBody?: boolean,
   *   candidates?: object[], system?: boolean }}
   *   needsBody: several protocols share the base path and one is JSON-RPC: call
   *   selectProtocolByBody(body, candidates) once the body has been read.
   */
  function selectProtocol({ method, url, headers, port } = {}) {
    const { path: rawPath } = splitUrl(url);
    const path = trimSlash(rawPath);
    const listed = protocolsForPort(port);

    if (/(^|,)\s*websocket\s*(,|$)/i.test(headerValue(headers, 'upgrade'))) {
      const ws = listed.filter((p) => p.type === 'websocket');
      if (!ws.length) return { protocol: null, type: null };
      let best = null;
      let bestLen = -1;
      for (const p of ws) {
        const len = baseMatchLength(p, path);
        if (len > bestLen) {
          best = p;
          bestLen = len;
        }
      }
      return selection(best || ws[0]);
    }

    if (systemPaths.has(path)) return { protocol: null, type: null, system: true };

    let matched = [];
    let bestLen = -1;
    for (const p of listed) {
      if (p.type !== 'rest' && p.type !== 'jsonrpc') continue;
      const len = baseMatchLength(p, path);
      if (len < 0) continue;
      if (len > bestLen) {
        matched = [p];
        bestLen = len;
      } else if (len === bestLen) {
        matched.push(p);
      }
    }
    if (!matched.length) return { protocol: null, type: null };
    if (matched.length === 1) return selection(matched[0]);

    const rpc = matched.filter((p) => p.type === 'jsonrpc');
    const other = matched.filter((p) => p.type !== 'jsonrpc');
    if (!rpc.length) return selection(other[0]);
    if (!other.length) return selection(rpc[0]);
    const m = String(method || 'GET').toUpperCase();
    const ct = headerValue(headers, 'content-type').toLowerCase();
    if (m === 'POST' && ct.includes('json')) {
      return { protocol: null, type: null, needsBody: true, candidates: matched.map((p) => p.proto) };
    }
    return selection(other[0]);
  }

  function parseBody(body) {
    if (body === undefined || body === null) return undefined;
    if (Buffer.isBuffer(body) || body instanceof Uint8Array || typeof body === 'string') {
      try {
        return JSON.parse(Buffer.isBuffer(body) || typeof body === 'string' ? body.toString() : Buffer.from(body).toString());
      } catch {
        return undefined;
      }
    }
    return body;
  }

  const isRpcObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && v.jsonrpc === '2.0';

  /** True when a request body (Buffer, string or parsed value) is a JSON-RPC 2.0 call or batch. */
  function isJsonRpcBody(body) {
    const doc = parseBody(body);
    if (isRpcObject(doc)) return true;
    return Array.isArray(doc) && doc.length > 0 && doc.some(isRpcObject);
  }

  /**
   * Decides between protocols sharing a base path by the request body: `jsonrpc: "2.0"`
   * (object, or array of objects) selects the JSON-RPC protocol, anything else the other one.
   * @param {Buffer|string|object} body
   * @param {object[]|{ candidates: object[] }} [candidates] Plan protocols (default: all HTTP protocols).
   * @returns {{ protocol: object|null, type: string|null }}
   */
  function selectProtocolByBody(body, candidates) {
    const list = Array.isArray(candidates) ? candidates : candidates && Array.isArray(candidates.candidates) ? candidates.candidates : null;
    const infos = (list || allProtocols.filter((p) => p.type === 'rest' || p.type === 'jsonrpc').map((p) => p.proto))
      .map(infoOf)
      .filter(Boolean);
    if (!infos.length) return { protocol: null, type: null };
    const rpc = infos.find((p) => p.type === 'jsonrpc');
    const other = infos.find((p) => p.type !== 'jsonrpc');
    if (rpc && isJsonRpcBody(body)) return selection(rpc);
    return selection(other || infos[0]);
  }

  // ── JSON-RPC ───────────────────────────────────────────────────────────────

  const rpcIndexes = new WeakMap();
  function rpcIndex(proto) {
    let idx = rpcIndexes.get(proto);
    if (!idx) {
      idx = new Map();
      for (const op of proto.operations || []) {
        if (op.kind && op.kind !== 'method') continue;
        const name = (op.match && op.match.rpcMethod) || op.key;
        if (name !== undefined && !idx.has(name)) idx.set(name, op);
      }
      rpcIndexes.set(proto, idx);
    }
    return idx;
  }

  /**
   * Matches a JSON-RPC method name to a plan operation.
   * Methods listed in protocol.scope.outOfScope answer per scopePolicy (reason 'out-of-scope',
   * outOfScope: true, rpcCode -32601).
   * @returns {{ key: string, operation: object|null, protocol: object|null, decision: string,
   *   classification: string, decidedBy: string, reason?: string }}
   */
  function matchRpc(protocol, methodName) {
    const p = infoOf(protocol);
    const key = methodName === undefined || methodName === null ? '' : String(methodName);
    const op = p ? rpcIndex(p.proto).get(key) || null : null;
    if (!op && p && outOfScopeKeys(p.proto).includes(key)) {
      return { key, protocol: p.proto, ...outOfScopeResult({ rpcCode: -32601 }) };
    }
    if (!op) {
      return { key, operation: null, protocol: p ? p.proto : null, ...unknown() };
    }
    return {
      key: op.key ?? key,
      operation: op,
      protocol: p.proto,
      decision: op.decision === 'adapt' ? 'bypass' : op.decision,
      classification: op.classification,
      decidedBy: op.decidedBy,
    };
  }

  // ── WebSocket ──────────────────────────────────────────────────────────────

  const wsIndexes = new WeakMap();
  function wsIndex(proto) {
    let idx = wsIndexes.get(proto);
    if (idx) return idx;
    const messages = new Map();
    const byChannel = new Map();
    for (const op of proto.operations || []) {
      if (op.kind && op.kind !== 'message') continue;
      const m = op.match || {};
      if (m.channel === undefined) continue;
      const k = `${m.channel}|${m.direction ?? op.direction}|${m.message}`;
      if (!messages.has(k)) messages.set(k, op);
      if (!byChannel.has(m.channel)) byChannel.set(m.channel, { pattern: m.pattern, literalSegments: m.literalSegments, ops: [] });
      byChannel.get(m.channel).ops.push(op);
    }
    let channels;
    if (Array.isArray(proto.channels)) {
      channels = proto.channels.map((c) => ({
        address: c.address,
        classification: c.classification,
        pattern: c.pattern,
        literalSegments: c.literalSegments,
      }));
    } else {
      // Plans compiled without channels[]: derive them from the message operations.
      channels = [...byChannel.entries()].map(([address, c]) => {
        const cls = c.ops.every((o) => o.classification === 'added')
          ? 'added'
          : c.ops.every((o) => o.classification === 'removed')
            ? 'removed'
            : 'present';
        return { address, classification: cls, pattern: c.pattern, literalSegments: c.literalSegments };
      });
    }
    const routes = [];
    channels.forEach((c, i) => {
      let re = null;
      if (c.pattern) {
        const src = c.pattern.startsWith('^') ? c.pattern : `^${c.pattern}`;
        re = new RegExp(src.endsWith('$') ? src : `${src}$`);
      } else if (c.address) {
        const src = String(c.address)
          .split('/')
          .map((seg) => (/^\{[^}]*\}$/.test(seg) ? '([^/]+)' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
          .join('/');
        re = new RegExp(`^${src}$`);
      }
      if (!re) return;
      const literal = Number.isInteger(c.literalSegments)
        ? c.literalSegments
        : String(c.address || '').split('/').filter((s) => s && !s.startsWith('{')).length;
      routes.push({ channel: { address: c.address, classification: c.classification }, re, names: paramNamesFromKey(c.address), literal, order: i });
    });
    routes.sort((a, b) => b.literal - a.literal || a.order - b.order);
    idx = { messages, routes };
    wsIndexes.set(proto, idx);
    return idx;
  }

  /**
   * Matches a WebSocket handshake path to a channel (FR-5-E base path rules).
   * @returns {null | { mode: 'target'|'legacy', channel: { address, classification }, params: object,
   *   upstreamPath: string, legacyPath?: true, decision?: string, decidedBy?: string, reason?: string }}
   *   Legacy (S base path) handshakes carry the legacyPathPolicy decision ('bypass' | 'reject').
   */
  function matchChannel(protocol, path) {
    const p = infoOf(protocol);
    if (!p) return null;
    const clean = trimSlash(splitUrl(path).path);
    const bm = baseMode(p, clean);
    if (!bm) return null;
    const { routes } = wsIndex(p.proto);
    for (const route of routes) {
      const m = route.re.exec(bm.rest);
      if (!m) continue;
      const params = {};
      route.names.forEach((n, i) => {
        if (m[i + 1] !== undefined) params[n] = safeDecode(m[i + 1]);
      });
      const base = p.sBase !== null ? p.sBase : p.tBase;
      const res = {
        mode: bm.mode,
        channel: { ...route.channel },
        params,
        upstreamPath: base + (bm.rest === '/' ? '' : bm.rest) || '/',
      };
      if (bm.mode === 'legacy') {
        res.legacyPath = true;
        res.decidedBy = 'policy';
        if ((policies.legacyPathPolicy || 'bypass') === 'reject') {
          res.decision = 'reject';
          res.reason = 'legacy-path';
        } else {
          res.decision = 'bypass';
        }
      }
      return res;
    }
    return null;
  }

  /** Plan operation of a WebSocket message (direction = the sender: 'client' | 'server'), or null. */
  function matchWsMessage(protocol, channelAddress, direction, messageName) {
    const p = infoOf(protocol);
    if (!p) return null;
    return wsIndex(p.proto).messages.get(`${channelAddress}|${direction}|${messageName}`) || null;
  }

  return { matchRest, selectProtocol, selectProtocolByBody, matchRpc, matchChannel, matchWsMessage };
}
