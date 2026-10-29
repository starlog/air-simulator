// Hourly retention job: purges events/metrics older than config.retentionDays.
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * Start the retention timer.
 * @param {{store: object, config: {retentionDays: number}, log?: object}} ctx
 * @returns {{stop: () => void, runOnce: () => Promise<object|null>}}
 */
export function startRetention(ctx) {
  const runOnce = async () => {
    try {
      const days = ctx.config?.retentionDays ?? 7;
      const result = await ctx.store.retention.purgeOlderThan(new Date(Date.now() - days * DAY_MS));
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
