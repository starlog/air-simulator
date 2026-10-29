// airsim status command.

const exposeOf = (s) => {
  const ex = s.expose ?? s.exposeUrls;
  return (Array.isArray(ex) ? ex : ex ? [ex] : []).map((u) => (typeof u === 'string' ? u : u.url)).join(', ');
};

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
  out.write(`Run ${r.id ?? r.runId}  ${r.status}${r.name ? '  ' + r.name : ''}\n`);
  for (const s of r.services || []) {
    out.write(`  ${s.id}\t${s.status ?? ''}\t${s.health ?? ''}\t${exposeOf(s)}\n`);
  }
  const revs = r.planRevisions || r.plans || [];
  if (revs.length) {
    out.write('플랜 리비전:\n');
    for (const p of revs) out.write(`  ${typeof p === 'object' ? `r${p.revision ?? p.rev ?? ''} ${p.serviceId ?? ''} ${p.createdAt ?? ''}`.trim() : p}\n`);
  }
  return 0;
}
