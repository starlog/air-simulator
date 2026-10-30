// airsim scenario: "scenario run <runId> <file> [--service <svc>] [--load --concurrency N --duration 60s]" and
// "scenario stop <runId> <reportId>" (M4 §L).
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import YAML from 'yaml';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const USAGE_LINE = '오류: scenario run <runId> <file> [--service <svc>] [--load --concurrency N --duration 60s] | scenario stop <runId> <reportId>\n';
const DURATION_RE = /^\d+(\.\d+)?(ms|s|m|h)?$/;
const fmtMs = (v) => (Number.isFinite(Number(v)) ? String(Math.round(Number(v) * 10) / 10) : '-');

/** Prints the final per-step table of a load report. */
function printLoadTable(out, load) {
  const steps = Array.isArray(load?.steps) ? load.steps : [];
  const rows = [['step', 'operation', 'count', 'errors', 'p50', 'p95', 'p99']].concat(
    steps.map((s) => [String(s.step), String(s.operation ?? ''), String(s.count ?? 0), String(s.errors ?? 0), fmtMs(s.p50), fmtMs(s.p95), fmtMs(s.p99)]),
  );
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) out.write('  ' + r.map((c, i) => (i === 1 ? c.padEnd(widths[i]) : c.padStart(widths[i]))).join('  ') + '\n');
}

/**
 * Runs a YAML scenario against a Run and prints per-step results.
 * POST /api/sim/runs/:runId/scenarios { scenario } -> 202 { reportId }; GET .../scenarios/:reportId until finishedAt.
 * Exit 0 when every step passed, 8 otherwise.
 */
export async function run(args, ctx) {
  const [sub, runId, file] = args.positionals;
  if (sub === 'stop') {
    if (!runId || !file || args.positionals.length !== 3) { ctx.stderr.write(USAGE_LINE); return 2; }
    const res = await ctx.api.post(`/api/sim/runs/${encodeURIComponent(runId)}/scenarios/${encodeURIComponent(file)}/stop`, {});
    if (args.options.json) ctx.stdout.write(JSON.stringify(res ?? { reportId: file }, null, 2) + '\n');
    else ctx.stdout.write(`중지 요청됨 (report ${res?.reportId || file})\n`);
    return 0;
  }
  if (sub !== 'run' || !runId || !file) { ctx.stderr.write(USAGE_LINE); return 2; }
  const loadMode = args.options.load === true;
  let load;
  if (loadMode) {
    const { concurrency, duration } = args.options;
    if (concurrency === undefined || duration === undefined) {
      ctx.stderr.write('오류: --load 에는 --concurrency N 과 --duration <예: 60s> 가 필요합니다\n');
      return 2;
    }
    if (!/^[1-9]\d*$/.test(String(concurrency))) { ctx.stderr.write(`오류: --concurrency 는 1 이상의 정수여야 합니다 (${concurrency})\n`); return 2; }
    if (!DURATION_RE.test(String(duration)) || Number.parseFloat(duration) <= 0) {
      ctx.stderr.write(`오류: --duration 형식이 올바르지 않습니다 (${duration}); 예: 500ms, 60s, 5m\n`);
      return 2;
    }
    load = { concurrency: Number(concurrency), duration: String(duration) };
  } else if (args.options.concurrency !== undefined || args.options.duration !== undefined) {
    ctx.stderr.write('오류: --concurrency / --duration 은 --load 와 함께만 사용할 수 있습니다\n');
    return 2;
  }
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
  const started = await ctx.api.post(base, load ? { scenario, load } : { scenario });
  const reportId = started?.reportId;
  if (!reportId) { ctx.stderr.write('오류: 서버가 reportId 를 반환하지 않았습니다\n'); return 1; }
  const path = `${base}/${encodeURIComponent(reportId)}`;
  const pollMs = Number(ctx.env?.AIRSIM_POLL_MS) || (loadMode ? 2000 : 1000);
  let lastProgress = '';
  const showProgress = (r) => {
    const p = r?.progress;
    if (!loadMode || !p || args.options.json || r.finishedAt) return;
    const line = `진행 ${Math.round(Number(p.elapsedMs || 0) / 1000)}s 반복 ${p.iterations} 요청 ${p.requests} 오류 ${p.errors} rps ${fmtMs(p.rps)}\n`;
    if (line !== lastProgress) { lastProgress = line; ctx.stdout.write(line); }
  };
  let report = await ctx.api.get(path);
  showProgress(report);
  for (let i = 0; i < 3600 && !report?.finishedAt; i++) {
    await sleep(pollMs);
    report = await ctx.api.get(path);
    showProgress(report);
  }
  if (!report?.finishedAt) { ctx.stderr.write(`오류: 시나리오가 끝나지 않았습니다 (report ${reportId})\n`); return 1; }

  if (loadMode || report.mode === 'load') {
    const ok = report.status === 'passed';
    if (args.options.json) {
      ctx.stdout.write(JSON.stringify(report, null, 2) + '\n');
    } else {
      const l = report.load;
      ctx.stdout.write(`부하 시나리오 ${scenario.name || file} (report ${reportId})${report.stopped ? ' [중지됨]' : ''}\n`);
      if (l) {
        ctx.stdout.write(`  반복 ${l.iterations} 요청 ${l.requests} 오류 ${l.errors} 시간 ${fmtMs(l.durationMs)}ms\n`);
        printLoadTable(ctx.stdout, l);
      } else {
        ctx.stdout.write(`  결과 없음${report.reason ? ` - ${report.reason}` : ''}\n`);
      }
      ctx.stdout.write(`결과: ${ok ? '통과' : '실패'}\n`);
    }
    return ok ? 0 : 8;
  }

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
