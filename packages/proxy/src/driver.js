// Conformance driver: executes a conformance job against the target module.
import { uuidv7 } from '@airsim/shared/events';
import { WebSocket } from 'ws';
import { sampleValue, wrapEnvelope, DEFAULT_WIRE } from 'protocol-designer/wire';
import { createValidator, validateRpcResult } from './validate.js';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function deepMerge(base, over) {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? deepMerge(out[k], v) : v;
  return out;
}

function buildPath(op, fixtures) {
  // A config fixture's request.path is a concrete path relative to the base path.
  if (typeof fixtures.path === 'string') {
    return /\{[^}]+\}/.test(fixtures.path) ? null : `${op.basePath || ''}${fixtures.path}`;
  }
  const params = (op.target && op.target.parameters) || [];
  const values = fixtures.path || {};
  for (const p of params) {
    if (p.in === 'path' && (values[p.name] === undefined || values[p.name] === null)) return null;
  }
  const path = String(op.path).replace(/\{([^}]+)\}/g, (m, name) => {
    const v = values[name];
    return v === undefined || v === null ? m : encodeURIComponent(String(v));
  });
  if (/\{[^}]+\}/.test(path)) return null;
  return `${op.basePath || ''}${path}`;
}

function buildRequest(op, job, traceId) {
  const fixtures = op.fixtures || {};
  const target = op.target || {};
  const path = buildPath(op, fixtures);
  if (path === null) return null;
  const models = op.models || [];
  const query = new URLSearchParams();
  const headers = {};
  const fq = fixtures.query || {};
  const fh = fixtures.headers || {};
  for (const p of target.parameters || []) {
    if (p.in === 'query') {
      let v = fq[p.name];
      if (v === undefined && p.required) v = sampleValue(p.schema, models);
      if (v === undefined || v === null) continue;
      for (const item of Array.isArray(v) ? v : [v]) query.append(p.name, String(item));
    } else if (p.in === 'header') {
      let v = fh[p.name];
      if (v === undefined && p.required) v = sampleValue(p.schema, models);
      if (v !== undefined && v !== null) headers[p.name] = String(v);
    }
  }
  for (const [k, v] of Object.entries(fq)) if (!query.has(k)) for (const i of Array.isArray(v) ? v : [v]) query.append(k, String(i));
  Object.assign(headers, fh, (op.auth && op.auth.headers) || (job.auth && job.auth.headers) || {});
  headers['x-air-trace-id'] = traceId;
  let body;
  const rb = target.requestBody;
  if (rb && rb.schema) {
    const sample = sampleValue(rb.schema, models);
    body = JSON.stringify(deepMerge(sample, fixtures.body));
    headers['Content-Type'] = rb.contentType || 'application/json';
  } else if (fixtures.body !== undefined) {
    body = JSON.stringify(fixtures.body);
    headers['Content-Type'] = 'application/json';
  }
  const qs = query.toString();
  return { path: qs ? `${path}?${qs}` : path, headers, body };
}

// ── JSON-RPC (§X13) ──────────────────────────────────────────────────────────

let rpcSeq = 0;

/** Params of a call: by-name object (or by-position array) of the required T params' samples + fixture body. */
function rpcParams(op) {
  const target = op.target || {};
  const models = op.models || [];
  const defs = (target.params || []).filter((p) => p && typeof p.name === 'string');
  const fx = (op.fixtures || {}).body;
  if (Array.isArray(fx)) return fx;
  const byPosition = (target.paramStructure || op.paramStructure) === 'by-position';
  if (byPosition) {
    const list = [];
    for (const p of defs) {
      if (!p.required) break;
      list.push(isObj(fx) && fx[p.name] !== undefined ? fx[p.name] : sampleValue(p.schema, models, p.name));
    }
    return list;
  }
  const out = {};
  for (const p of defs) if (p.required) out[p.name] = sampleValue(p.schema, models, p.name);
  return isObj(fx) ? deepMerge(out, fx) : out;
}

/** Wraps a violation-free failure message in the result `violations` shape. */
const violation = (path, message) => [{ where: 'response', path, message }];

async function runRpcOperation(op, job, dest, traceId) {
  const target = op.target || {};
  const notification = target.notification === true;
  const id = notification ? undefined : `cf-${++rpcSeq}`;
  const call = { jsonrpc: '2.0', ...(id !== undefined && { id }), method: op.rpcMethod || target.name || op.key, params: rpcParams(op) };
  const fx = op.fixtures || {};
  const headers = {
    ...(fx.headers || {}),
    ...((op.auth && op.auth.headers) || (job.auth && job.auth.headers) || {}),
    'Content-Type': 'application/json',
    'x-air-trace-id': traceId,
  };
  const path = `${op.basePath || ''}` || '/';
  try {
    const res = await fetch(`http://${dest.host}:${op.port ?? dest.port}${path.startsWith('/') ? path : `/${path}`}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(call),
      redirect: 'manual',
      signal: AbortSignal.timeout(op.timeoutMs || dest.timeoutMs),
    });
    const text = Buffer.from(await res.arrayBuffer()).toString('utf8');
    if (res.status === 401 || res.status === 403) return { status: 'failed', reason: 'auth' };
    if (notification) {
      // A notification has no result to check: the server must accept it without answering.
      return res.status >= 200 && res.status < 300 ? { status: 'inconclusive', reason: 'notification' } : { status: 'failed', reason: 'status-mismatch' };
    }
    let doc;
    try {
      doc = JSON.parse(text);
    } catch {
      return { status: 'failed', reason: 'schema-violation', violations: violation('', 'response body is not valid JSON') };
    }
    if (Array.isArray(doc)) doc = doc.find((d) => isObj(d) && d.id === id) ?? doc[0];
    if (!isObj(doc) || doc.jsonrpc !== '2.0') {
      return { status: 'failed', reason: 'schema-violation', violations: violation('', 'response is not a JSON-RPC 2.0 response') };
    }
    if (doc.error !== undefined && doc.error !== null) {
      const e = isObj(doc.error) ? doc.error : {};
      return { status: 'failed', reason: 'rpc-error', violations: violation('/error', `${e.code ?? 'error'}: ${e.message ?? ''}`.trim()) };
    }
    if (!('result' in doc)) return { status: 'failed', reason: 'schema-violation', violations: violation('/result', 'result is missing') };
    if (doc.id !== id) return { status: 'failed', reason: 'schema-violation', violations: violation('/id', `id ${JSON.stringify(doc.id)} does not match the request id`) };
    const violations = validateRpcResult(target, doc.result, { models: op.models || [] });
    return violations.length ? { status: 'failed', reason: 'schema-violation', violations } : { status: 'passed' };
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return { status: 'failed', reason: timedOut ? 'timeout' : 'error' };
  }
}

// ── WebSocket (§X13) ─────────────────────────────────────────────────────────

const AUTH_CLOSE_CODES = new Set([1008, 4401, 4403]);

/** Concrete channel path from the fixtures of the channel's operations; null when a path param has no value. */
function channelPath(channel, group) {
  if (!/\{[^}]+\}/.test(channel)) return channel;
  for (const op of group) {
    const fp = (op.fixtures || {}).path;
    if (typeof fp === 'string' && fp && !/\{[^}]+\}/.test(fp)) return fp;
    if (isObj(fp)) {
      const path = channel.replace(/\{([^}]+)\}/g, (m, name) => (fp[name] === undefined || fp[name] === null ? m : encodeURIComponent(String(fp[name]))));
      if (!/\{[^}]+\}/.test(path)) return path;
    }
  }
  return null;
}

/** Parses a frame with the wire settings: { name, payload } or null. */
function parseFrame(text, wire, replyName) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  const w = { ...DEFAULT_WIRE, ...(wire || {}) };
  if (w.envelope === 'none') return { name: replyName, payload: doc };
  if (!isObj(doc) || typeof doc[w.typeField] !== 'string') return null;
  if (w.envelope === 'flat') {
    const payload = { ...doc };
    delete payload[w.typeField];
    return { name: doc[w.typeField], payload };
  }
  return { name: doc[w.typeField], payload: doc[w.dataField] };
}

/** Opens a client connection; resolves { ws, inbox } or { error: { reason } }. */
function openSocket(url, headers, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const ws = new WebSocket(url, { headers, handshakeTimeout: timeoutMs });
    const inbox = { frames: [], waiter: null, closed: null };
    const timer = setTimeout(() => {
      ws.terminate();
      finish({ error: { reason: 'timeout' } });
    }, timeoutMs);
    ws.on('unexpected-response', (req, res) => {
      res.resume();
      ws.terminate();
      finish({ error: { reason: res.statusCode === 401 || res.statusCode === 403 ? 'auth' : 'handshake-failed' } });
    });
    ws.on('error', () => finish({ error: { reason: 'error' } }));
    ws.on('open', () => finish({ ws, inbox }));
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      inbox.frames.push(String(data));
      inbox.waiter?.();
    });
    ws.on('close', (code) => {
      inbox.closed = { code };
      inbox.waiter?.();
    });
  });
}

/** Waits for the next frame named `name`: { payload } | { closed: code } | { timeout: true }. */
function waitForFrame(inbox, name, wire, timeoutMs) {
  return new Promise((resolve) => {
    const check = () => {
      while (inbox.frames.length) {
        const f = parseFrame(inbox.frames.shift(), wire, name);
        if (f && f.name === name) return done({ payload: f.payload });
      }
      if (inbox.closed) return done({ closed: inbox.closed.code });
      return false;
    };
    const done = (v) => {
      clearTimeout(timer);
      inbox.waiter = null;
      resolve(v);
      return true;
    };
    const timer = setTimeout(() => done({ timeout: true }), timeoutMs);
    inbox.waiter = check;
    check();
  });
}

const sendFrame = (ws, name, payload, wire) => ws.send(JSON.stringify(wrapEnvelope(name, payload, { ...DEFAULT_WIRE, ...(wire || {}) })));

/** Sample of a message payload merged with an override object. */
function messagePayload(schema, models, ...overrides) {
  let payload = schema ? sampleValue(schema, models) : {};
  for (const o of overrides) if (o !== undefined && o !== null) payload = deepMerge(payload, structuredClone(o));
  return payload;
}

/** Runs every client message of one channel on a single connection; returns results in group order. */
async function runWsChannel(channel, group, job, dest) {
  const first = group[0];
  const traceId = uuidv7();
  const out = (status) => group.map(() => ({ ...status, traceId }));
  const concrete = channelPath(channel, group);
  if (concrete === null) return out({ status: 'skipped', reason: 'no-fixture' });
  const timeoutMs = first.timeoutMs || dest.timeoutMs;
  const auth = first.auth || job.auth || {};
  const headers = { ...((auth && auth.headers) || {}), 'x-air-trace-id': traceId };
  const url = `ws://${dest.host}:${first.port ?? dest.port}${first.basePath || ''}${concrete}`;
  const opened = await openSocket(url, headers, timeoutMs);
  if (opened.error) return out({ status: 'failed', reason: opened.error.reason });
  const { ws, inbox } = opened;
  const wire = first.wire || {};
  const models = first.models || [];
  const results = [];
  const closedReason = (code) => (AUTH_CLOSE_CODES.has(code) ? 'auth' : 'connection-closed');
  try {
    const wsAuth = auth.ws;
    if (wsAuth && wsAuth.name) {
      sendFrame(ws, wsAuth.name, messagePayload(wsAuth.schema, models, wsAuth.payload), wire);
      // The auth message's own channel answers it: wait for that reply before the first case.
      if (wsAuth.reply && wsAuth.channel === channel) {
        const r = await waitForFrame(inbox, wsAuth.reply, wire, timeoutMs);
        if (r.closed !== undefined) return out({ status: 'failed', reason: closedReason(r.closed) });
      }
    }
    for (const op of group) {
      if (inbox.closed) {
        results.push({ status: 'failed', reason: closedReason(inbox.closed.code), traceId });
        continue;
      }
      const target = op.target || {};
      const reply = op.reply || { name: target.reply, payload: null };
      const isAuthMessage = wsAuth && wsAuth.channel === channel && wsAuth.name === (op.message || target.name);
      const payload = messagePayload(target.payload, models, isAuthMessage ? wsAuth.payload : undefined, (op.fixtures || {}).wsPayload);
      inbox.frames.length = 0;
      sendFrame(ws, op.message || target.name, payload, wire);
      const r = await waitForFrame(inbox, reply.name, wire, op.timeoutMs || timeoutMs);
      if (r.timeout) {
        results.push({ status: 'failed', reason: 'timeout', traceId });
        continue;
      }
      if (r.closed !== undefined) {
        results.push({ status: 'failed', reason: closedReason(r.closed), traceId });
        continue;
      }
      const violations = reply.payload
        ? validateRpcResult({ name: reply.name, params: [], result: { schema: reply.payload } }, r.payload, { models })
          .map((v) => ({ ...v, path: String(v.path || '').replace(/^\/result/, '') || '/' }))
        : [];
      results.push(violations.length ? { status: 'failed', reason: 'schema-violation', violations, traceId } : { status: 'passed', traceId });
    }
  } finally {
    try {
      ws.close(1000);
    } catch {
      ws.terminate();
    }
  }
  return results;
}

/**
 * Conformance driver: executes a conformance job against the target module.
 * Operations without `kind` (or `kind: 'endpoint'`) are REST; `kind: 'method'` JSON-RPC and
 * `kind: 'message'` WebSocket client messages (§X13).
 * @param {object} job Conformance job description.
 * @param {object} deps { cfg, plan, validator, ... }.
 * @returns {Promise<object>} Conformance result.
 */
export async function runConformance(job, deps = {}) {
  const { port } = job.destination;
  const simIp = job.destination.simIp ?? job.destination.host;
  const timeoutMs = job.timeoutMs || 10000;
  const all = job.operations || [];
  const isRest = (o) => !o.kind || o.kind === 'endpoint';
  const restOps = all.filter(isRest);
  const ordered = job.includeUnsafe
    ? [
      ...restOps.filter((o) => String(o.method).toUpperCase() === 'POST'),
      ...restOps.filter((o) => String(o.method).toUpperCase() !== 'POST'),
      ...all.filter((o) => !isRest(o)),
    ]
    : all;
  const results = [];
  const validators = new Map();
  const dest = { host: simIp, port, timeoutMs };
  const doneChannels = new Set();
  const resultOf = (op, r, traceId) => ({ operation: op.key, ...(op.protocolId != null && { protocolId: op.protocolId }), ...r, traceId: r.traceId ?? traceId });
  for (const op of ordered) {
    if (op.kind === 'method') {
      const traceId = uuidv7();
      if (op.safe === false && !job.includeUnsafe) results.push(resultOf(op, { status: 'skipped', reason: 'unsafe-skipped' }, traceId));
      else results.push(resultOf(op, await runRpcOperation(op, job, dest, traceId), traceId));
      continue;
    }
    if (op.kind === 'message') {
      const channelKey = `${op.protocolId ?? ''}|${op.channel}`;
      if (doneChannels.has(channelKey)) continue;
      doneChannels.add(channelKey);
      const group = ordered.filter((o) => o.kind === 'message' && `${o.protocolId ?? ''}|${o.channel}` === channelKey);
      const runnable = group.filter((o) => o.safe !== false || job.includeUnsafe);
      const byOp = new Map();
      for (const o of group) if (!runnable.includes(o)) byOp.set(o, { status: 'skipped', reason: 'unsafe-skipped', traceId: uuidv7() });
      if (runnable.length) {
        let list;
        try {
          list = await runWsChannel(op.channel, runnable, job, dest);
        } catch {
          list = runnable.map(() => ({ status: 'failed', reason: 'error', traceId: uuidv7() }));
        }
        runnable.forEach((o, i) => byOp.set(o, list[i]));
      }
      for (const o of group) results.push(resultOf(o, byOp.get(o)));
      continue;
    }
    // REST endpoint (unchanged).
    const traceId = uuidv7();
    const operation = op.key;
    // protocolId lets the server match results back to the job's operations.
    const push = (r) => results.push({ operation, ...(op.protocolId != null && { protocolId: op.protocolId }), ...r, traceId });
    if (op.safe === false && !job.includeUnsafe) {
      push({ status: 'skipped', reason: 'unsafe-skipped' });
      continue;
    }
    const req = buildRequest(op, job, traceId);
    if (!req) {
      push({ status: 'skipped', reason: 'no-fixture' });
      continue;
    }
    // Validate against the job's target models. deps.validator belongs to the driver proxy's own
    // plan (no protocols), so it would accept every response.
    const models = op.models || [];
    if (!validators.has(models)) validators.set(models, createValidator(models));
    const validator = validators.get(models);
    try {
      const res = await fetch(`http://${simIp}:${port}${req.path}`, {
        method: String(op.method).toUpperCase(),
        headers: req.headers,
        body: req.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(op.timeoutMs || timeoutMs),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const status = res.status;
      if (status === 401 || status === 403) {
        push({ status: 'failed', reason: 'auth' });
        continue;
      }
      const defined = ((op.target && op.target.responses) || []).some((r) => String(r.status) === String(status));
      if (!defined) {
        push({ status: 'failed', reason: 'status-mismatch' });
        continue;
      }
      const violations = validator
        .validateResponse({ key: op.key, target: op.target }, status, res.headers.get('content-type'), buf, {})
        .filter((v) => !v.skipped);
      if (violations.length) push({ status: 'failed', reason: 'schema-violation', violations });
      else if (status >= 200 && status < 300) push({ status: 'passed' });
      else push({ status: 'inconclusive', reason: 'non-2xx-defined' });
    } catch (err) {
      const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      push({ status: 'failed', reason: timedOut ? 'timeout' : 'error' });
    }
  }
  return { results };
}
