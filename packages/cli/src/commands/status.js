// airsim status command.

/** Expose URLs of one service: GET /api/sim/runs/:id returns them at run level as [{ serviceId, port, hostPort, url }]. */
const exposeOf = (run, serviceId) => (run.expose || [])
  .filter((e) => e.serviceId === serviceId)
  .map((e) => e.url ?? `${e.hostPort}`)
  .join(', ');

/** Runs "status [runId]". */
export async function run(args, ctx) {
  const out = ctx.stdout;
  const id = args.positionals[0];
  if (!id) {
    const res = await ctx.api.get('/api/sim/runs', { owner: args.options.all ? 'all' : 'me' });
    if (args.options.json) { out.write(JSON.stringify(res, null, 2) + '\n'); return 0; }
    const runs = Array.isArray(res) ? res : res?.items || res?.runs || [];
    if (!runs.length) out.write('Run이 없습니다\n');
    for (const r of runs) out.write(`${r.id ?? r.runId}\t${r.status}\t${r.name ?? ''}\t${r.owner?.email ?? ''}\t${r.expiresAt ?? ''}\n`);
    return 0;
  }
  const r = await ctx.api.get(`/api/sim/runs/${id}`);
  if (args.options.json) { out.write(JSON.stringify(r, null, 2) + '\n'); return 0; }
  out.write(`Run ${r.runId ?? r.id}  ${r.status}${r.name ? '  ' + r.name : ''}\n`);
  if (r.owner?.email) out.write(`소유자: ${r.owner.email}\n`);
  if (r.expiresAt) out.write(`만료: ${r.expiresAt}\n`);
  if (r.baseline?.name) out.write(`baseline: ${r.baseline.name}@${r.baseline.revision}\n`);
  out.write('서비스\t상태\t헬스\t플랜\t노출 URL\n');
  for (const s of r.services || []) {
    const id = s.serviceId ?? s.id;
    const health = s.proxy?.health?.status ?? s.health ?? '';
    const rev = s.planRevision != null ? `r${s.planRevision}` : '';
    out.write(`  ${id}\t${s.status ?? ''}\t${health}\t${rev}\t${exposeOf(r, id)}\n`);
  }
  return 0;
}
