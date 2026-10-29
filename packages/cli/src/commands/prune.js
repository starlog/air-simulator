// airsim prune command.

/** Runs "prune [--run id]". */
export async function run(args, ctx) {
  const body = {};
  const runId = args.options.run ?? args.positionals[0];
  if (runId) body.runId = runId;
  const res = await ctx.api.post('/api/sim/prune', body);
  if (args.options.json) ctx.stdout.write(JSON.stringify(res, null, 2) + '\n');
  else ctx.stdout.write(`정리 완료${res?.removed !== undefined ? `: ${Array.isArray(res.removed) ? res.removed.length : res.removed}개 제거` : ''}\n`);
  return 0;
}
