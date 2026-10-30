// Conformance and scenario driver: executes conformance jobs and scenario jobs (§S16) against target modules.
import { uuidv7 } from '@airsim/shared/events';
import { WebSocket } from 'ws';
import { wrapEnvelope, DEFAULT_WIRE } from 'protocol-designer/wire';
import { sampleValue } from '@airsim/shared/sample';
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

// ── Scenarios (docs/m3-contracts.md §S16) ────────────────────────────────────

const TEMPLATE_RE = /\{\{\s*([A-Za-z_$][\w$.-]*)\s*\}\}/g;
const WHOLE_TEMPLATE_RE = /^\{\{\s*([A-Za-z_$][\w$.-]*)\s*\}\}$/;

/** Parses a JSON path ('$', '$.a.b', '$.items[0].id', "$['a b']") into segments, or null when invalid. */
function parseJsonPath(path) {
  const s = String(path ?? '').trim();
  if (!s.startsWith('$')) return null;
  const segs = [];
  let i = 1;
  while (i < s.length) {
    if (s[i] === '.') {
      const m = /^[^.[\]]+/.exec(s.slice(i + 1));
      if (!m) return null;
      segs.push(m[0]);
      i += 1 + m[0].length;
    } else if (s[i] === '[') {
      const rest = s.slice(i);
      const num = /^\[\s*(-?\d+)\s*\]/.exec(rest);
      const quoted = /^\[\s*(['"])((?:\\.|(?!\1).)*)\1\s*\]/.exec(rest);
      if (num) {
        segs.push(Number(num[1]));
        i += num[0].length;
      } else if (quoted) {
        segs.push(quoted[2].replace(/\\(.)/g, '$1'));
        i += quoted[0].length;
      } else {
        return null;
      }
    } else {
      return null;
    }
  }
  return segs;
}

/** Value at a JSON path: { found: true, value } | { found: false }. */
export function valueAtJsonPath(doc, path) {
  const segs = parseJsonPath(path);
  if (!segs) return { found: false };
  let cur = doc;
  for (const seg of segs) {
    if (cur === null || cur === undefined || typeof cur !== 'object') return { found: false };
    if (typeof seg === 'number') {
      if (!Array.isArray(cur)) return { found: false };
      const idx = seg < 0 ? cur.length + seg : seg;
      if (idx < 0 || idx >= cur.length) return { found: false };
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, seg)) return { found: false };
      cur = cur[seg];
    }
  }
  return { found: true, value: cur };
}

/** Thrown while expanding templates when a `{{var}}` has no value yet. */
class UnresolvedVariable extends Error {
  constructor(name) {
    super(`variable ${name} is not defined`);
    this.variable = name;
  }
}

function lookupVar(vars, name) {
  if (Object.prototype.hasOwnProperty.call(vars, name)) return vars[name];
  // Dotted access into a captured object: {{order.id}}.
  const parts = name.split('.');
  if (parts.length > 1 && Object.prototype.hasOwnProperty.call(vars, parts[0])) {
    const r = valueAtJsonPath(vars[parts[0]], `$.${parts.slice(1).join('.')}`);
    if (r.found) return r.value;
  }
  throw new UnresolvedVariable(name);
}

const textOf = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v));

/**
 * Expands `{{var}}` templates in a string. `raw` keeps the variable's type when the whole string is one template
 * (JSON bodies); `encode` URL-encodes substituted values (paths).
 */
function expandString(s, vars, { raw = false, encode = false } = {}) {
  if (raw) {
    const whole = WHOLE_TEMPLATE_RE.exec(s);
    if (whole) return structuredClone(lookupVar(vars, whole[1]));
  }
  return s.replace(TEMPLATE_RE, (m, name) => {
    const t = textOf(lookupVar(vars, name));
    return encode ? encodeURIComponent(t) : t;
  });
}

/** Expands templates in every string (keys untouched) of a JSON-like value. */
function expandDeep(value, vars, raw) {
  if (typeof value === 'string') return expandString(value, vars, { raw });
  if (Array.isArray(value)) return value.map((v) => expandDeep(v, vars, raw));
  if (isObj(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandDeep(v, vars, raw)]));
  return value;
}

/** Sets a header replacing any existing header of the same (case-insensitive) name. */
function setHeader(headers, name, value) {
  for (const k of Object.keys(headers)) if (k.toLowerCase() === String(name).toLowerCase()) delete headers[k];
  headers[name] = value;
}

/** Path of a step: request.path (relative to the base path, templates expanded) or the T path filled from vars. */
function scenarioPath(step, vars) {
  const base = step.basePath || '';
  const req = step.request || {};
  if (typeof req.path === 'string' && req.path !== '') {
    const p = expandString(req.path, vars, { encode: true });
    if (/\{[^}]+\}/.test(p)) return { error: 'unresolved-path' };
    if (base && (p === base || p.startsWith(`${base}/`))) return { path: p };
    return { path: `${base}${p.startsWith('/') ? '' : '/'}${p}` };
  }
  let missing = false;
  const p = String(step.path || '/').replace(/\{([^}]+)\}/g, (m, name) => {
    try {
      return encodeURIComponent(textOf(lookupVar(vars, name)));
    } catch {
      missing = true;
      return m;
    }
  });
  if (missing) return { error: 'unresolved-path' };
  return { path: `${base}${p}` };
}

/** Builds the HTTP request of a REST scenario step (templates expanded with `vars`). */
function buildScenarioRequest(step, job, vars, traceId) {
  const req = step.request || {};
  const target = step.target || {};
  const models = step.models || [];
  const resolved = scenarioPath(step, vars);
  if (resolved.error) return resolved;
  const query = new URLSearchParams();
  const fq = isObj(req.query) ? expandDeep(req.query, vars, false) : {};
  const fh = isObj(req.headers) ? expandDeep(req.headers, vars, false) : {};
  const headers = {};
  for (const [k, v] of Object.entries((step.auth && step.auth.headers) || (job.auth && job.auth.headers) || {})) setHeader(headers, k, String(v));
  const hasHeader = (name) => Object.keys(fh).some((k) => k.toLowerCase() === String(name).toLowerCase());
  for (const p of target.parameters || []) {
    // Required parameters the step does not set get a T sample (like conformance).
    if (!p.required) continue;
    if (p.in === 'query' && fq[p.name] === undefined) {
      const v = sampleValue(p.schema, models);
      if (v !== undefined && v !== null) query.append(p.name, textOf(v));
    } else if (p.in === 'header' && !hasHeader(p.name) && !Object.keys(headers).some((k) => k.toLowerCase() === p.name.toLowerCase())) {
      const v = sampleValue(p.schema, models);
      if (v !== undefined && v !== null) setHeader(headers, p.name, textOf(v));
    }
  }
  for (const [k, v] of Object.entries(fq)) {
    if (v === undefined || v === null) continue;
    for (const item of Array.isArray(v) ? v : [v]) query.append(k, textOf(item));
  }
  for (const [k, v] of Object.entries(fh)) if (v !== undefined && v !== null) setHeader(headers, k, textOf(v));
  setHeader(headers, 'x-air-trace-id', traceId);
  let body;
  const bodyOverride = req.body === undefined ? undefined : expandDeep(req.body, vars, true);
  const rb = target.requestBody;
  if (rb && rb.schema) {
    const sample = sampleValue(rb.schema, models);
    body = JSON.stringify(bodyOverride === undefined ? sample : deepMerge(sample, bodyOverride));
    if (!hasHeader('content-type')) setHeader(headers, 'Content-Type', rb.contentType || 'application/json');
  } else if (bodyOverride !== undefined) {
    body = typeof bodyOverride === 'string' ? bodyOverride : JSON.stringify(bodyOverride);
    if (!hasHeader('content-type')) setHeader(headers, 'Content-Type', 'application/json');
  }
  const qs = query.toString();
  return { path: qs ? `${resolved.path}?${qs}` : resolved.path, headers, body };
}

const jsonEqual = (a, b) => {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a);
  const kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && jsonEqual(a[k], b[k]));
};

/** Status expectation: a number/string ('201', '2xx') or a list of them; default 2xx. */
function statusMatches(expected, status) {
  if (expected === undefined || expected === null) return status >= 200 && status < 300;
  const list = Array.isArray(expected) ? expected : [expected];
  return list.some((e) => {
    const s = String(e).toLowerCase();
    if (/^[1-5]xx$/.test(s)) return Math.floor(status / 100) === Number(s[0]);
    return Number(s) === status;
  });
}

/**
 * Runs one REST step; returns the step result. `extra` (load mode, §X4): `headers` added to the request and
 * `observe({ requested, latencyMs, decision })` called once the request finished (requested false when the step
 * failed before any request was sent).
 */
async function runScenarioStep(step, job, vars, validators, extra = {}) {
  const traceId = uuidv7();
  const base = {
    step: step.index,
    operation: step.call,
    ...(step.service != null && { service: step.service }),
    ...(step.protocolId != null && { protocolId: step.protocolId }),
  };
  const done = (r) => ({ ...base, ...r, traceId });
  let req;
  try {
    req = buildScenarioRequest(step, job, vars, traceId);
  } catch (err) {
    if (err instanceof UnresolvedVariable) return done({ status: 'failed', reason: 'unresolved-variable', violations: [{ where: 'request', path: '', message: err.message }] });
    throw err;
  }
  const observe = typeof extra.observe === 'function' ? extra.observe : null;
  if (req.error) {
    observe?.({ requested: false, latencyMs: 0, decision: null });
    return done({ status: 'failed', reason: req.error });
  }
  if (isObj(extra.headers)) for (const [k, v] of Object.entries(extra.headers)) setHeader(req.headers, k, String(v));
  const dest = step.destination || job.destination || {};
  const host = dest.simIp ?? dest.host;
  const timeoutMs = step.timeoutMs || job.timeoutMs || 10000;
  let res;
  let buf;
  const sentAt = performance.now();
  try {
    res = await fetch(`http://${host}:${dest.port}${req.path}`, {
      method: String(step.method || 'GET').toUpperCase(),
      headers: req.headers,
      body: req.body,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    buf = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    observe?.({ requested: true, latencyMs: performance.now() - sentAt, decision: res?.headers.get('x-air-decision') ?? null });
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return done({ status: 'failed', reason: timedOut ? 'timeout' : 'error' });
  }
  observe?.({ requested: true, latencyMs: performance.now() - sentAt, decision: res.headers.get('x-air-decision') });
  const status = res.status;
  const expect = step.expect || {};
  const responseStatus = { httpStatus: status };
  if (!statusMatches(expect.status, status)) {
    return done({ status: 'failed', reason: status === 401 || status === 403 ? 'auth' : 'status-mismatch', ...responseStatus, violations: [{ where: 'response', path: '', message: `status ${status} does not match ${JSON.stringify(expect.status ?? '2xx')}` }] });
  }
  if (expect.schema === true) {
    const models = step.models || [];
    if (!validators.has(models)) validators.set(models, createValidator(models));
    const violations = validators
      .get(models)
      .validateResponse({ key: step.call, target: step.target }, status, res.headers.get('content-type'), buf, {})
      .filter((v) => !v.skipped);
    if (violations.length) return done({ status: 'failed', reason: 'schema-violation', ...responseStatus, violations });
  }
  let doc;
  let parsed = false;
  const text = buf.toString('utf8');
  if (text.trim()) {
    try {
      doc = JSON.parse(text);
      parsed = true;
    } catch {
      parsed = false;
    }
  }
  const needsBody = (isObj(expect.jsonPath) && Object.keys(expect.jsonPath).length > 0) || (isObj(step.capture) && Object.keys(step.capture).length > 0);
  if (needsBody && !parsed) {
    return done({ status: 'failed', reason: 'body-not-json', ...responseStatus, violations: [{ where: 'response', path: '', message: 'response body is not valid JSON' }] });
  }
  if (isObj(expect.jsonPath)) {
    const violations = [];
    for (const [path, expected] of Object.entries(expect.jsonPath)) {
      const r = valueAtJsonPath(doc, path);
      let want;
      try {
        want = expandDeep(expected, vars, true);
      } catch (err) {
        if (err instanceof UnresolvedVariable) return done({ status: 'failed', reason: 'unresolved-variable', ...responseStatus, violations: [{ where: 'expect', path, message: err.message }] });
        throw err;
      }
      if (!r.found) violations.push({ where: 'response', path, message: `${path} is missing`, expected: want });
      else if (!jsonEqual(r.value, want)) violations.push({ where: 'response', path, message: `${path} is ${JSON.stringify(r.value)}, expected ${JSON.stringify(want)}`, expected: want, actual: r.value });
    }
    if (violations.length) return done({ status: 'failed', reason: 'expectation-failed', ...responseStatus, violations });
  }
  const captured = {};
  if (isObj(step.capture)) {
    const missing = [];
    for (const [name, path] of Object.entries(step.capture)) {
      const r = valueAtJsonPath(doc, path);
      if (r.found) captured[name] = r.value;
      else missing.push({ where: 'response', path: String(path), message: `capture ${name}: ${path} is missing` });
    }
    if (missing.length) return done({ status: 'failed', reason: 'capture-missing', ...responseStatus, captured, violations: missing });
  }
  return done({ status: 'passed', ...responseStatus, ...(Object.keys(captured).length && { captured }) });
}

/** Result of a step whose execution threw unexpectedly. */
function stepError(step, err) {
  return { step: step.index, operation: step.call, ...(step.service != null && { service: step.service }), status: 'failed', reason: 'error', violations: [{ where: 'driver', path: '', message: String(err?.message || err) }] };
}

/**
 * Scenario driver (§S16): executes the steps of a scenario job in order against the services' proxies.
 * Step requests expand `{{var}}` templates from earlier captures (and the optional `job.vars`); a step's
 * `capture: { var: '$.json.path' }` stores response values; `expect: { status?, schema?: true, jsonPath? }` is
 * checked (default status expectation: 2xx). After a failed step the remaining steps are skipped.
 * Job: `{ reportId?, runId, name, timeoutMs, vars?, steps: [{ index, call, service, protocolId, method, path,
 * basePath, target, models, destination: { simIp, port }, request?, capture?, expect?, auth? }] }`.
 * @param {object} job Scenario job built by the server (server/scenarios/index.js).
 * @param {object} [deps] Driver dependencies (unused; kept for symmetry with runConformance).
 * @returns {Promise<{ results: object[], vars: object }>} One result per step:
 *   `{ step, operation, service, protocolId?, status: 'passed'|'failed'|'skipped', reason?, captured?, httpStatus?,
 *   violations?, traceId }`.
 */
export async function runScenario(job, deps = {}) {
  const vars = isObj(job.vars) ? structuredClone(job.vars) : {};
  const validators = new Map();
  const results = [];
  let failed = false;
  const steps = job.steps || [];
  for (let i = 0; i < steps.length; i += 1) {
    const step = { index: i, ...steps[i] };
    if (failed) {
      results.push({ step: step.index, operation: step.call, ...(step.service != null && { service: step.service }), ...(step.protocolId != null && { protocolId: step.protocolId }), status: 'skipped', reason: 'previous-step-failed' });
      continue;
    }
    let r;
    try {
      r = await runScenarioStep(step, job, vars, validators);
    } catch (err) {
      r = stepError(step, err);
    }
    if (r.status === 'passed' && r.captured) Object.assign(vars, r.captured);
    if (r.status !== 'passed') failed = true;
    results.push(r);
  }
  return { results, vars };
}

// ── Load mode (docs/m4-contracts.md §X4) ─────────────────────────────────────

/** Request header carrying the load report id on every load-mode request (capture.js LOAD_HEADER). */
export const LOAD_HEADER = 'x-air-load';
/** Latency samples kept per step for the percentiles; beyond it a uniform reservoir sample is kept. */
export const LOAD_MAX_SAMPLES = 100000;
const MAX_LOAD_CONCURRENCY = 1000;
const DEFAULT_PROGRESS_MS = 1000;
const FINAL_PROGRESS_WAIT_MS = 2000;

/** Running load tests: reportId -> { stop() }. */
const activeLoads = new Map();

const round2 = (n) => Math.round(n * 100) / 100;

/** Nearest-rank percentile of an ascending array; null when empty. */
function percentile(sorted, p) {
  if (!sorted.length) return null;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return round2(sorted[rank - 1]);
}

/**
 * Latency percentiles (nearest rank, ms rounded to 0.01) of a list of samples.
 * @param {number[]} samples
 * @returns {{ p50: number|null, p95: number|null, p99: number|null }}
 */
export function latencyPercentiles(samples) {
  const sorted = Float64Array.from(samples || []).sort();
  return { p50: percentile(sorted, 50), p95: percentile(sorted, 95), p99: percentile(sorted, 99) };
}

/** Per-step latency collector (exact up to LOAD_MAX_SAMPLES, reservoir sample beyond). */
function stepStats(step, random) {
  const samples = [];
  let seen = 0;
  return {
    step: step.index,
    operation: step.call,
    count: 0,
    errors: 0,
    add(ms) {
      seen += 1;
      if (samples.length < LOAD_MAX_SAMPLES) samples.push(ms);
      else {
        const j = Math.floor(random() * seen);
        if (j < LOAD_MAX_SAMPLES) samples[j] = ms;
      }
    },
    summary() {
      return { step: this.step, operation: this.operation, count: this.count, errors: this.errors, ...latencyPercentiles(samples) };
    },
  };
}

/**
 * Stops a running load test (control `scenario.stop`, §X4): its workers finish the request in flight and the
 * scenario.run ack follows with `load.stopped: true`.
 * @param {string} reportId
 * @returns {{ ok: true, reportId: string, stopped: boolean }} stopped false when no such load test is running.
 */
export function stopLoad(reportId) {
  const entry = activeLoads.get(reportId);
  if (entry) entry.stop();
  return { ok: true, reportId, stopped: !!entry };
}

/** Report ids of the load tests running in this process. */
export function runningLoads() {
  return [...activeLoads.keys()];
}

/**
 * Load driver (§X4): `job.load.concurrency` workers repeat the scenario's steps (like runScenario: captures,
 * expectations, remaining steps skipped after a failure) until `job.load.durationMs` has elapsed or
 * stopLoad(job.reportId) is called. Every request carries `x-air-load: <reportId>`. Every `progressMs` the driver
 * POSTs ingest `/load/progress { reportId, elapsedMs, iterations, requests, errors, rps }` (rps over the last
 * interval; failures are ignored) and once more at the end.
 * @param {object} job Scenario job with `load = { concurrency, durationMs, progressMs }` and `reportId`.
 * @param {object} [deps] { ingest ({ post(path, body) }), random, now }.
 * @returns {Promise<{ load: { iterations: number, requests: number, errors: number, durationMs: number,
 *   stopped: boolean, steps: Array<{ step, operation, count, errors, p50, p95, p99 }>, decisions: object },
 *   results: [] }>} Latencies in ms; `decisions` counts the responses' x-air-decision values; `errors` counts
 *   failed step executions.
 */
export async function runLoad(job, deps = {}) {
  const settings = job.load || {};
  const reportId = job.reportId ?? null;
  const concurrency = Math.min(MAX_LOAD_CONCURRENCY, Math.max(1, Math.floor(Number(settings.concurrency) || 1)));
  const durationMs = Math.max(0, Number(settings.durationMs) || 0);
  const progressMs = Number(settings.progressMs) > 0 ? Number(settings.progressMs) : DEFAULT_PROGRESS_MS;
  const random = typeof deps.random === 'function' ? deps.random : Math.random;
  const now = typeof deps.now === 'function' ? deps.now : () => performance.now();
  const post = typeof deps.ingest?.post === 'function' ? (body) => deps.ingest.post('/load/progress', body) : null;
  const steps = (job.steps || []).map((s, i) => ({ index: i, ...s }));
  const stats = steps.map((s) => stepStats(s, random));
  const decisions = {};
  const totals = { iterations: 0, requests: 0, errors: 0 };
  const headers = reportId !== null ? { [LOAD_HEADER]: String(reportId) } : {};
  const validators = new Map();
  const startedAt = now();
  const deadline = startedAt + durationMs;
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  const running = () => !stopped && now() < deadline;
  const entry = { stop };
  if (reportId !== null) {
    activeLoads.get(reportId)?.stop();
    activeLoads.set(reportId, entry);
  }

  /** One scenario iteration; returns false when it was cut short by the end of the test. */
  async function iteration() {
    const vars = isObj(job.vars) ? structuredClone(job.vars) : {};
    for (const step of steps) {
      if (!running()) return false;
      const st = stats[step.index];
      const observe = ({ requested, latencyMs, decision }) => {
        if (!requested) return;
        totals.requests += 1;
        st.add(latencyMs);
        if (typeof decision === 'string' && decision) decisions[decision] = (decisions[decision] || 0) + 1;
      };
      let r;
      try {
        r = await runScenarioStep(step, job, vars, validators, { headers, observe });
      } catch (err) {
        r = stepError(step, err);
      }
      st.count += 1;
      if (r.status === 'passed') {
        if (r.captured) Object.assign(vars, r.captured);
      } else {
        st.errors += 1;
        totals.errors += 1;
        return true; // like runScenario: the remaining steps are skipped after a failure
      }
    }
    return true;
  }

  async function worker() {
    while (running()) {
      const complete = await iteration();
      if (complete) totals.iterations += 1;
      // Yield to timers and I/O even when an iteration resolved without network activity.
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  const progressBody = (last) => {
    const t = now();
    const elapsedMs = Math.max(0, Math.round(t - startedAt));
    const dt = (t - last.at) / 1000;
    const rps = dt > 0 ? round2(Math.max(0, totals.requests - last.requests) / dt) : 0;
    last.at = t;
    last.requests = totals.requests;
    return { reportId, elapsedMs, iterations: totals.iterations, requests: totals.requests, errors: totals.errors, rps };
  };
  const last = { at: startedAt, requests: 0 };
  let posting = null;
  const sendProgress = () => {
    if (!post || reportId === null || posting) return posting;
    posting = Promise.resolve()
      .then(() => post(progressBody(last)))
      .catch(() => {})
      .finally(() => {
        posting = null;
      });
    return posting;
  };
  const timer = post ? setInterval(sendProgress, progressMs) : null;
  timer?.unref?.();

  try {
    if (steps.length && durationMs > 0) await Promise.all(Array.from({ length: concurrency }, () => worker()));
  } finally {
    clearInterval(timer);
    if (reportId !== null && activeLoads.get(reportId) === entry) activeLoads.delete(reportId);
  }
  const elapsed = Math.max(0, Math.round(now() - startedAt));
  if (post && reportId !== null) {
    if (posting) await posting;
    let finalTimer;
    await Promise.race([
      sendProgress(),
      new Promise((resolve) => {
        finalTimer = setTimeout(resolve, FINAL_PROGRESS_WAIT_MS);
        finalTimer.unref?.();
      }),
    ]);
    clearTimeout(finalTimer);
  }
  return {
    load: {
      iterations: totals.iterations,
      requests: totals.requests,
      errors: totals.errors,
      durationMs: elapsed,
      stopped,
      steps: stats.map((s) => s.summary()),
      decisions,
    },
    results: [],
  };
}
