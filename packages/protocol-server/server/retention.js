// Hourly retention job: purges events/metrics older than config.retentionDays.
// Before purging, finished runs whose events are about to go are archived (M3 §S12); data of imported
// (read-only, runs.archived = true) runs is kept until the run is deleted.
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const FINAL_STATUSES = new Set(['stopped', 'failed']);

/**
 * Archives every finished run that still has events older than `cutoff` (ctx.archives; best effort).
 * Runs that opted out (run.archive: false), imported runs and active runs are skipped.
 * @param {object} ctx
 * @param {Date} cutoff
 * @returns {Promise<{ archived: string[], failed: string[] }>}
 */
export async function archiveBeforePurge(ctx, cutoff) {
  const out = { archived: [], failed: [] };
  const archives = ctx.archives;
  const ensure = archives?.ensureArchived ?? archives?.archiveRun;
  if (typeof ensure !== 'function' || !ctx.db) return out;
  const runIds = await ctx.db.collection('events').distinct('runId', { ts: { $lt: cutoff } });
  for (const runId of runIds) {
    if (typeof runId !== 'string') continue;
    const run = await ctx.store.runs.get(runId);
    if (!run || run.archived || !FINAL_STATUSES.has(run.status) || run.config?.run?.archive === false) continue;
    try {
      const r = await ensure.call(archives, runId);
      if (r) out.archived.push(runId);
    } catch (err) {
      out.failed.push(runId);
      ctx.log?.warn?.({ err: err?.message, runId }, 'archive before purge failed');
    }
  }
  return out;
}

/**
 * Purges events/metrics older than `cutoff`, keeping the data of imported runs (runs.archived = true) and of
 * the runs listed in `keepRunIds` (e.g. whose archive could not be written; retried next hour).
 * Without a database handle (or with nothing to keep) the store's purge is used as is.
 * @param {object} ctx
 * @param {Date} cutoff
 * @param {string[]} [keepRunIds]
 * @returns {Promise<{ events: number, metrics: number }>}
 */
export async function purgeOlderThan(ctx, cutoff, keepRunIds = []) {
  const imported = ctx.db ? await ctx.db.collection('runs').distinct('_id', { archived: true }) : [];
  const keep = [...new Set([...imported, ...(ctx.db ? keepRunIds : [])])];
  if (!keep.length) return ctx.store.retention.purgeOlderThan(cutoff);
  const [e, m] = await Promise.all([
    ctx.db.collection('events').deleteMany({ ts: { $lt: cutoff }, runId: { $nin: keep } }),
    ctx.db.collection('metrics').deleteMany({ ts: { $lt: cutoff }, 'meta.runId': { $nin: keep } }),
  ]);
  return { events: e.deletedCount, metrics: m.deletedCount };
}

/**
 * Start the retention timer.
 * @param {{store: object, config: {retentionDays: number}, db?: object, archives?: object, log?: object}} ctx
 * @returns {{stop: () => void, runOnce: () => Promise<object|null>}}
 */
export function startRetention(ctx) {
  const runOnce = async () => {
    try {
      const days = ctx.config?.retentionDays ?? 7;
      const cutoff = new Date(Date.now() - days * DAY_MS);
      let archived = null;
      try {
        archived = await archiveBeforePurge(ctx, cutoff);
      } catch (err) {
        ctx.log?.warn?.({ err: err?.message }, 'archive before purge failed');
      }
      const result = await purgeOlderThan(ctx, cutoff, archived?.failed ?? []);
      if (archived && (archived.archived.length || archived.failed.length)) result.archives = archived;
      ctx.log?.info?.({ retention: result }, 'retention purge done');
      return result;
    } catch (err) {
      ctx.log?.warn?.({ err: err?.message }, 'retention purge failed');
      return null;
    }
  };
  const timer = setInterval(runOnce, HOUR_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer), runOnce };
}
