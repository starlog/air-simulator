// airsim conform command.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Runs "conform <runId> --service <svc> [--protocol <id|name>] [--select a,b] [--include-unsafe] [--all]".
 * Exit 1 when any case failed.
 */
export async function run(args, ctx) {
  const id = args.positionals[0];
  const svc = args.options.service;
  if (!id || !svc) { ctx.stderr.write('오류: conform <runId> --service <svc>\n'); return 2; }
  const o = args.options;
  const body = { service: svc, includeUnsafe: !!o['include-unsafe'], all: !!o.all };
  if (o.protocol) body.protocol = String(o.protocol);
  if (o.select) body.select = String(o.select).split(',').map((s) => s.trim()).filter(Boolean);
  // POST /runs/:runId/conformance { service, protocol?, select?, includeUnsafe, all } -> 202 { reportId }; GET .../conformance/:reportId until finishedAt.
  const base = `/api/sim/runs/${encodeURIComponent(id)}/conformance`;
  const started = await ctx.api.post(base, body);
  const reportId = started?.reportId;
  if (!reportId) { ctx.stderr.write('오류: 서버가 reportId 를 반환하지 않았습니다\n'); return 1; }
  const path = `${base}/${encodeURIComponent(reportId)}`;
  const pollMs = Number(ctx.env?.AIRSIM_POLL_MS) || 1000;
  let report = await ctx.api.get(path);
  for (let i = 0; i < 3600 && !report?.finishedAt; i++) {
    await sleep(pollMs);
    report = await ctx.api.get(path);
  }
  if (!report?.finishedAt) { ctx.stderr.write(`오류: 적합성 테스트가 끝나지 않았습니다 (report ${reportId})\n`); return 1; }
  if (o.json) ctx.stdout.write(JSON.stringify(report, null, 2) + '\n');
  const s = report.summary || {};
  const failed = s.failed ?? 0;
  if (!o.json) {
    const total = (s.passed ?? 0) + failed + (s.inconclusive ?? 0) + (s.skipped ?? 0);
    ctx.stdout.write(`적합성 결과: 전체 ${total} 통과 ${s.passed ?? 0} 실패 ${failed} 불확정 ${s.inconclusive ?? 0} 건너뜀 ${s.skipped ?? 0}\n`);
    const failures = (report.results || []).filter((c) => c.status === 'failed');
    for (const f of failures) ctx.stdout.write(`  FAIL ${f.operation ?? ''}: ${f.reason ?? ''}\n`);
  }
  return failed > 0 ? 1 : 0;
}
