// airsim conform command.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs "conform <runId> --service <svc>". Exit 1 when any case failed. */
export async function run(args, ctx) {
  const id = args.positionals[0];
  const svc = args.options.service;
  if (!id || !svc) { ctx.stderr.write('오류: conform <runId> --service <svc>\n'); return 2; }
  const o = args.options;
  const body = { includeUnsafe: !!o['include-unsafe'], all: !!o.all };
  if (o.select) body.select = String(o.select).split(',').map((s) => s.trim()).filter(Boolean);
  const base = `/api/sim/runs/${id}/services/${svc}/conformance`;
  const started = await ctx.api.post(base, body);
  const reportId = started?.reportId ?? started?.id;
  const path = reportId ? `${base}/${reportId}` : base;
  const pollMs = Number(ctx.env?.AIRSIM_POLL_MS) || 1000;
  let report = started;
  for (let i = 0; i < 3600 && !(report?.finished || report?.status === 'finished' || report?.finishedAt); i++) {
    await sleep(pollMs);
    report = await ctx.api.get(path);
  }
  if (o.json) ctx.stdout.write(JSON.stringify(report, null, 2) + '\n');
  const s = report.summary || {};
  const failed = s.failed ?? 0;
  if (!o.json) {
    ctx.stdout.write(`적합성 결과: 전체 ${s.total ?? ''} 통과 ${s.passed ?? ''} 실패 ${failed} 건너뜀 ${s.skipped ?? 0}\n`);
    const failures = report.failures || (report.results || report.cases || []).filter((c) => c.status === 'failed' || c.passed === false);
    for (const f of failures) ctx.stdout.write(`  FAIL ${f.operation ?? f.key ?? f.name ?? ''}: ${f.message ?? f.reason ?? ''}\n`);
  }
  return failed > 0 ? 1 : 0;
}
