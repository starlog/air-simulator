// Operation matcher: maps incoming requests/messages to plan operations.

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
 * @param {object} plan Compiled service plan.
 * @returns {object} { matchRest(method, url, headers) }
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
    routes.sort((a, b) => b.literal - a.literal || a.order - b.order);
    protocols.push({ proto, tBase, sBase, routes });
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

  return { matchRest };
}
