// airsim restart command.

/** Runs "restart <runId> <svc>". */
export async function run(args, ctx) {
  const [id, svc] = args.positionals;
  if (!id || !svc) { ctx.stderr.write('오류: restart <runId> <service>\n'); return 2; }
  await ctx.api.post(`/api/sim/runs/${id}/services/${svc}/restart`, {});
  ctx.stdout.write(`재시작 요청: ${id}/${svc}\n`);
  return 0;
}
