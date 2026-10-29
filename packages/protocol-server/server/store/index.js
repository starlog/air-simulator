// MongoDB persistence for runs, services, plans, events, metrics, heartbeats and reports.

const DUP = 11000;

/** Run statuses that count against a user's quota (plus failed/stopped runs whose cleanup was 'skipped'). */
export const QUOTA_ACTIVE_STATUSES = Object.freeze(['pending', 'preparing', 'starting', 'running', 'degraded', 'stopping']);

/** MongoDB filter matching the runs that occupy resources for quota purposes. */
export function quotaActiveFilter() {
  return {
    $or: [
      { status: { $in: [...QUOTA_ACTIVE_STATUSES] } },
      { status: { $in: ['failed', 'stopped'] }, cleanup: 'skipped' },
    ],
  };
}

function encodeCursor(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    return JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function toDate(v) {
  return v instanceof Date ? v : new Date(v);
}

function writeErrorsOf(err) {
  const we = err?.writeErrors;
  if (!we) return err?.code === DUP ? [{ index: 0, code: DUP }] : null;
  const list = Array.isArray(we) ? we : [we];
  return list.map((e) => ({ index: e.index ?? e.err?.index, code: e.code ?? e.err?.code }));
}

/**
 * Creates the store.
 * @param {import('mongodb').Db} db Simulator database.
 * @returns {object} Store API (ensureIndexes, runs, services, plans, events, metrics, heartbeats, reports, retention).
 */
export function createStore(db) {
  const col = {
    runs: db.collection('runs'),
    services: db.collection('services'),
    plans: db.collection('plans'),
    events: db.collection('events'),
    metrics: db.collection('metrics'),
    heartbeats: db.collection('heartbeat_state'),
    reports: db.collection('reports'),
  };

  async function ensureMetricsCollection() {
    const existing = await db.listCollections({ name: 'metrics' }, { nameOnly: true }).toArray();
    if (existing.length) return;
    try {
      await db.createCollection('metrics', {
        timeseries: { timeField: 'ts', metaField: 'meta', granularity: 'seconds' },
      });
    } catch (err) {
      if (err?.code !== 48 && !/already exists/i.test(err?.message || '')) throw err;
    }
  }

  /** Pages a collection sorted by (field desc, _id desc) with an opaque cursor. */
  async function page(collection, filter, { limit = 100, cursor, projection, field }) {
    const q = { ...filter };
    const c = decodeCursor(cursor);
    if (c) {
      const v = field === 'ts' || field === 'createdAt' ? new Date(c.v) : c.v;
      const cond = { $or: [{ [field]: { $lt: v } }, { [field]: v, _id: { $lt: c.id } }] };
      q.$and = [...(q.$and || []), cond];
    }
    const n = Math.max(1, Math.min(Number(limit) || 100, 1000));
    const opts = { sort: { [field]: -1, _id: -1 } };
    if (projection) opts.projection = projection;
    const docs = await collection.find(q, opts).limit(n + 1).toArray();
    const hasMore = docs.length > n;
    const items = hasMore ? docs.slice(0, n) : docs;
    const last = items[items.length - 1];
    const nextCursor = hasMore && last ? encodeCursor({ v: last[field], id: last._id }) : null;
    return { items, nextCursor };
  }

  const runs = {
    async create(doc) {
      const now = new Date();
      const d = { ...doc, createdAt: doc.createdAt ? toDate(doc.createdAt) : now, updatedAt: now };
      if (d._id === undefined) d._id = d.id ?? undefined;
      if (d._id === undefined) delete d._id;
      if (!d.statusHistory && d.status) d.statusHistory = [{ status: d.status, at: now, reason: null }];
      const r = await col.runs.insertOne(d);
      return { ...d, _id: r.insertedId };
    },
    get(id) {
      return col.runs.findOne({ _id: id });
    },
    /**
     * Lists runs newest first.
     * @param {{ status?: string|string[], owner?: string, limit?: number, cursor?: string }} [q]
     *   owner filters on owner.id.
     */
    list({ status, owner, limit, cursor } = {}) {
      const filter = {};
      if (status) filter.status = Array.isArray(status) ? { $in: status } : status;
      if (owner !== undefined && owner !== null && owner !== '') filter['owner.id'] = String(owner);
      return page(col.runs, filter, { limit, cursor, field: 'createdAt' });
    },
    /** Counts the runs of a user that count against the quota (see quotaActiveFilter). */
    countActiveByOwner(userId) {
      return col.runs.countDocuments({ 'owner.id': String(userId), ...quotaActiveFilter() });
    },
    async update(id, patch) {
      return col.runs.findOneAndUpdate(
        { _id: id },
        { $set: { ...patch, updatedAt: new Date() } },
        { returnDocument: 'after' },
      );
    },
    /**
     * Adds stored events to the run's counter (used by the Run list). Activity for idle timeouts is
     * tracked separately by the lifecycle (lastActivityAt), because system events must not count.
     */
    async incEventCount(id, n) {
      if (!n) return null;
      return col.runs.updateOne({ _id: id }, { $inc: { eventCount: n } });
    },
    async setStatus(id, status, reason) {
      const at = new Date();
      return col.runs.findOneAndUpdate(
        { _id: id },
        {
          $set: { status, updatedAt: at },
          $push: { statusHistory: { status, at, reason: reason ?? null } },
        },
        { returnDocument: 'after' },
      );
    },
    async delete(id) {
      const byRun = { runId: id };
      await Promise.all([
        col.services.deleteMany(byRun),
        col.plans.deleteMany(byRun),
        col.events.deleteMany(byRun),
        col.metrics.deleteMany({ 'meta.runId': id }),
        col.reports.deleteMany(byRun),
        col.heartbeats.deleteMany(byRun),
      ]);
      const r = await col.runs.deleteOne({ _id: id });
      return r.deletedCount > 0;
    },
  };

  const sid = (runId, serviceId) => `${runId}:${serviceId}`;

  const services = {
    async upsert(runId, serviceId, patch = {}) {
      const { _id, runId: _r, serviceId: _s, ...rest } = patch;
      return col.services.findOneAndUpdate(
        { _id: sid(runId, serviceId) },
        { $set: { ...rest, updatedAt: new Date() }, $setOnInsert: { runId, serviceId, createdAt: new Date() } },
        { upsert: true, returnDocument: 'after' },
      );
    },
    get(runId, serviceId) {
      return col.services.findOne({ _id: sid(runId, serviceId) });
    },
    listByRun(runId) {
      return col.services.find({ runId }).sort({ serviceId: 1 }).toArray();
    },
    setStatus(runId, serviceId, status, reason) {
      return services.upsert(runId, serviceId, { status, statusReason: reason ?? null, statusAt: new Date() });
    },
    setTokenHash(runId, serviceId, tokenHash) {
      return services.upsert(runId, serviceId, { tokenHash });
    },
    findByTokenHash(hash) {
      return col.services.findOne({ tokenHash: hash });
    },
  };

  const plans = {
    async save(plan) {
      const d = { ...plan, _id: `${plan.runId}:${plan.serviceId}:${plan.revision}`, savedAt: new Date() };
      await col.plans.replaceOne({ _id: d._id }, d, { upsert: true });
      return d;
    },
    latest(runId, serviceId) {
      return col.plans.find({ runId, serviceId }).sort({ revision: -1 }).limit(1).next();
    },
    get(runId, serviceId, revision) {
      return col.plans.findOne({ _id: `${runId}:${serviceId}:${revision}` });
    },
  };

  const events = {
    async insertBatch(list) {
      if (!list || !list.length) return { accepted: 0, duplicates: 0 };
      const docs = list.map((e) => {
        const d = { ...e };
        if (d._id === undefined && d.id !== undefined) d._id = d.id;
        if (d.ts !== undefined) d.ts = toDate(d.ts);
        return d;
      });
      let accepted = 0;
      let duplicates = 0;
      let dupDocs = [];
      try {
        const r = await col.events.insertMany(docs, { ordered: false });
        accepted = r.insertedCount;
      } catch (err) {
        const wes = writeErrorsOf(err);
        if (!wes || wes.some((w) => w.code !== DUP)) throw err;
        accepted = err.result?.insertedCount ?? err.insertedCount ?? docs.length - wes.length;
        dupDocs = wes.map((w) => docs[w.index]);
      }
      for (const d of dupDocs) {
        if (d.phase === 'closed') {
          const r = await col.events.replaceOne({ _id: d._id, phase: { $ne: 'closed' } }, d);
          if (r.modifiedCount > 0) {
            accepted += 1;
            continue;
          }
        }
        duplicates += 1;
      }
      return { accepted, duplicates };
    },
    find(filter = {}, { limit, cursor, projection } = {}) {
      return page(col.events, filter, { limit, cursor, projection, field: 'ts' });
    },
    get(id) {
      return col.events.findOne({ _id: id });
    },
    countByRun(runId) {
      return col.events.countDocuments({ runId });
    },
  };

  const metrics = {
    async insertDeltas(docs) {
      if (!docs || !docs.length) return { inserted: 0 };
      const prepared = docs.map((d) => ({ ...d, ts: toDate(d.ts) }));
      const r = await col.metrics.insertMany(prepared, { ordered: false });
      return { inserted: r.insertedCount };
    },
    /**
     * Aggregates metric deltas into time buckets.
     * @param {{ runId: string, from?: Date|string, to?: Date|string, step?: number, groupBy?: string[]|string }} q
     *   step is the bucket width in seconds (default 60, 0 = a single bucket); groupBy lists meta fields.
     * @returns {Promise<object[]>} Rows { t, group, count, errors, bytesIn, bytesOut, latency }.
     */
    async series({ runId, from, to, step = 60, groupBy = [] }) {
      const fields = Array.isArray(groupBy) ? groupBy : String(groupBy).split(',').map((s) => s.trim()).filter(Boolean);
      const ts = {};
      if (from) ts.$gte = toDate(from);
      if (to) ts.$lt = toDate(to);
      const match = { 'meta.runId': runId };
      if (Object.keys(ts).length) match.ts = ts;
      const stepMs = Math.max(0, Number(step) || 0) * 1000;
      const id = {};
      if (stepMs > 0) {
        id.t = {
          $toDate: { $subtract: [{ $toLong: '$ts' }, { $mod: [{ $toLong: '$ts' }, stepMs] }] },
        };
      }
      fields.forEach((f, i) => {
        id[`g${i}`] = `$meta.${f}`;
      });
      const rows = await col.metrics
        .aggregate([
          { $match: match },
          {
            $group: {
              _id: Object.keys(id).length ? id : null,
              count: { $sum: { $ifNull: ['$count', 0] } },
              errors: { $sum: { $ifNull: ['$errors', 0] } },
              bytesIn: { $sum: { $ifNull: ['$bytesIn', 0] } },
              bytesOut: { $sum: { $ifNull: ['$bytesOut', 0] } },
              violationsRequest: { $sum: { $ifNull: ['$violations.request', 0] } },
              violationsResponse: { $sum: { $ifNull: ['$violations.response', 0] } },
              latencyDocs: { $push: { $ifNull: ['$latency', []] } },
            },
          },
          { $sort: { '_id.t': 1 } },
        ])
        .toArray();
      return rows.map((r) => {
        const latency = [];
        for (const arr of r.latencyDocs) {
          arr.forEach((v, i) => {
            latency[i] = (latency[i] || 0) + (v || 0);
          });
        }
        const group = {};
        fields.forEach((f, i) => {
          group[f] = r._id?.[`g${i}`] ?? null;
        });
        const row = {
          group, count: r.count, errors: r.errors, bytesIn: r.bytesIn, bytesOut: r.bytesOut, latency,
          violations: { request: r.violationsRequest, response: r.violationsResponse },
        };
        if (r._id?.t) row.t = r._id.t;
        return row;
      });
    },
  };

  const heartbeats = {
    async get(runId, serviceId, epoch, key) {
      const d = await col.heartbeats.findOne({ _id: `${runId}:${serviceId}:${epoch}:${key}` });
      return d ? d.counters : null;
    },
    async set(runId, serviceId, epoch, key, counters) {
      await col.heartbeats.replaceOne(
        { _id: `${runId}:${serviceId}:${epoch}:${key}` },
        { _id: `${runId}:${serviceId}:${epoch}:${key}`, runId, serviceId, epoch, key, counters, updatedAt: new Date() },
        { upsert: true },
      );
    },
  };

  const reports = {
    async save(report) {
      const d = { ...report, createdAt: report.createdAt ? toDate(report.createdAt) : new Date() };
      if (d._id === undefined && d.id !== undefined) d._id = d.id;
      if (d._id === undefined) delete d._id;
      const r = d._id === undefined ? await col.reports.insertOne(d) : await col.reports.replaceOne({ _id: d._id }, d, { upsert: true });
      return d._id === undefined ? { ...d, _id: r.insertedId } : d;
    },
    get(id) {
      return col.reports.findOne({ _id: id });
    },
    listByRun(runId) {
      return col.reports.find({ runId }).sort({ createdAt: -1 }).toArray();
    },
  };

  const retention = {
    async purgeOlderThan(date) {
      const d = toDate(date);
      const [e, m] = await Promise.all([
        col.events.deleteMany({ ts: { $lt: d } }),
        col.metrics.deleteMany({ ts: { $lt: d } }),
      ]);
      return { events: e.deletedCount, metrics: m.deletedCount };
    },
  };

  return {
    async ensureIndexes() {
      await ensureMetricsCollection();
      await Promise.all([
        col.events.createIndexes([
          { key: { runId: 1, ts: -1 } },
          { key: { runId: 1, serviceId: 1, ts: -1 } },
          { key: { traceId: 1 } },
          { key: { runId: 1, operationKey: 1, ts: -1 } },
          { key: { runId: 1, decision: 1, ts: -1 } },
          { key: { runId: 1, 'response.status': 1, ts: -1 } },
          { key: { runId: 1, phase: 1 } },
        ]),
        col.services.createIndexes([{ key: { runId: 1 } }, { key: { tokenHash: 1 }, sparse: true }]),
        col.plans.createIndex({ runId: 1, serviceId: 1, revision: -1 }, { unique: true }),
        col.runs.createIndexes([{ key: { createdAt: -1 } }, { key: { 'owner.id': 1, createdAt: -1 } }]),
        col.metrics.createIndex({ 'meta.runId': 1, ts: -1 }).catch(() => {}),
      ]);
    },
    runs,
    services,
    plans,
    events,
    metrics,
    heartbeats,
    reports,
    retention,
  };
}
