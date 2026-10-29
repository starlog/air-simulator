// airsim down command.

/** Runs "down <runId|--all>". */
export async function run(args, ctx) {
  const ids = [...args.positionals];
  if (args.options.all) {
    const list = await ctx.api.get('/api/sim/runs');
    const runs = Array.isArray(list) ? list : list?.runs || [];
    for (const r of runs) if (!['stopped', 'failed'].includes(r.status)) ids.push(r.id ?? r.runId);
  } else if (!ids.length) {
    ctx.stderr.write('오류: runId 또는 --all 이 필요합니다\n');
    return 2;
  }
  for (const id of ids) {
    await ctx.api.post(`/api/sim/runs/${id}/stop`, {});
    ctx.stdout.write(`중지 요청: ${id}\n`);
  }
  if (!ids.length) ctx.stdout.write('중지할 Run이 없습니다\n');
  return 0;
}
