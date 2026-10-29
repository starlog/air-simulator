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
import http from 'node:http';
import { validateRpcParams, validateRpcResult } from './validate.js';

/** Minimum request body accepted for JSON-RPC (the capture limit may be smaller). */
const MAX_RPC_BODY = 10 * 1024 * 1024;
/** Largest Target response buffered for merging. */
const MAX_UPSTREAM_BODY = 64 * 1024 * 1024;
const NO_BODY_STATUS = new Set([204, 304]);

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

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

function errorObject(id, code, message) {
  return { jsonrpc: '2.0', id: id === undefined ? null : id, error: { code, message } };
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
 * @returns {Promise<{ status?, headers?, body?: Buffer, error?: { code, message }, upstreamMs: number }>}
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
      upReq = http.request({ host: o.host, port: o.port, method: o.method, path: o.path, headers: o.headers, agent: o.agent, setHost: false });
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
        finish({ error: { code: 'upstream-refused', message } });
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

  // ── per-element decisions ──
  const items = (isBatch ? doc : [doc]).map((el, index) => {
    const item = { index, el, response: null, validation: [], error: null, upstreamMs: 0 };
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
    if (m.decision === 'adapt' || m.decision === 'passthrough') m.decision = 'bypass';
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
      }
    }
    // Unknown methods can only be bypassed or rejected; a simulation needs the T method spec.
    if (m.decision === 'simulate' && !m.operation?.target) {
      m.decision = 'reject';
      if (!m.operation) m.decidedBy = 'policy';
    }
    if (m.decision !== 'bypass' && m.decision !== 'simulate') m.decision = 'reject';
    // Virtual services never contact a Target.
    if (virtual && m.decision === 'bypass') {
      m.decision = 'reject';
      m.decidedBy = 'policy';
      m.reason = m.reason || 'virtual-service';
    }
    m.operationKey = key;
    m.routeKey = m.operation?.routeKey ?? key;
    if (m.decision === 'bypass' && route.rewritten) m.rewritePath = route.upstreamUrl;
    item.match = m;

    // Request validation (FR-6.8, log only): T method params, S for legacy calls.
    if (validateParams && m.operation) {
      const against = legacy ? 'supported' : 'target';
      const spec = legacy ? m.operation.supported : m.operation.target;
      const models = legacy ? protocol?.supportedModels : protocol?.targetModels;
      if (spec) {
        try {
          for (const v of validateRpcParams(spec, el.params, { models })) item.validation.push({ against, ...v });
        } catch (err) {
          item.validation.push({ against, where: 'request', skipped: true, reason: 'error', message: String(err?.message || err) });
        }
      }
    }
    return item;
  });

  // ── simulate / reject ──
  for (const item of items) {
    if (!item.valid) continue;
    const m = item.match;
    if (m.decision === 'simulate') {
      const op = m.operation;
      try {
        item.response = h.synthesizeRpc(op.target, item.el, { models: protocol?.targetModels || [], stubs: op.stubs || [] });
      } catch (err) {
        item.error = { code: 'simulate-failed', message: String(err?.message || err) };
        item.response = item.hasId ? errorObject(item.id, INTERNAL_ERROR, 'simulate-failed') : null;
      }
      if (!item.hasId) item.response = null;
      if (Array.isArray(op.stubs) && op.stubs.length) item.stub = 0;
    } else if (m.decision === 'reject') {
      item.response = item.hasId ? errorObject(item.id, rejectCode, 'Method not found') : null;
    }
  }

  // ── bypass: one request to the Target ──
  const forwarded = items.filter((i) => i.valid && i.match.decision === 'bypass');
  let relay = null;
  let upstreamError = null;
  let upstreamMs = 0;
  if (forwarded.length) {
    const whole = forwarded.length === items.length;
    // The original body when every element is forwarded; else the bypass elements, in batch
    // form whenever the client sent a batch (even a single element).
    const payload = whole ? raw : Buffer.from(JSON.stringify(isBatch ? forwarded.map((i) => i.el) : forwarded[0].el));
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
    const up = await callTarget({
      host: h.targetHost,
      port: listener?.targetPort,
      method: req.method || 'POST',
      path: route.upstreamUrl,
      headers,
      body: payload,
      agent: h.agent,
      timeoutMs: h.upstreamTimeoutOf(plan),
      signal: ac.signal,
    });
    res.removeListener('close', onClose);
    upstreamMs = up.upstreamMs;

    if (up.error) {
      upstreamError = up.error;
      for (const item of forwarded) {
        item.error = { ...up.error };
        item.upstreamMs = upstreamMs;
        item.response = item.hasId ? errorObject(item.id, INTERNAL_ERROR, up.error.code) : null;
      }
    } else {
      const list = upstreamResponses(up);
      const encoded = String(up.headers?.['content-encoding'] || 'identity').toLowerCase() !== 'identity';
      // Every element went to the Target: its answer goes back to the client unchanged.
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
        }
        // Result validation (log only): S, or T for declared-extra operations (validateAgainst); legacy -> S.
        const op = item.match.operation;
        if (op && found && 'result' in found && !encoded) {
          let against = legacy ? 'supported' : op.validateAgainst === 'target' ? 'target' : 'supported';
          if (against === 'supported' && !op.supported) against = 'target';
          const spec = against === 'supported' ? op.supported : op.target;
          const models = against === 'supported' ? protocol?.supportedModels : protocol?.targetModels;
          if (spec) {
            try {
              for (const v of validateRpcResult(spec, found.result, { models })) item.validation.push({ against, ...v });
            } catch (err) {
              item.validation.push({ against, where: 'response', skipped: true, reason: 'error', message: String(err?.message || err) });
            }
          }
        }
      }
    }
  }

  // ── merge and answer ──
  const responses = items.filter((i) => i.response).map((i) => i.response);
  const decision = isBatch ? (forwarded.length ? 'bypass' : items[0].match.decision) : items[0].match.decision;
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
  rec.setTiming({ upstreamMs, simulatedDelayMs: 0 });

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
    erec.setTiming({ upstreamMs: item.upstreamMs, simulatedDelayMs: 0 });
    if (item.stub !== undefined) erec.event.stub = item.stub;
    elementRecs.push(erec);
  }
  for (const erec of elementRecs) await h.completeExchange(erec);
}
