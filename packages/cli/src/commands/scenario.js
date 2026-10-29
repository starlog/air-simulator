// airsim scenario: "scenario run <runId> <file> [--service <svc>]".
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import YAML from 'yaml';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const USAGE_LINE = '오류: scenario run <runId> <file> [--service <svc>]\n';

/**
 * Runs a YAML scenario against a Run and prints per-step results.
 * POST /api/sim/runs/:runId/scenarios { scenario } -> 202 { reportId }; GET .../scenarios/:reportId until finishedAt.
 * Exit 0 when every step passed, 8 otherwise.
 */
export async function run(args, ctx) {
  const [sub, runId, file] = args.positionals;
  if (sub !== 'run' || !runId || !file) { ctx.stderr.write(USAGE_LINE); return 2; }
  let scenario;
  try {
    scenario = YAML.parse(await readFile(resolve(ctx.cwd || process.cwd(), file), 'utf8'));
  } catch (e) {
    ctx.stderr.write(`오류: 시나리오 파일을 읽을 수 없습니다 (${file}): ${e.message}\n`);
    return 2;
  }
  if (!scenario || typeof scenario !== 'object' || !Array.isArray(scenario.steps)) {
    ctx.stderr.write(`오류: 시나리오 파일에 steps 배열이 필요합니다 (${file})\n`);
    return 2;
  }
  const dflt = args.options.service;
  if (dflt) scenario = { ...scenario, steps: scenario.steps.map((s) => (s && !s.service ? { ...s, service: dflt } : s)) };

  const base = `/api/sim/runs/${encodeURIComponent(runId)}/scenarios`;
  const started = await ctx.api.post(base, { scenario });
  const reportId = started?.reportId;
  if (!reportId) { ctx.stderr.write('오류: 서버가 reportId 를 반환하지 않았습니다\n'); return 1; }
  const path = `${base}/${encodeURIComponent(reportId)}`;
  const pollMs = Number(ctx.env?.AIRSIM_POLL_MS) || 1000;
  let report = await ctx.api.get(path);
  for (let i = 0; i < 3600 && !report?.finishedAt; i++) {
    await sleep(pollMs);
    report = await ctx.api.get(path);
  }
  if (!report?.finishedAt) { ctx.stderr.write(`오류: 시나리오가 끝나지 않았습니다 (report ${reportId})\n`); return 1; }

  const results = report.results || [];
  const allPassed = results.length > 0 && results.every((r) => r.status === 'passed');
  if (args.options.json) {
    ctx.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    ctx.stdout.write(`시나리오 ${scenario.name || file} (report ${reportId})\n`);
    for (const r of results) {
      const http = r.httpStatus !== undefined ? ` [${r.httpStatus}]` : '';
      const reason = r.reason ? ` - ${r.reason}` : '';
      ctx.stdout.write(`  ${String(r.status).toUpperCase()} #${r.step} ${r.operation} (${r.service})${http}${reason}\n`);
    }
    const passed = results.filter((r) => r.status === 'passed').length;
    ctx.stdout.write(`결과: ${allPassed ? '통과' : '실패'} (${passed}/${results.length})\n`);
  }
  return allPassed ? 0 : 8;
}
