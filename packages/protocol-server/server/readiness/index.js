// Readiness matrix (collection readiness) per PRD 6.8 / FR-8.21 (M3 §S8).
//
// Entries are keyed by (baseline, protocolId, version, serviceId, operation) and are recorded when a run stops or
// fails and when a conformance report finishes. A stored entry is replaced only by an entry of a semver-higher or
// equal releaseVersion (pre-releases included; ties -> the newest recording wins), so every cell shows the result
// of the module's highest release.
import { normalizeVersion, compare as compareSemver } from '@airsim/shared/semver';
import { HttpError } from '../errors.js';
import { classifyOperations } from '../compiler/classify.js';

/** Readiness cell states. */
export const READINESS_STATES = Object.freeze(['verified', 'unverified', 'overridden', 'declared-pending', 'simulated', 'failed']);

/** Baseline name used for runs started without a baseline. */
export const NO_BASELINE = '(none)';

/** Run statuses that trigger a recording. */
const FINAL_RUN_STATUSES = new Set(['stopped', 'failed']);

const arr = (v) => (Array.isArray(v) ? v : []);
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const timeOf = (d) => {
  const t = d instanceof Date ? d.getTime() : Date.parse(d ?? '');
  return Number.isFinite(t) ? t : 0;
};

/**
 * Compares two release versions by semver precedence (pre-release included). Missing or invalid versions sort
 * below every valid one; two invalid ones compare equal.
 * @returns {-1|0|1}
 */
export function compareRelease(a, b) {
  const na = typeof a === 'string' ? normalizeVersion(a) : null;
  const nb = typeof b === 'string' ? normalizeVersion(b) : null;
  if (na === null && nb === null) return 0;
  if (na === null) return -1;
  if (nb === null) return 1;
  return compareSemver(na, nb);
}

/** Bypass whose basis is the impact-mode sensitivity: unchanged/cosmetic only because no cause has server impact. */
function impactBypass(op) {
  if (op.classification !== 'unchanged' && op.classification !== 'cosmetic') return false;
  return arr(op.causes).some((c) => c && !c.cosmetic);
}

/**
 * State of one plan operation (FR-8.21).
 * @param {object} op Plan operation.
 * @param {{ result?: object|null, violations?: number }} evidence Latest conformance result of the operation and the
 *   number of response schema violations recorded for it in the run.
 * @returns {string} one of READINESS_STATES
 */
export function cellState(op, { result = null, violations = 0 } = {}) {
  const decision = op?.decision;
  if (decision === 'adapt') return 'overridden';
  if (decision === 'bypass') {
    if (op.decidedBy === 'override' || op.decidedBy === 'policy') return 'overridden';
    if (op.decidedBy !== 'declared' && impactBypass(op)) return 'overridden';
    if (op.decidedBy !== 'classification' && op.decidedBy !== 'declared') return 'overridden';
    if (result?.status === 'failed' || arr(result?.violations).length > 0 || violations > 0) return 'failed';
    if (result?.status === 'passed') return 'verified';
    return 'unverified';
  }
  if (op?.declared?.kind === 'pending') return 'declared-pending';
  return 'simulated';
}

/** Stable document id of an entry key. */
function entryId(k) {
  return JSON.stringify([k.baseline, k.protocolId, k.version, k.serviceId, k.operation]);
}

/**
 * Creates the readiness service.
 * @param {object} ctx Application context (db, store, hub, catalog, log).
 * @param {{ attach?: boolean }} [options] attach (default true): subscribe to the hub right away
 *   (run.status stopped|failed -> recordRun, conformance.finished -> recordReport).
 * @returns {{
 *   recordRun: (runId: string) => Promise<void>,
 *   recordReport: (runId: string, reportId: string) => Promise<void>,
 *   query: (q: { baseline?: string, protocol?: string, version?: string }) => Promise<{
 *     protocol: { id: string, name: string, version: string }, baseline: string, operations: string[],
 *     modules: string[], cells: object[], progress: { verified: number, total: number },
 *     remaining: Array<{ operation: string, serviceId: string }> }>,
 *   attach: () => boolean, detach: () => void, idle: () => Promise<void>, ensureIndexes: () => Promise<void>
 * }}
 *   recordRun is called when a run stops; recordReport when a conformance report finishes.
 */
export function createReadiness(ctx, options = {}) {
  const log = ctx.log || { warn() {} };
  const collection = () => {
    if (!ctx.db) throw new HttpError(503, 'readiness-unavailable', 'readiness storage is not available');
    return ctx.db.collection('readiness');
  };
  let indexesReady = null;
  let chain = Promise.resolve();
  let pendingCount = 0;
  let detachFn = null;

  async function ensureIndexes() {
    if (!indexesReady) {
      indexesReady = collection()
        .createIndexes([{ key: { baseline: 1, protocolId: 1, version: 1 } }, { key: { 'evidence.runId': 1 } }])
        .catch((err) => {
          indexesReady = null;
          throw err;
        });
    }
    return indexesReady;
  }

  /** Serializes recordings (read-compare-replace per key). */
  function serialize(fn) {
    pendingCount += 1;
    const p = chain.then(fn);
    chain = p.catch(() => {}).finally(() => {
      pendingCount -= 1;
    });
    return p;
  }

  /**
   * Latest conformance result per (protocolId, operation) of one service in a run: finished conformance reports in
   * finishedAt order, skipped results ignored; reports of another image than the current one are ignored.
   */
  function latestResults(reports, serviceId, imageId) {
    const out = new Map();
    const list = reports
      .filter((r) => r && r.kind === 'conformance' && r.serviceId === serviceId && r.finishedAt)
      .filter((r) => !imageId || !r.target?.image?.id || r.target.image.id === imageId)
      .sort((a, b) => timeOf(a.finishedAt) - timeOf(b.finishedAt));
    for (const r of list) {
      for (const res of arr(r.results)) {
        if (!res || typeof res.operation !== 'string' || res.status === 'skipped') continue;
        out.set(`${res.protocolId ?? ''}\u0000${res.operation}`, { ...res, reportId: r._id, at: r.finishedAt });
      }
    }
    return out;
  }

  /** Response schema violations of a run per serviceId -> operationKey -> count (ingress events of the module). */
  async function violationsOf(runId) {
    const out = new Map();
    if (!ctx.db) return out;
    try {
      const rows = await ctx.db.collection('events').aggregate([
        {
          $match: {
            runId,
            system: { $ne: true },
            direction: { $ne: 'egress' },
            validation: { $elemMatch: { skipped: { $ne: true }, where: { $ne: 'request' } } },
          },
        },
        { $group: { _id: { serviceId: '$serviceId', protocolId: '$protocolId', operationKey: '$operationKey' }, n: { $sum: 1 } } },
      ]).toArray();
      for (const r of rows) {
        const k = `${r._id.serviceId}\u0000${r._id.operationKey}`;
        out.set(k, (out.get(k) || 0) + r.n);
      }
    } catch (err) {
      log.warn?.({ err: err?.message, runId }, 'readiness: violation scan failed');
    }
    return out;
  }

  /** Builds the entries of one service of a run from its latest plan. */
  function buildEntries({ run, svc, plan, results, violations, now }) {
    const baseline = typeof run.baseline?.name === 'string' && run.baseline.name ? run.baseline.name : NO_BASELINE;
    const runId = run._id ?? run.runId;
    const serviceId = svc?.serviceId ?? plan.serviceId;
    const imageId = svc?.image?.id ?? null;
    const serverName = svc?.metadata?.serverName ?? null;
    const releaseVersion = svc?.metadata?.releaseVersion ?? null;
    const virtual = svc?.virtual === true;
    const entries = [];
    for (const proto of arr(plan?.protocols)) {
      const version = proto?.target?.version;
      if (!proto?.protocolId || typeof version !== 'string') continue;
      arr(proto.operations).forEach((op, index) => {
        if (!op || typeof op.key !== 'string' || op.classification === 'removed') return;
        const result = results.get(`${proto.protocolId}\u0000${op.key}`) ?? results.get(`\u0000${op.key}`) ?? null;
        const state = virtual
          ? (op.declared?.kind === 'pending' ? 'declared-pending' : 'simulated')
          : cellState(op, { result, violations: violations.get(`${serviceId}\u0000${op.key}`) || 0 });
        const usesReport = result && (state === 'verified' || state === 'failed');
        entries.push({
          baseline,
          protocolId: proto.protocolId,
          protocolName: proto.name ?? null,
          version,
          serviceId,
          operation: op.key,
          opIndex: index,
          serverName,
          releaseVersion,
          imageId,
          virtual,
          decision: op.decision ?? null,
          decidedBy: op.decidedBy ?? null,
          classification: op.classification ?? null,
          state,
          evidence: {
            runId,
            ...(usesReport && result.reportId ? { reportId: result.reportId } : {}),
            at: usesReport && result.at ? new Date(result.at) : now,
          },
          recordedAt: now,
        });
      });
    }
    return entries;
  }

  /** Stores entries, keeping the semver-highest releaseVersion per key (ties -> newest). */
  async function store(entries) {
    if (!entries.length) return;
    await ensureIndexes().catch((err) => log.warn?.({ err: err?.message }, 'readiness: index creation failed'));
    const col = collection();
    for (const e of entries) {
      const _id = entryId(e);
      const cur = await col.findOne({ _id });
      let doc = { _id, ...e };
      if (cur) {
        const c = compareRelease(e.releaseVersion, cur.releaseVersion);
        if (c < 0) continue;
        // Same image, already verified by an earlier run, nothing new tested now: keep the verification.
        if (c === 0 && e.state === 'unverified' && cur.state === 'verified' && e.imageId && cur.imageId === e.imageId
          && cur.decision === e.decision) {
          doc = { ...doc, state: 'verified', evidence: cur.evidence };
        }
      }
      await col.replaceOne({ _id }, doc, { upsert: true });
    }
  }

  async function recordServices(runId, onlyServiceId) {
    const run = await ctx.store?.runs?.get(runId);
    if (!run) return;
    const services = arr(await ctx.store.services.listByRun(runId))
      .filter((s) => s && s.serviceId && s.role !== 'driver' && s.serviceId !== 'driver')
      .filter((s) => onlyServiceId === undefined || s.serviceId === onlyServiceId);
    if (!services.length) return;
    const reports = arr(await ctx.store.reports?.listByRun?.(runId));
    const violations = await violationsOf(runId);
    const now = new Date();
    const entries = [];
    for (const svc of services) {
      const plan = await ctx.store.plans.latest(runId, svc.serviceId);
      if (!plan || plan.mode === 'driver') continue;
      const results = latestResults(reports, svc.serviceId, svc.image?.id ?? null);
      entries.push(...buildEntries({ run, svc, plan, results, violations, now }));
    }
    await store(entries);
  }

  /** Records every module of a run (run stopped / failed). */
  function recordRun(runId) {
    return serialize(() => recordServices(runId));
  }

  /** Records the module of a finished conformance report. */
  function recordReport(runId, reportId) {
    return serialize(async () => {
      const report = await ctx.store?.reports?.get?.(reportId);
      if (!report || report.runId !== runId || report.kind !== 'conformance' || !report.serviceId) return;
      await recordServices(runId, report.serviceId);
    });
  }

  /** Operation keys of a protocol version from the Designer catalog (definition order); null when unavailable. */
  async function catalogOperations(protocolRef, version) {
    if (!ctx.catalog?.getVersion) return null;
    try {
      const T = await ctx.catalog.getVersion(protocolRef, version);
      const res = classifyOperations(null, T);
      return { protocolId: T.protocolId, name: T.name, version: T.version, operations: res.operations.filter((o) => o.inT).map((o) => o.key) };
    } catch {
      return null;
    }
  }

  /**
   * Readiness matrix of a baseline and protocol version.
   * @param {{ baseline?: string, protocol?: string, version?: string }} q
   *   baseline defaults to '(none)'; protocol (id or name) may be omitted when the baseline has one protocol;
   *   version defaults to the highest recorded version.
   */
  async function query(q = {}) {
    const baseline = typeof q.baseline === 'string' && q.baseline.trim() ? q.baseline.trim() : NO_BASELINE;
    const protocolRef = typeof q.protocol === 'string' && q.protocol.trim() ? q.protocol.trim() : null;
    const wantedVersion = typeof q.version === 'string' && q.version.trim() ? q.version.trim() : null;
    const col = collection();

    // Resolve the protocol among the recorded entries (id or case-insensitive name), then the catalog.
    const protos = await col.aggregate([
      { $match: { baseline } },
      { $group: { _id: '$protocolId', name: { $last: '$protocolName' }, versions: { $addToSet: '$version' } } },
    ]).toArray();
    let proto = null;
    if (protocolRef) {
      proto = protos.find((p) => p._id === protocolRef)
        || protos.find((p) => String(p.name ?? '').toLowerCase() === protocolRef.toLowerCase())
        || null;
    } else if (protos.length === 1) {
      proto = protos[0];
    } else if (protos.length > 1) {
      throw new HttpError(400, 'protocol-required', 'protocol is required: the baseline has several protocols', {
        candidates: protos.map((p) => ({ id: p._id, name: p.name ?? null })),
      });
    }

    let version = wantedVersion;
    if (!version && proto) {
      const sorted = [...proto.versions].sort((a, b) => compareRelease(b, a));
      version = sorted[0] ?? null;
    }
    const cat = protocolRef || proto ? await catalogOperations(proto?._id ?? protocolRef, version ?? 'latest') : null;
    if (!proto && !cat) {
      throw new HttpError(404, 'readiness-not-found', protocolRef
        ? `No readiness data for protocol "${protocolRef}" in baseline "${baseline}"`
        : `No readiness data for baseline "${baseline}"`);
    }
    const protocolId = proto?._id ?? cat.protocolId;
    version = version ?? cat?.version ?? null;

    const docs = await col.find({ baseline, protocolId, version }).toArray();
    const name = cat?.name ?? proto?.name ?? docs.find((d) => d.protocolName)?.protocolName ?? protocolId;

    // Operations: catalog order, then recorded operations missing from it (definition order of their plans).
    const operations = [...(cat?.operations ?? [])];
    const known = new Set(operations);
    const extra = docs
      .filter((d) => !known.has(d.operation))
      .sort((a, b) => (a.opIndex ?? 0) - (b.opIndex ?? 0) || (a.operation < b.operation ? -1 : a.operation > b.operation ? 1 : 0));
    for (const d of extra) {
      if (known.has(d.operation)) continue;
      known.add(d.operation);
      operations.push(d.operation);
    }
    const opOrder = new Map(operations.map((k, i) => [k, i]));

    const modules = [...new Set(docs.map((d) => d.serviceId))].sort();
    const cells = docs
      .map((d) => ({
        operation: d.operation,
        serviceId: d.serviceId,
        state: d.state,
        serverName: d.serverName ?? null,
        releaseVersion: d.releaseVersion ?? null,
        imageId: d.imageId ?? null,
        evidence: {
          runId: d.evidence?.runId ?? null,
          ...(d.evidence?.reportId ? { reportId: d.evidence.reportId } : {}),
          at: d.evidence?.at instanceof Date ? d.evidence.at.toISOString() : d.evidence?.at ?? null,
        },
      }))
      .sort((a, b) => (opOrder.get(a.operation) - opOrder.get(b.operation)) || (a.serviceId < b.serviceId ? -1 : a.serviceId > b.serviceId ? 1 : 0));

    const byOp = new Map();
    for (const c of cells) {
      if (!byOp.has(c.operation)) byOp.set(c.operation, []);
      byOp.get(c.operation).push(c);
    }
    let verified = 0;
    const remaining = [];
    for (const op of operations) {
      const owners = byOp.get(op) || [];
      if (!owners.length) {
        remaining.push({ operation: op, serviceId: null });
        continue;
      }
      const open = owners.filter((c) => c.state !== 'verified');
      if (!open.length) verified += 1;
      for (const c of open) remaining.push({ operation: op, serviceId: c.serviceId });
    }

    return {
      protocol: { id: protocolId, name, version },
      baseline,
      operations,
      modules,
      cells,
      progress: { verified, total: operations.length },
      remaining,
    };
  }

  /**
   * Hooks into the stream hub: run.status stopped|failed records the run, conformance.finished records the report's
   * module. SSE frames carry no runId, so the hub's publish is wrapped (like the layout service).
   * @returns {boolean} whether a hub was available
   */
  function attach() {
    const hub = ctx.hub;
    if (detachFn) return true;
    if (!hub || typeof hub.publish !== 'function') return false;
    const original = hub.publish;
    const wrapped = function publish(runId, type, data) {
      const out = original.call(this, runId, type, data);
      if (runId && runId !== '*' && ctx.store) {
        // Cleanup progress frames (controller updateRun) repeat the final status with `leftovers`: not a transition.
        if (type === 'run.status' && isObj(data) && FINAL_RUN_STATUSES.has(data.status) && !Object.hasOwn(data, 'leftovers')) {
          recordRun(runId).catch((err) => log.warn?.({ err: err?.message, runId }, 'readiness: recordRun failed'));
        } else if (type === 'conformance.finished' && isObj(data) && typeof data.reportId === 'string') {
          recordReport(runId, data.reportId).catch((err) => log.warn?.({ err: err?.message, runId }, 'readiness: recordReport failed'));
        }
      }
      return out;
    };
    hub.publish = wrapped;
    detachFn = () => {
      if (hub.publish === wrapped) hub.publish = original;
      detachFn = null;
    };
    return true;
  }

  function detach() {
    detachFn?.();
  }

  /** Resolves once every queued recording finished (tests). */
  async function idle() {
    while (pendingCount > 0) await chain;
  }

  if (options.attach !== false) attach();

  return { recordRun, recordReport, query, attach, detach, idle, ensureIndexes };
}
