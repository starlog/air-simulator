// airsim extend command: extends the lifetime of a Run.

/** Runs "extend <runId> [--ttl 2h]". */
export async function run(args, ctx) {
  const id = args.positionals[0];
  if (!id) {
    ctx.stderr.write('사용법: airsim extend <runId> [--ttl 2h]\n');
    return 2;
  }
  const body = args.options.ttl ? { ttl: args.options.ttl } : {};
  const res = await ctx.api.post(`/api/sim/runs/${encodeURIComponent(id)}/extend`, body);
  if (args.options.json) ctx.stdout.write(JSON.stringify(res, null, 2) + '\n');
  else ctx.stdout.write(`Run ${res.runId ?? id} 만료 시각: ${res.expiresAt}\n`);
  return 0;
}
