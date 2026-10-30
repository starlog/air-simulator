// airsim replay <runId> <eventId> [--json]: re-sends a recorded event (docs/m4-contracts.md §L).

/** Runs "replay <runId> <eventId>". API errors propagate (main prints the server code, exit 1/6). */
export async function run(args, ctx) {
  const [runId, eventId] = args.positionals;
  if (!runId || !eventId) {
    ctx.stderr.write('사용법: replay <runId> <eventId> [--json]\n');
    return 2;
  }
  const res = await ctx.api.post(
    `/api/sim/runs/${encodeURIComponent(runId)}/events/${encodeURIComponent(eventId)}/replay`, {});
  if (args.options.json) {
    ctx.stdout.write(`${JSON.stringify(res)}\n`);
    return 0;
  }
  const skipped = Array.isArray(res?.skippedHeaders) ? res.skippedHeaders : [];
  ctx.stdout.write(`새 이벤트 id: ${res?.eventId}\n`);
  ctx.stdout.write(`replayOf: ${res?.replayOf}\n`);
  ctx.stdout.write(`제외한 헤더: ${skipped.length ? skipped.join(', ') : '(없음)'}\n`);
  return 0;
}
