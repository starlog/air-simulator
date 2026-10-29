// airsim assert <runId>: CI gate over GET /api/sim/runs/:runId/assert (FR-9.5, §S17).
// Exit codes: 0 all thresholds hold, 2 bad arguments, 8 assertion failed.

const EXIT_BAD_ARGS = 2;
const EXIT_ASSERT_FAILED = 8;

/** Parses a non-negative number option; returns undefined when absent, NaN when invalid. */
function numberOption(value) {
  if (value === undefined) return undefined;
  const n = Number(value);
  return value !== '' && Number.isFinite(n) && n >= 0 ? n : NaN;
}

/** Evaluates the thresholds for one service row; returns the list of failure reasons. */
function evaluate(svc, t) {
  const reasons = [];
  const violations = (Number(svc.violations?.request) || 0) + (Number(svc.violations?.response) || 0);
  const ratio = Number(svc.simulateRatio) || 0;
  const conformance = svc.conformance?.status ?? 'none';
  if (t.maxRatio !== undefined && ratio > t.maxRatio) reasons.push(`simulateRatio ${ratio.toFixed(3)} > ${t.maxRatio}`);
  if (t.maxViolations !== undefined && violations > t.maxViolations) reasons.push(`violations ${violations} > ${t.maxViolations}`);
  if (t.conformance && conformance !== t.conformance) reasons.push(`conformance ${conformance} != ${t.conformance}`);
  return { reasons, violations, ratio, conformance };
}

/** Runs "assert <runId>". */
export async function run(args, ctx) {
  const out = ctx.stdout || ctx.out;
  const err = ctx.stderr || ctx.err;
  const runId = args.positionals[0];
  if (!runId) { err.write('사용법: airsim assert <runId> [--service id] [--max-simulate-ratio n] [--max-violations n] [--conformance pass]\n'); return EXIT_BAD_ARGS; }
  const o = args.options;
  const maxRatio = numberOption(o['max-simulate-ratio']);
  const maxViolations = numberOption(o['max-violations']);
  if (Number.isNaN(maxRatio)) { err.write('오류: --max-simulate-ratio 는 0 이상의 숫자여야 합니다\n'); return EXIT_BAD_ARGS; }
  if (Number.isNaN(maxViolations)) { err.write('오류: --max-violations 는 0 이상의 정수여야 합니다\n'); return EXIT_BAD_ARGS; }
  if (o.conformance !== undefined && o.conformance !== 'pass') { err.write('오류: --conformance 는 pass 만 지원합니다\n'); return EXIT_BAD_ARGS; }

  const query = o.service ? { service: o.service } : undefined;
  const res = await ctx.api.get(`/api/sim/runs/${encodeURIComponent(runId)}/assert`, query);
  const services = res?.services || [];
  const t = { maxRatio, maxViolations, conformance: o.conformance };
  const rows = services.map((s) => ({ svc: s, ...evaluate(s, t) }));
  const failed = rows.some((r) => r.reasons.length) || services.length === 0;

  if (o.json) {
    out.write(JSON.stringify({ runId: res?.runId ?? runId, passed: !failed, services: rows.map((r) => ({ serviceId: r.svc.serviceId, passed: !r.reasons.length, reasons: r.reasons })) }, null, 2) + '\n');
    return failed ? EXIT_ASSERT_FAILED : 0;
  }
  out.write('서비스\t오퍼레이션\tsimulate\treject\tbypass\t비율\t위반\tconformance\t결과\n');
  for (const r of rows) {
    const s = r.svc;
    out.write(`${s.serviceId}\t${s.operations ?? 0}\t${s.simulate ?? 0}\t${s.reject ?? 0}\t${s.bypass ?? 0}\t${r.ratio.toFixed(3)}\t${r.violations}\t${r.conformance}\t${r.reasons.length ? 'FAIL' : 'PASS'}\n`);
  }
  for (const r of rows) for (const reason of r.reasons) err.write(`단언 실패 [${r.svc.serviceId}]: ${reason}\n`);
  if (!services.length) err.write('단언 실패: 평가할 서비스가 없습니다\n');
  out.write(failed ? '단언 실패\n' : '단언 통과\n');
  return failed ? EXIT_ASSERT_FAILED : 0;
}
