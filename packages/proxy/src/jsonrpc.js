// JSON-RPC ingress handler (FR-5.2, FR-5.4, AC-11): per-call decisions for JSON-RPC protocols.
//
// One HTTP request carries a single call or a batch. Every element is matched on its own
// (bypass / simulate / reject); bypass elements are forwarded to the Target as one request on
// the S endpoint path, simulated elements are synthesized from the T method spec and rejected
// elements get a JSON-RPC error. The answers are merged in the original request order.
//
// Events (M2 contract section 4): the HTTP record started by ingress (ctx.rec) becomes the
// 'jsonrpc' event of a single call, or the 'jsonrpc-batch' container of a batch; batch elements
// get their own 'jsonrpc' events (batchId = the container's _id).
//
// M3 (docs/m3-contracts.md §X2, §X4-7, §P2), per element and in this order:
//   - out-of-scope methods (protocol.scope.outOfScope) answer -32601 (scopePolicy 'reject') or are
//     treated as unknown methods (scopePolicy 'unknown');
//   - enforceAuth: a T method that requires auth without an `authorization` header -> -32001 Unauthorized;
//   - validateRequests 'enforce': invalid params -> -32602 Invalid params (data.violations), not forwarded;
//   - swapping (deps.swapping): bypass/adapt elements -> -32050 swapping (simulate keeps working);
//   - faults: with probability faults.rate the answer becomes the element error faults.rpcError;
//   - latency: simulated and forwarded elements wait delayFor(op) before the answer;
//   - 'adapt': params are converted T -> S before forwarding and the result S -> T after it.
import http from 'node:http';
import { isConnectError } from './targets.js';
import { validateRpcParams, validateRpcResult } from './validate.js';
import { chooseStub, delayFor, faultFor } from './synth.js';
import { transformValue, fillFailed } from './transform.js';

/** Minimum request body accepted for JSON-RPC (the capture limit may be smaller). */
const MAX_RPC_BODY = 10 * 1024 * 1024;
/** Largest Target response buffered for merging. */
const MAX_UPSTREAM_BODY = 64 * 1024 * 1024;
const NO_BODY_STATUS = new Set([204, 304]);

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const UNAUTHORIZED = -32001;
const SWAPPING = -32050;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/**
 * True while the Target container is being swapped (§X7). deps.swapping is a liveRef (function
 * returning a boolean); ingress may expose it as h.swapping (liveRef or boolean), h.isSwapping()
 * or through h.deps. Absent = not swapping.
 */
export function isSwapping(h) {
  try {
    if (!h) return false;
    const s = h.swapping;
    if (typeof s === 'function') return s() === true;
    if (typeof s === 'boolean') return s;
    if (typeof h.isSwapping === 'function') return h.isSwapping() === true;
    const d = h.deps?.swapping;
    if (typeof d === 'function') return d() === true;
    return d === true;
  } catch {
    return false;
  }
}

/** A protocol-level auth scheme carried by the plan protocol entry (when the compiler provides one). */
function protocolAuthOf(protocol) {
  const a = protocol?.auth ?? protocol?.target?.auth ?? protocol?.targetAuth;
  if (a === true) return true;
  return isObj(a) && (a.type !== undefined ? a.type !== 'none' && a.type !== null && a.type !== '' : Object.keys(a).length > 0);
}

/**
 * True when the T method requires auth (§X6): Designer method `auth: true`, or a protocol auth
 * scheme applies and the method does not opt out with `auth: false`.
 */
export function rpcRequiresAuth(spec, protocol) {
  if (!spec) return false;
  if (spec.auth === true) return true;
  if (spec.auth === false) return false;
  if (isObj(spec.auth) && spec.auth.required !== undefined) return spec.auth.required === true;
  return protocolAuthOf(protocol);
}

function hasAuthorization(headers) {
  const v = headers?.authorization;
  return typeof v === 'string' ? v.trim() !== '' : Array.isArray(v) ? v.some((x) => String(x).trim() !== '') : false;
}

/** Designer object schema of a method's params ({ name, required, schema }[]). */
function paramsSchema(spec) {
  const defs = Array.isArray(spec?.params) ? spec.params.filter((p) => p && p.name) : [];
  return {
    type: 'object',
    properties: defs.map((p) => ({ name: p.name, required: !!p.required, schema: p.schema || { type: 'any' } })),
  };
}

/** Prefixes a transform entry path ('' -> base, 'a.b' -> 'base.a.b', '[0]' -> 'base[0]'). */
function prefixPath(base, path) {
  if (!path) return base;
  return path.startsWith('[') ? `${base}${path}` : `${base}.${path}`;
}

const prefixed = (base, list) => list.map((e) => ({ ...e, path: prefixPath(base, e.path) }));

/**
 * Converts T params to the S method (§X4, adapt). Named params are fitted to the S params as an
 * object; positional params are named by the T params, fitted, then laid out in S order.
 * @returns {{ present: boolean, value: any, transform: object[] }}
 */
export function adaptParams(params, tSpec, sSpec, { models = [], enumMap = {}, strict = false } = {}) {
  const sDefs = Array.isArray(sSpec?.params) ? sSpec.params.filter((p) => p && p.name) : [];
  if (params === undefined && !sDefs.length) return { present: false, value: undefined, transform: [] };
  const schema = paramsSchema(sSpec);
  let input = params;
  let positional = false;
  if (Array.isArray(params)) {
    positional = true;
    const tDefs = Array.isArray(tSpec?.params) ? tSpec.params : [];
    input = {};
    params.forEach((v, i) => {
      input[tDefs[i]?.name ?? sDefs[i]?.name ?? String(i)] = v;
    });
  } else if (params === undefined || params === null) {
    input = {};
  }
  const r = transformValue(input, schema, { models, enumMap, samplePath: sSpec?.name || '' });
  let value = r.failed && !strict ? fillFailed(r.value, r.transform, schema, models) : r.value;
  if (positional && isObj(value)) {
    const arr = sDefs.map((d) => value[d.name]);
    while (arr.length && arr[arr.length - 1] === undefined) arr.pop();
    value = arr;
  }
  return { present: true, value, transform: prefixed('params', r.transform) };
}

/** Converts an S result to the T method's result schema (§X4, adapt). */
export function adaptResult(result, tSpec, { models = [], enumMap = {}, strict = false } = {}) {
  const schema = tSpec?.result?.schema;
  if (!schema) return { value: result, transform: [] };
  const r = transformValue(result, schema, { models, enumMap, samplePath: tSpec.result.name || '' });
  const value = r.failed && !strict ? fillFailed(r.value, r.transform, schema, models) : r.value;
  return { value, transform: prefixed('result', r.transform) };
}

function normBase(b) {
  if (!b || b === '/') return '';
  let s = String(b).startsWith('/') ? String(b) : `/${b}`;
  while (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function trimSlash(p) {
  return p.length > 1 && p.endsWith('/') ? p.replace(/\/+$/, '') || '/' : p;
}

/** Remainder of path after base, or null when path is not under base. */
function stripBase(path, base) {
  if (base === '') return path === '' ? '/' : path;
  if (path === base) return '/';
  if (path.startsWith(`${base}/`)) return path.slice(base.length);
  return null;
}

function splitPath(url) {
  const s = String(url || '/');
  const hash = s.indexOf('#');
  const noHash = hash >= 0 ? s.slice(0, hash) : s;
  const q = noHash.indexOf('?');
  if (q < 0) return { path: noHash || '/', query: '' };
  return { path: noHash.slice(0, q) || '/', query: noHash.slice(q + 1) };
}

/**
 * Base path rules of FR-5-E for the request URL: T base path -> S base path ('target'), S base
 * path = legacy client ('legacy', forwarded unchanged).
 * @returns {{ mode: 'target'|'legacy', upstreamUrl: string, rewritten: boolean }}
 */
function routeOf(protocol, url) {
  const { path, query } = splitPath(url);
  const clean = trimSlash(path);
  const tBase = normBase(protocol?.target?.basePath);
  const sBase = protocol?.supported ? normBase(protocol.supported.basePath) : null;
  const same = { mode: 'target', upstreamUrl: url, rewritten: false };
  if (sBase === null || sBase === tBase) return same;
  const t = stripBase(clean, tBase);
  if (t !== null) {
    const upstreamUrl = (sBase + (t === '/' ? '' : t) || '/') + (query ? `?${query}` : '');
    return { mode: 'target', upstreamUrl, rewritten: upstreamUrl !== url };
  }
  if (stripBase(clean, sBase) !== null) return { mode: 'legacy', upstreamUrl: url, rewritten: false };
  return same;
}

/** Stable key of a JSON-RPC id (string 1 and number 1 differ). */
const idKey = (id) => `${typeof id}:${JSON.stringify(id)}`;

function errorObject(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error };
}

function rpcErrorOf(response) {
  if (!isObj(response) || !isObj(response.error)) return undefined;
  const { code, message } = response.error;
  return { code: code ?? null, message: message ?? null };
}

/** Request id kept in error answers to invalid elements (null when unusable). */
function usableId(el) {
  if (!isObj(el) || !('id' in el)) return null;
  const id = el.id;
  return typeof id === 'string' || typeof id === 'number' || id === null ? id : null;
}

/**
 * Sends one request to the Target and buffers the whole answer.
 * `connectError` is true when the connection was refused before any byte was sent (§X5 replica failover).
 * `o.start(o)` (optional) starts the upstream request instead of node:http (§X6: the ingress h2c request on a
 * listener whose serve sets http2; an http.ClientRequest-like object).
 * @returns {Promise<{ status?, headers?, body?: Buffer, error?: { code, message }, connectError?: boolean, upstreamMs: number }>}
 */
function callTarget(o) {
  return new Promise((resolve) => {
    const started = Date.now();
    let done = false;
    let upReq = null;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      o.signal?.removeEventListener?.('abort', onAbort);
      resolve({ ...r, upstreamMs: Date.now() - started });
    };
    const timer = setTimeout(() => {
      finish({ error: { code: 'upstream-timeout', message: `upstream did not respond within ${o.timeoutMs} ms` } });
      upReq?.destroy();
    }, o.timeoutMs);
    timer.unref?.();
    const onAbort = () => {
      finish({ error: { code: 'client-aborted', message: 'client closed the connection before the response completed' } });
      upReq?.destroy();
    };
    if (o.signal) {
      if (o.signal.aborted) {
        onAbort();
        return;
      }
      o.signal.addEventListener('abort', onAbort, { once: true });
    }

    const attempt = (retry) => {
      let responded = false;
      try {
        upReq = typeof o.start === 'function'
          ? o.start({ host: o.host, port: o.port, method: o.method, path: o.path, headers: o.headers, agent: o.agent })
          : http.request({ host: o.host, port: o.port, method: o.method, path: o.path, headers: o.headers, agent: o.agent, setHost: false });
      } catch (err) {
        finish({ error: { code: 'upstream-refused', message: String(err?.message || err) }, connectError: isConnectError(err) });
        return;
      }
      upReq.on('response', (upRes) => {
        responded = true;
        const chunks = [];
        let size = 0;
        upRes.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_UPSTREAM_BODY) {
            upRes.destroy();
            finish({ error: { code: 'upstream-refused', message: `upstream response exceeds ${MAX_UPSTREAM_BODY} bytes` } });
            return;
          }
          chunks.push(chunk);
        });
        upRes.on('end', () => finish({ status: upRes.statusCode, headers: upRes.headers, body: Buffer.concat(chunks) }));
        upRes.on('error', (err) => finish({ error: { code: 'upstream-refused', message: String(err?.message || err) } }));
        upRes.on('aborted', () => finish({ error: { code: 'upstream-refused', message: 'upstream aborted the response' } }));
      });
      upReq.on('error', (err) => {
        if (done) return;
        // A keep-alive socket closed by the Target while idle: the request never reached it.
        if (!retry && !responded && upReq.reusedSocket && err?.code === 'ECONNRESET') {
          attempt(true);
          return;
        }
        const message = err?.code ? `${err.code} ${o.host}:${o.port}` : String(err?.message || err);
        finish({ error: { code: 'upstream-refused', message }, connectError: !responded && isConnectError(err) });
      });
      upReq.end(o.body);
    };
    attempt(false);
  });
}

/** Parses the Target's answer into a list of response objects (null when unusable). */
function upstreamResponses(up) {
  const text = up.body ? up.body.toString('utf8') : '';
  if (!text.trim()) return [];
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (Array.isArray(doc)) return doc;
  if (isObj(doc)) return [doc];
  return null;
}

/**
 * Handles one HTTP request addressed to a JSON-RPC protocol on a 'protocol' listener.
 * The caller (ingress.js) completes ctx.rec through h.completeExchange once the returned
 * promise settles; ctx.rec becomes the 'jsonrpc' (single call) or 'jsonrpc-batch' event.
 * @param {object} ctx { req, res, rec, plan, listener, protocol, query, peerFrom, traceId,
 *   body? (Buffer: the request body when ingress already read it to select the protocol) }
 * @param {object} h Listener helpers built by startIngress (readBody, sendLocal, matcher, ...).
 * @returns {Promise<void>}
 */
export async function handleJsonRpc(ctx, h) {
  const { req, res, rec, plan, listener } = ctx;
  const protocol = ctx.protocol || null;
  const policies = plan?.policies || {};
  const rejectCode = policies.rejectResponse?.jsonrpc?.code ?? METHOD_NOT_FOUND;
  const virtual = !protocol || !protocol.supported;

  // ── body ──
  let raw;
  if (ctx.body !== undefined && ctx.body !== null) {
    raw = Buffer.isBuffer(ctx.body) ? ctx.body : Buffer.from(ctx.body);
  } else {
    const limit = Math.max(h.maxBodyOf(plan), MAX_RPC_BODY);
    const b = await h.readBody(req, rec, limit);
    if (b.aborted && res.destroyed) return;
    if (b.overflow) {
      rec.setDecision({ kind: 'jsonrpc', decision: 'reject', decidedBy: 'policy', classification: 'unknown', reason: 'payload-too-large', protocol });
      h.sendProxyError(req, res, rec, 413, 'payload-too-large', `request body exceeds ${limit} bytes`, h.responseHeaders(plan, rec, 'reject'));
      return;
    }
    raw = b.body;
  }

  const send = (status, body, decision, extra = {}) => {
    if (res.destroyed) {
      rec.setError('client-aborted', 'client closed the connection before the response completed');
      return null;
    }
    const headers = { ...extra, ...h.responseHeaders(plan, rec, decision) };
    let out;
    if (NO_BODY_STATUS.has(status) || body === undefined) {
      delete headers['content-length'];
      delete headers['content-type'];
      out = { status, headers, body: undefined };
    } else {
      if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
      out = { status, headers, body };
    }
    h.sendLocal(req, res, rec, out);
    return headers;
  };

  /** Answers the whole request with one protocol-level error (parse error, invalid request). */
  const failWhole = (code, message, reason, rpcId) => {
    const decision = 'reject';
    rec.setDecision({ kind: 'jsonrpc', decision, decidedBy: 'policy', classification: 'unknown', reason, protocol });
    if (rpcId !== undefined) rec.event.request.rpcId = rpcId;
    const response = errorObject(rpcId ?? null, code, message);
    rec.setRpcError({ code, message });
    rec.setTiming({ upstreamMs: 0, simulatedDelayMs: 0 });
    send(200, Buffer.from(JSON.stringify(response)), decision);
  };

  let doc;
  try {
    doc = JSON.parse(raw.toString('utf8'));
  } catch {
    failWhole(PARSE_ERROR, 'Parse error', 'parse-error');
    return;
  }
  const isBatch = Array.isArray(doc);
  if (isBatch && doc.length === 0) {
    failWhole(INVALID_REQUEST, 'Invalid Request', 'invalid-request');
    return;
  }

  const route = routeOf(protocol, req.url);
  const legacy = route.mode === 'legacy';
  const validateParams = policies.validateRequests !== 'off';
  const enforceParams = policies.validateRequests === 'enforce';
  const enforceAuth = policies.enforceAuth === true;
  const authorized = hasAuthorization(req.headers);
  const swapping = isSwapping(h);
  const random = typeof h.random === 'function' ? h.random : undefined;
  const strict = policies.strictTransform === true;
  const enumMap = isObj(policies.enumMap) ? policies.enumMap : {};
  const targetModels = protocol?.targetModels || [];
  const supportedModels = protocol?.supportedModels || [];

  /** Turns an element into a policy rejection answered with a JSON-RPC error (not forwarded). */
  const refuse = (item, code, message, reason, data) => {
    const m = item.match;
    m.decision = 'reject';
    m.decidedBy = 'policy';
    m.reason = reason;
    delete m.rewritePath;
    item.refused = true;
    item.error = { code: reason, message };
    item.response = item.hasId ? errorObject(item.id, code, message, data) : null;
  };

  // ── per-element decisions ──
  const items = (isBatch ? doc : [doc]).map((el, index) => {
    const item = { index, el, response: null, validation: [], error: null, upstreamMs: 0, delayMs: 0 };
    const valid = isObj(el) && el.jsonrpc === '2.0' && typeof el.method === 'string' && el.method !== '';
    if (!valid) {
      item.valid = false;
      item.hasId = true;
      item.id = usableId(el);
      item.match = {
        decision: 'reject',
        decidedBy: 'policy',
        classification: 'unknown',
        reason: 'invalid-request',
        operationKey: isObj(el) && typeof el.method === 'string' ? el.method : null,
      };
      item.response = errorObject(item.id, INVALID_REQUEST, 'Invalid Request');
      return item;
    }
    item.valid = true;
    item.hasId = 'id' in el;
    item.id = item.hasId ? el.id : undefined;
    let m;
    try {
      m = { ...h.matcher.matchRpc(protocol, el.method) };
    } catch (err) {
      m = { key: el.method, operation: null, decision: policies.unknownPolicy || 'bypass', classification: 'unknown', decidedBy: 'policy', reason: 'matcher-error' };
      item.error = { code: 'matcher-error', message: String(err?.message || err) };
    }
    const key = m.key ?? el.method;
    if (m.decision === 'passthrough') m.decision = 'bypass';
    // The matcher reports 'adapt' operations as 'bypass' (§E); the plan operation keeps 'adapt' (§P1).
    if (m.decision === 'bypass' && m.operation?.decision === 'adapt') m.decision = 'adapt';
    if (m.decision === 'adapt' && !(m.operation?.target && m.operation?.supported)) m.decision = 'bypass';
    if (legacy) {
      // Legacy (S base path) clients talk S: known methods are forwarded per legacyPathPolicy.
      m.legacyPath = true;
      if ((policies.legacyPathPolicy || 'bypass') === 'reject') {
        m.decision = 'reject';
        m.decidedBy = 'policy';
        m.reason = 'legacy-path';
      } else if (m.operation) {
        m.decision = 'bypass';
        m.decidedBy = 'policy';
      } else if (m.decision === 'adapt') {
        m.decision = 'bypass';
      }
    }
    // Unknown methods can only be bypassed or rejected; a simulation needs the T method spec.
    if (m.decision === 'simulate' && !m.operation?.target) {
      m.decision = 'reject';
      if (!m.operation) m.decidedBy = 'policy';
    }
    if (m.decision !== 'bypass' && m.decision !== 'adapt' && m.decision !== 'simulate') m.decision = 'reject';
    // Virtual services never contact a Target.
    if (virtual && (m.decision === 'bypass' || m.decision === 'adapt')) {
      m.decision = 'reject';
      m.decidedBy = 'policy';
      m.reason = m.reason || 'virtual-service';
    }
    m.operationKey = key;
    m.routeKey = m.operation?.routeKey ?? key;
    if ((m.decision === 'bypass' || m.decision === 'adapt') && route.rewritten) m.rewritePath = route.upstreamUrl;
    item.match = m;

    // Request validation (FR-6.8; §X5 enforce): T method params, S for legacy calls.
    if (validateParams && m.operation) {
      const against = legacy ? 'supported' : 'target';
      const spec = legacy ? m.operation.supported : m.operation.target;
      const models = legacy ? supportedModels : targetModels;
      if (spec) {
        try {
          for (const v of validateRpcParams(spec, el.params, { models })) item.validation.push({ against, ...v });
        } catch (err) {
          item.validation.push({ against, where: 'request', skipped: true, reason: 'error', message: String(err?.message || err) });
        }
      }
    }

    if (m.decision === 'reject') {
      // Out-of-scope methods (§P2, scopePolicy 'reject') answer -32601 whatever rejectResponse says.
      if (m.outOfScope && m.scopePolicy !== 'unknown') item.rejectCode = m.rpcCode ?? METHOD_NOT_FOUND;
      return item;
    }
    const op = m.operation;
    // §X6 enforceAuth: the T method requires auth and the call carries no Authorization header.
    if (enforceAuth && op && !authorized && rpcRequiresAuth(op.target || op.supported, protocol)) {
      refuse(item, UNAUTHORIZED, 'Unauthorized', 'unauthenticated');
      return item;
    }
    // §X5 enforce: invalid params are answered -32602 and never forwarded.
    if (enforceParams && op) {
      const violations = item.validation
        .filter((v) => !v.skipped)
        .map(({ where, path, message }) => ({ where, path, message }));
      if (violations.length) {
        refuse(item, INVALID_PARAMS, 'Invalid params', 'request-invalid', { violations });
        item.error = { code: 'request-invalid', message: `${violations.length} param violation(s)` };
        return item;
      }
    }
    // §X7 swapping: the Target is being replaced; forwarded elements are refused, simulate keeps working.
    if (swapping && (m.decision === 'bypass' || m.decision === 'adapt')) {
      refuse(item, SWAPPING, 'swapping', 'swapping');
      item.error = { code: 'swapping', message: 'the Target is being swapped' };
      return item;
    }
    if (op) {
      // §X2 latency / faults (simulate, bypass and adapt elements).
      item.delayMs = delayFor(op, random);
      const fault = faultFor(op, 'jsonrpc', random);
      if (fault) {
        item.fault = true;
        item.error = { ...fault.error };
        item.response = item.hasId ? { jsonrpc: '2.0', id: item.id, error: { ...fault.rpcError } } : null;
      }
    }
    return item;
  });

  // ── simulate / reject ──
  for (const item of items) {
    if (!item.valid || item.refused || item.fault) continue;
    const m = item.match;
    if (m.decision === 'simulate') {
      const op = m.operation;
      const stubs = Array.isArray(op.stubs) ? op.stubs : [];
      try {
        item.response = h.synthesizeRpc(op.target, item.el, { models: targetModels, stubs, headers: req.headers, query: ctx.query });
      } catch (err) {
        item.error = { code: 'simulate-failed', message: String(err?.message || err) };
        item.response = item.hasId ? errorObject(item.id, INTERNAL_ERROR, 'simulate-failed') : null;
      }
      if (!item.hasId) item.response = null;
      if (stubs.length) {
        const picked = chooseStub(stubs, { headers: req.headers, query: ctx.query, body: item.el.params });
        if (picked) item.stub = stubs.indexOf(picked);
      }
    } else if (m.decision === 'reject') {
      item.response = item.hasId ? errorObject(item.id, item.rejectCode ?? rejectCode, 'Method not found') : null;
    }
  }

  // ── adapt: params T -> S ──
  const forwarded = items.filter((i) => i.valid && !i.refused && !i.fault && (i.match.decision === 'bypass' || i.match.decision === 'adapt'));
  for (const item of forwarded) {
    item.out = item.el;
    if (item.match.decision !== 'adapt') continue;
    const op = item.match.operation;
    item.transform = [];
    try {
      const p = adaptParams(item.el.params, op.target, op.supported, { models: supportedModels, enumMap, strict });
      if (p.present) {
        item.out = { ...item.el, params: p.value };
        item.transform.push(...p.transform);
      }
    } catch (err) {
      item.transform.push({ path: 'params', action: 'failed', reason: String(err?.message || err) });
    }
  }
  const adapting = forwarded.some((i) => i.match.decision === 'adapt');

  // ── latency: local answers and forwarded calls wait concurrently ──
  const maxDelay = (list) => list.reduce((mx, i) => Math.max(mx, i.delayMs || 0), 0);
  const forwardedSet = new Set(forwarded);
  const localDelay = maxDelay(items.filter((i) => !forwardedSet.has(i)));
  const forwardDelay = maxDelay(forwarded);
  const appliedDelay = Math.max(localDelay, forwardDelay);

  // ── bypass / adapt: one request to the Target ──
  let relay = null;
  let upstreamError = null;
  let upstreamMs = 0;
  const forwardAll = async () => {
    await sleep(forwardDelay);
    if (res.destroyed) {
      upstreamError = { code: 'client-aborted', message: 'client closed the connection before the response completed' };
      for (const item of forwarded) {
        item.error = { ...upstreamError };
        item.response = null;
      }
      return;
    }
    // Plain bypass of every element: the Target's answer goes back to the client unchanged.
    const whole = forwarded.length === items.length && !adapting;
    // The original body when every element is forwarded as is; else the forwarded elements, in
    // batch form whenever the client sent a batch (even a single element).
    const payload = whole ? raw : Buffer.from(JSON.stringify(isBatch ? forwarded.map((i) => i.out) : forwarded[0].out));
    const headers = h.upstreamRequestHeaders(req.headers, { 'x-air-trace-id': rec.traceId });
    delete headers['transfer-encoding'];
    delete headers['accept-encoding'];
    headers['content-length'] = String(payload.length);
    if (!headers['content-type']) headers['content-type'] = 'application/json';
    const ac = new AbortController();
    const onClose = () => {
      if (!res.writableFinished) ac.abort();
    };
    res.on('close', onClose);
    // §X5: Target replicas (round-robin, connect-error failover, rec.target) through the ingress helper.
    const viaTargets = typeof h.viaTargets === 'function' ? h.viaTargets : (r, port, fn) => fn({ host: h.targetHost, port });
    // §X6: on a listener whose serve sets http2 the call goes upstream over h2c (ingress session pool).
    const start = h.h2 && typeof h.startUpstreamRequest === 'function' ? (o) => h.startUpstreamRequest(o, h.h2) : undefined;
    const up = await viaTargets(rec, listener?.targetPort, (t) => callTarget({
      host: t.host,
      port: t.port,
      method: req.method || 'POST',
      path: route.upstreamUrl,
      headers,
      body: payload,
      agent: h.agent,
      start,
      timeoutMs: h.upstreamTimeoutOf(plan),
      signal: ac.signal,
    }));
    res.removeListener('close', onClose);
    upstreamMs = up.upstreamMs;

    if (up.error) {
      upstreamError = up.error;
      for (const item of forwarded) {
        item.error = { ...up.error };
        item.upstreamMs = upstreamMs;
        item.response = item.hasId ? errorObject(item.id, INTERNAL_ERROR, up.error.code) : null;
      }
      return;
    }
    const list = upstreamResponses(up);
    const encoded = String(up.headers?.['content-encoding'] || 'identity').toLowerCase() !== 'identity';
    if (whole) relay = up;
    const used = new Set();
    const batchError = (list || []).find((r) => isObj(r) && r.id === null && isObj(r.error));
    for (const item of forwarded) {
      item.upstreamMs = upstreamMs;
      if (!item.hasId) continue;
      let found = null;
      if (list && !encoded) {
        const k = idKey(item.id);
        const at = list.findIndex((r, i) => !used.has(i) && isObj(r) && 'id' in r && idKey(r.id) === k);
        if (at >= 0) {
          used.add(at);
          found = list[at];
        }
      }
      if (!found && batchError) found = { jsonrpc: '2.0', id: item.id, error: batchError.error };
      if (found) {
        item.response = found;
      } else if (relay) {
        // The client gets the Target's answer as is: nothing to attribute to this element.
        item.response = null;
      } else {
        item.response = errorObject(item.id, INTERNAL_ERROR, 'upstream-invalid-response');
        item.error = { code: 'upstream-invalid', message: `Target answer has no response for id ${JSON.stringify(item.id)} (HTTP ${up.status})` };
        if (item.transform && encoded) item.transform.push({ path: 'result', action: 'failed', reason: 'encoded' });
      }
      const op = item.match.operation;
      const adapt = item.match.decision === 'adapt';
      // Result validation (log only): S, or T for declared-extra operations (validateAgainst); legacy and
      // adapt -> S (the Target's own answer, before the S -> T conversion).
      if (op && found && 'result' in found && !encoded) {
        let against = legacy || adapt ? 'supported' : op.validateAgainst === 'target' ? 'target' : 'supported';
        if (against === 'supported' && !op.supported) against = 'target';
        const spec = against === 'supported' ? op.supported : op.target;
        const models = against === 'supported' ? supportedModels : targetModels;
        if (spec) {
          try {
            for (const v of validateRpcResult(spec, found.result, { models })) item.validation.push({ against, ...v });
          } catch (err) {
            item.validation.push({ against, where: 'response', skipped: true, reason: 'error', message: String(err?.message || err) });
          }
        }
      }
      // §X4 adapt: result S -> T.
      if (adapt && found && 'result' in found && isObj(found) && !encoded) {
        try {
          const r = adaptResult(found.result, op.target, { models: targetModels, enumMap, strict });
          item.response = { ...found, result: r.value };
          item.transform.push(...r.transform);
        } catch (err) {
          item.transform.push({ path: 'result', action: 'failed', reason: String(err?.message || err) });
        }
      }
    }
  };
  await Promise.all([sleep(localDelay), forwarded.length ? forwardAll() : null]);

  // ── merge and answer ──
  const responses = items.filter((i) => i.response).map((i) => i.response);
  const forwardDecision = forwarded.length && forwarded.every((i) => i.match.decision === 'adapt') ? 'adapt' : 'bypass';
  const decision = isBatch ? (forwarded.length ? forwardDecision : items[0].match.decision) : items[0].match.decision;
  let sent;
  if (relay) {
    const headers = h.downstreamResponseHeaders(relay.headers || {});
    sent = send(relay.status, relay.body || Buffer.alloc(0), decision, headers);
  } else if (!responses.length) {
    sent = send(204, undefined, decision);
  } else {
    sent = send(200, Buffer.from(JSON.stringify(isBatch ? responses : responses[0])), decision);
  }
  const status = relay ? relay.status : responses.length ? 200 : 204;
  if (upstreamError) rec.setError(upstreamError.code, upstreamError.message);
  rec.setTiming({ upstreamMs, simulatedDelayMs: appliedDelay });

  const protoFields = { protocol, protocolId: protocol?.protocolId, protocolType: protocol?.type || 'jsonrpc' };
  if (!isBatch) {
    const item = items[0];
    rec.setDecision({ ...item.match, ...protoFields, kind: 'jsonrpc' });
    if (item.hasId) rec.event.request.rpcId = item.id ?? null;
    const rpcError = rpcErrorOf(item.response);
    if (rpcError) rec.setRpcError(rpcError);
    if (item.validation.length) rec.setValidation(item.validation);
    if (item.error && !upstreamError) rec.setError(item.error.code, item.error.message);
    if (item.stub !== undefined) rec.event.stub = item.stub;
    if (item.transform?.length && typeof rec.setTransform === 'function') rec.setTransform(item.transform);
    return;
  }

  // Batch container: decision of the header; classification of the representative element.
  const rep = forwarded[0] || items[0];
  rec.setDecision({
    kind: 'jsonrpc-batch',
    decision,
    classification: rep.match.classification,
    decidedBy: rep.match.decidedBy,
    reason: rep.match.reason,
    ...protoFields,
    declared: false,
  });

  const capture = h.capture;
  const { path, query } = splitPath(req.url);
  const elementRecs = [];
  for (const item of items) {
    let erec;
    try {
      erec = capture.startEvent({
        kind: 'jsonrpc',
        direction: 'ingress',
        peer: rec.event.peer,
        traceId: rec.traceId,
        batchId: rec.event._id,
        ...(rec.event.target && forwarded.includes(item) && { target: rec.event.target }),
        // Transport fields of the client request (§X6 http, §X7 tls, §X3 listener), like the container.
        httpVersion: req.httpVersion,
        ...(rec.event.tls && { tls: rec.event.tls }),
        ...(rec.event.listener && { listener: rec.event.listener }),
        request: {
          method: req.method || 'POST',
          path,
          query,
          headers: req.headers,
          body: item.el,
          rpcId: item.hasId ? (item.id === undefined ? null : item.id) : undefined,
        },
      });
    } catch {
      continue;
    }
    erec.setDecision({ ...item.match, ...protoFields });
    erec.setResponse({
      status,
      headers: sent || {},
      body: item.response ?? undefined,
      rpcError: rpcErrorOf(item.response),
    });
    if (item.validation.length) erec.setValidation(item.validation);
    if (item.error) erec.setError(item.error.code, item.error.message);
    erec.setTiming({ upstreamMs: item.upstreamMs, simulatedDelayMs: item.delayMs || 0 });
    if (item.stub !== undefined) erec.event.stub = item.stub;
    if (item.transform?.length && typeof erec.setTransform === 'function') erec.setTransform(item.transform);
    elementRecs.push(erec);
  }
  for (const erec of elementRecs) await h.completeExchange(erec);
}
