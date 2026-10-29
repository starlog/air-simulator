// Conformance testing: drives operations against modules through their proxies and builds reports.
import crypto from 'node:crypto';
import { compileSelector } from '@airsim/shared/opkey';
import { HttpError } from '../errors.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ACTIVE_RUN = new Set(['running', 'degraded']);
const STATUSES = ['passed', 'failed', 'inconclusive', 'skipped'];
const GRACE_MS = 30000;
const JOB_TYPES = new Set(['rest', 'jsonrpc', 'websocket']);
const WS_SEP = ' › ';
const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Computes { passed, failed, inconclusive, skipped } from result entries. */
export function summarize(results = []) {
  const summary = { passed: 0, failed: 0, inconclusive: 0, skipped: 0 };
  for (const r of results) if (STATUSES.includes(r.status)) summary[r.status] += 1;
  return summary;
}

/** Merges fixture requests in order: path/body replace, query/headers merge. */
function mergeFixtures(fixtures) {
  if (!fixtures.length) return null;
  const out = {};
  for (const f of fixtures) {
    const r = f.request;
    if (!r) continue;
    if (r.path !== undefined) out.path = r.path;
    if (r.body !== undefined) out.body = structuredClone(r.body);
    if (isPlain(r.wsPayload)) out.wsPayload = { ...(out.wsPayload || {}), ...structuredClone(r.wsPayload) };
    for (const k of ['query', 'headers']) {
      if (isPlain(r[k])) out[k] = { ...(out[k] || {}), ...structuredClone(r[k]) };
    }
  }
  return Object.keys(out).length ? out : null;
}

function operationPath(op) {
  const t = op.target;
  if (t && typeof t.path === 'string') return t.path;
  const key = String(op.key || '');
  const i = key.indexOf(' ');
  return i < 0 ? key : key.slice(i + 1);
}

/** A fixture applies on an exact operation key match, or when its operation is a selector/glob matching the op. */
function fixtureMatches(selector, op, view) {
  if (selector === op.key) return true;
  if (typeof selector !== 'string' || !/[*?]|^[a-z]+:/.test(selector)) return false;
  try {
    return compileSelector(selector)(view);
  } catch {
    return false;
  }
}

function operationMethod(op) {
  const m = op.target?.method ?? op.match?.method ?? String(op.key || '').split(' ')[0];
  return String(m).toUpperCase();
}

/** Splits a WebSocket operation key "<channel> › <message>" at the last separator. */
function splitWsKey(key) {
  const k = String(key || '');
  const i = k.lastIndexOf(WS_SEP);
  return i < 0 ? { channel: k, message: '' } : { channel: k.slice(0, i), message: k.slice(i + WS_SEP.length) };
}

/** Operation view handed to selectors (tag:, ns:, channel:, keys and globs). */
function selectorView(op) {
  const view = { ...op, tags: op.target?.tags };
  if (op.kind === 'method') view.method = op.key;
  if (op.kind === 'message') {
    const parts = splitWsKey(op.key);
    view.channel = op.channel ?? op.match?.channel ?? parts.channel;
    view.message = op.message ?? op.match?.message ?? parts.message;
  }
  return view;
}

/** Only client messages that define a reply can be checked by the driver (§X13). */
function testableMessage(op) {
  if (op.kind !== 'message') return false;
  const direction = op.direction ?? op.target?.direction ?? op.match?.direction;
  return direction === 'client' && typeof op.target?.reply === 'string' && op.target.reply !== '';
}

/** A config entry's optional `protocol` (id or name) applies to this plan protocol. */
function appliesTo(protocol, proto) {
  return !protocol || protocol === proto.protocolId || protocol === proto.name;
}

function ingressFor(plan, protocolId) {
  return (plan.ingress || []).find((i) => (i.protocols || []).includes(protocolId));
}

/** T spec of a message of a channel (searched among all plan operations of the protocol). */
function messageSpec(proto, channel, name, direction) {
  const key = `${channel}${WS_SEP}${name}`;
  const op = (proto.operations || []).find(
    (o) => o.kind === 'message' && o.key === key && (o.direction ?? o.target?.direction) === direction && o.target,
  );
  return op ? op.target : null;
}

/** Reply description of a client message: { name, payload } (payload null when the reply is unknown). */
function replySpec(proto, channel, name) {
  const spec = messageSpec(proto, channel, name, 'server');
  return { name, payload: spec?.payload ? structuredClone(spec.payload) : null };
}

/** conformance.auth.ws resolved against the protocol: { message, channel, name, payload, sample?, reply? }. */
function wsAuthOf(proto, authWs) {
  const { channel, message: name } = splitWsKey(authWs.message);
  const spec = messageSpec(proto, channel, name, 'client');
  return {
    message: authWs.message,
    channel,
    name,
    payload: structuredClone(authWs.payload || {}),
    ...(spec?.payload ? { schema: structuredClone(spec.payload) } : {}),
    ...(spec?.reply ? { reply: spec.reply } : {}),
  };
}

/**
 * Creates the conformance service.
 * @param {object} ctx { config, store, controller, catalog, hub, ingest, log, ... }.
 * @returns {object} Conformance API (startJob, recordResults, getReport, listReports).
 */
export function createConformance(ctx) {
  const log = ctx.log || { info() {}, warn() {}, error() {}, debug() {} };
  /** reportId -> { timer, operations: [{ operation, protocolId }] } */
  const pending = new Map();

  async function loadRun(runId) {
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'not_found', `run ${runId} not found`);
    return run;
  }

  /** Builds the driver job for a service. Auth headers live only in the returned job. */
  async function buildJob(run, runId, serviceId, opts, reportId) {
    const plan = await ctx.store.plans.latest(runId, serviceId);
    const svc = await ctx.store.services.get(runId, serviceId);
    if (!plan || !svc) throw new HttpError(404, 'not_found', `service ${serviceId} not found in run ${runId}`);
    const conf = run.config?.conformance || {};
    const timeoutMs = conf.timeout ?? 10000;
    const fixtures = conf.fixtures || [];
    const auth = conf.auth?.headers || null;
    const authWs = conf.auth?.ws || null;
    const selectors = (opts.select || []).map((s) => compileSelector(s));
    const operations = [];
    for (const proto of plan.protocols || []) {
      if (!JOB_TYPES.has(proto.type)) continue;
      if (opts.protocol && proto.protocolId !== opts.protocol && proto.name !== opts.protocol) continue;
      const basePath = proto.target?.basePath ?? '';
      const authApplies = appliesTo(conf.auth?.protocol, proto);
      const port = ingressFor(plan, proto.protocolId)?.port;
      for (const op of proto.operations || []) {
        if (!op.target) continue;
        if (!opts.all && op.decision !== 'bypass') continue;
        if (proto.type === 'websocket' && !testableMessage(op)) continue;
        const view = selectorView(op);
        if (selectors.length && !selectors.some((f) => f(view))) continue;
        const fx = fixtures.filter((f) => fixtureMatches(f.operation, op, view) && appliesTo(f.protocol, proto));
        const headerAuth = auth && authApplies ? { headers: { ...auth } } : null;
        if (proto.type === 'rest') {
          const method = operationMethod(op);
          // Shape consumed by the driver proxy's runConformance (packages/proxy/src/driver.js).
          operations.push({
            key: op.key,
            protocolId: proto.protocolId,
            method,
            path: operationPath(op),
            basePath,
            target: structuredClone(op.target),
            models: structuredClone(proto.targetModels || []),
            fixtures: mergeFixtures(fx) || {},
            ...(headerAuth ? { auth: headerAuth } : {}),
            safe: SAFE_METHODS.has(method),
          });
        } else if (proto.type === 'jsonrpc') {
          // JSON-RPC calls may change state: they only run with includeUnsafe (§X13).
          operations.push({
            key: op.key,
            kind: 'method',
            protocolId: proto.protocolId,
            method: 'POST',
            rpcMethod: op.target.name ?? op.key,
            path: basePath || '/',
            basePath,
            ...(port !== undefined && { port }),
            target: structuredClone(op.target),
            models: structuredClone(proto.targetModels || []),
            fixtures: mergeFixtures(fx) || {},
            ...(headerAuth ? { auth: headerAuth } : {}),
            safe: false,
          });
        } else {
          const { channel, message } = view;
          const reply = replySpec(proto, channel, op.target.reply);
          const wsAuth = authWs && authApplies ? wsAuthOf(proto, authWs) : null;
          const opAuth = headerAuth || wsAuth ? { ...(headerAuth || {}), ...(wsAuth ? { ws: wsAuth } : {}) } : null;
          operations.push({
            key: op.key,
            kind: 'message',
            protocolId: proto.protocolId,
            channel,
            message,
            path: channel,
            basePath,
            ...(port !== undefined && { port }),
            target: structuredClone(op.target),
            reply,
            wire: structuredClone(proto.wire || {}),
            models: structuredClone(proto.targetModels || []),
            fixtures: mergeFixtures(fx) || {},
            ...(opAuth ? { auth: opAuth } : {}),
            safe: true,
          });
        }
      }
    }
    const ingress =
      (plan.ingress || []).find((i) => (i.protocols || []).length && operations.some((o) => i.protocols.includes(o.protocolId))) ||
      (plan.ingress || [])[0];
    if (!ingress) throw new HttpError(409, 'no_ingress', `service ${serviceId} has no ingress port`);
    return {
      job: {
        runId,
        serviceId,
        planRevision: plan.revision,
        includeUnsafe: opts.includeUnsafe === true || run.config?.run?.allowUnsafe === true,
        timeoutMs,
        destination: { simIp: svc.docker?.simIp, port: ingress.port },
        operations,
      },
      plan,
      svc,
      timeoutMs,
    };
  }

  async function finish(reportId, results) {
    const entry = pending.get(reportId);
    if (!entry) return null;
    clearTimeout(entry.timer);
    pending.delete(reportId);
    const report = await ctx.store.reports.get(reportId);
    if (!report) return null;
    const byKey = new Map();
    const byOperation = new Map();
    for (const r of results || []) {
      if (r.protocolId != null) byKey.set(`${r.protocolId}|${r.operation}`, r);
      else if (!byOperation.has(r.operation)) byOperation.set(r.operation, r);
    }
    const final = entry.operations.map((o) => {
      const r = byKey.get(`${o.protocolId}|${o.operation}`) ?? byOperation.get(o.operation);
      if (!r) return { ...o, status: 'failed', reason: 'timeout', eventIds: [], violations: [] };
      return {
        operation: r.operation,
        protocolId: r.protocolId ?? o.protocolId,
        status: r.status,
        ...(r.reason !== undefined && { reason: r.reason }),
        ...(r.traceId !== undefined && { traceId: r.traceId }),
        eventIds: r.eventIds || [],
        violations: r.violations || [],
      };
    });
    const doc = { ...report, finishedAt: new Date(), results: final, summary: summarize(final) };
    await ctx.store.reports.save(doc);
    ctx.hub?.publish?.(report.runId, 'conformance.finished', { reportId, summary: doc.summary });
    return doc;
  }

  return {
    /**
     * Starts a conformance job. Returns { reportId }.
     * @param {string} runId
     * @param {{ service: string, protocol?: string, select?: string[], includeUnsafe?: boolean, all?: boolean }} body
     * @param {{ actor?: string }} [meta]
     */
    async startJob(runId, body = {}, meta = {}) {
      const run = await loadRun(runId);
      if (!ACTIVE_RUN.has(run.status)) throw new HttpError(409, 'run_not_active', `run ${runId} is ${run.status}`);
      if (typeof body.service !== 'string' || !body.service) throw new HttpError(400, 'invalid_request', 'service is required');
      if (body.select !== undefined && !Array.isArray(body.select)) throw new HttpError(400, 'invalid_request', 'select must be an array');
      const opts = {
        service: body.service,
        protocol: body.protocol,
        select: body.select || [],
        includeUnsafe: body.includeUnsafe === true,
        all: body.all === true,
      };
      let built;
      try {
        built = await buildJob(run, runId, body.service, opts, null);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, 'invalid_selector', err.message);
      }
      const { job, plan, svc, timeoutMs } = built;
      const driver = await ctx.store.services.get(runId, 'driver');
      if (!driver) throw new HttpError(409, 'no_driver', 'run has no driver proxy');
      const reportId = `cf-${crypto.randomUUID()}`;
      const operations = job.operations.map((o) => ({ operation: o.key, protocolId: o.protocolId }));
      const report = {
        _id: reportId,
        runId,
        serviceId: body.service,
        kind: 'conformance',
        actor: meta.actor ?? null,
        options: opts,
        target: {
          serverName: svc.metadata?.serverName ?? null,
          releaseVersion: svc.metadata?.releaseVersion ?? null,
          image: { ref: svc.image?.ref ?? null, id: svc.image?.id ?? null },
        },
        planRevision: plan.revision,
        protocols: [...new Set(operations.map((o) => o.protocolId))],
        startedAt: new Date(),
        finishedAt: null,
        summary: { passed: 0, failed: 0, inconclusive: 0, skipped: 0 },
        results: [],
      };
      await ctx.store.reports.save(report);
      const ackMs = operations.length * timeoutMs + GRACE_MS;
      const timer = setTimeout(() => {
        finish(reportId, []).catch((err) => log.error({ err }, 'conformance timeout finish failed'));
      }, ackMs);
      timer.unref?.();
      pending.set(reportId, { timer, operations });
      if (!operations.length) {
        await finish(reportId, []);
        return { reportId };
      }
      Promise.resolve()
        .then(() => ctx.ingest.control.send(runId, 'driver', { type: 'conform.run', reportId, job }, { timeoutMs: ackMs }))
        .then((res) => {
          if (res && Array.isArray(res.results)) return finish(reportId, res.results);
          return null;
        })
        .catch((err) => log.warn({ err }, 'conform.run send failed'));
      return { reportId };
    },

    /** Called by the ingest layer when the driver acknowledges conform.run. */
    async recordResults(reportId, result) {
      return finish(reportId, result?.results || []);
    },

    async getReport(runId, reportId) {
      const r = await ctx.store.reports.get(reportId);
      if (!r || r.runId !== runId || r.kind !== 'conformance') return null;
      return r;
    },

    async listReports(runId) {
      const list = await ctx.store.reports.listByRun(runId);
      return list.filter((r) => r.kind === 'conformance');
    },

    /** Clears pending timers. */
    close() {
      for (const e of pending.values()) clearTimeout(e.timer);
      pending.clear();
    },
  };
}
