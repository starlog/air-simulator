// Conformance driver: executes a conformance job against the target module.
import { uuidv7 } from '@airsim/shared/events';
import { sampleValue } from 'protocol-designer/wire';
import { createValidator } from './validate.js';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function deepMerge(base, over) {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = k in out ? deepMerge(out[k], v) : v;
  return out;
}

function buildPath(op, fixtures) {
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
  Object.assign(headers, fh, (job.auth && job.auth.headers) || {});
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

/**
 * Conformance driver: executes a conformance job against the target module.
 * @param {object} job Conformance job description.
 * @param {object} deps { cfg, plan, validator, ... }.
 * @returns {Promise<object>} Conformance result.
 */
export async function runConformance(job, deps = {}) {
  const { simIp, port } = job.destination;
  const timeoutMs = job.timeoutMs || 10000;
  const all = job.operations || [];
  const ops = job.includeUnsafe
    ? [...all.filter((o) => String(o.method).toUpperCase() === 'POST'), ...all.filter((o) => String(o.method).toUpperCase() !== 'POST')]
    : all;
  const results = [];
  for (const op of ops) {
    const traceId = uuidv7();
    const operation = op.key;
    if (op.safe === false && !job.includeUnsafe) {
      results.push({ operation, status: 'skipped', reason: 'unsafe-skipped', traceId });
      continue;
    }
    const req = buildRequest(op, job, traceId);
    if (!req) {
      results.push({ operation, status: 'skipped', reason: 'no-fixture', traceId });
      continue;
    }
    const validator = (deps.validator && deps.validator.validateResponse ? deps.validator : null) || createValidator(op.models || []);
    try {
      const res = await fetch(`http://${simIp}:${port}${req.path}`, {
        method: String(op.method).toUpperCase(),
        headers: req.headers,
        body: req.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const buf = Buffer.from(await res.arrayBuffer());
      const status = res.status;
      if (status === 401 || status === 403) {
        results.push({ operation, status: 'failed', reason: 'auth', traceId });
        continue;
      }
      const defined = ((op.target && op.target.responses) || []).some((r) => String(r.status) === String(status));
      if (!defined) {
        results.push({ operation, status: 'failed', reason: 'status-mismatch', traceId });
        continue;
      }
      const violations = validator
        .validateResponse({ key: op.key, target: op.target }, status, res.headers.get('content-type'), buf, {})
        .filter((v) => !v.skipped);
      if (violations.length) results.push({ operation, status: 'failed', reason: 'schema-violation', violations, traceId });
      else if (status >= 200 && status < 300) results.push({ operation, status: 'passed', traceId });
      else results.push({ operation, status: 'inconclusive', reason: 'non-2xx-defined', traceId });
    } catch (err) {
      const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      results.push({ operation, status: 'failed', reason: timedOut ? 'timeout' : 'error', traceId });
    }
  }
  return { results };
}
