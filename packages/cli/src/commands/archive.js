// airsim archive: ls [--all] | get <runId> [-o file] | import <runId> (M3 §S12, FR-9.1).
import { resolve } from 'node:path';

const w = (s, t) => s.write(t);
const BASE = '/api/sim/archives';
const USAGE = '사용법: archive ls [--all] | get <runId> [-o <파일>] | import <runId>\n';

const fmtSize = (n) => {
  if (!Number.isFinite(n)) return '';
  const u = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i += 1; }
  return `${i ? v.toFixed(1) : v}${u[i]}`;
};
const ownerName = (o) => (o ? (o.name || o.email || o.id || '') : '');

async function ls(args, ctx) {
  const res = await ctx.api.get(BASE, { owner: args.options.all ? 'all' : 'me' });
  const items = res?.items || [];
  if (args.options.json) { w(ctx.stdout, JSON.stringify(res, null, 2) + '\n'); return 0; }
  if (!items.length) { w(ctx.stdout, '(아카이브 없음)\n'); return 0; }
  const rows = [['RUN', 'NAME', 'OWNER', 'SIZE', 'CREATED', 'EXPIRES', 'IMPORTED'],
    ...items.map((a) => [a.runId ?? a._id, a.runName ?? '', ownerName(a.owner), fmtSize(a.sizeBytes), a.createdAt ?? '', a.expiresAt ?? '', a.imported ? 'yes' : ''])];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  for (const r of rows) w(ctx.stdout, r.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd() + '\n');
  return 0;
}

async function get(args, ctx) {
  const runId = args.positionals[1];
  if (!runId) { w(ctx.stderr, '오류: runId를 지정하세요\n' + USAGE); return 2; }
  let out = args.options.o ?? args.options.out;
  if (!out) {
    // Default name keeps the archive's real extension (.tar.zst or .tar.gz) when the index lists it.
    let ext = 'tar.gz';
    try {
      const list = await ctx.api.get(BASE, { owner: 'all' });
      const hit = (list?.items || []).find((a) => (a.runId ?? a._id) === runId);
      const m = hit?.file && /\.(tar\.(?:zst|gz))$/.exec(String(hit.file));
      if (m) ext = m[1];
    } catch { /* fall back to the default extension */ }
    out = `${runId}.${ext}`;
  }
  const target = resolve(ctx.cwd || process.cwd(), out);
  await ctx.api.download(`${BASE}/${encodeURIComponent(runId)}`, target);
  if (args.options.json) w(ctx.stdout, JSON.stringify({ runId, file: target }) + '\n');
  else w(ctx.stdout, `아카이브 저장됨: ${target}\n`);
  return 0;
}

async function importRun(args, ctx) {
  const runId = args.positionals[1];
  if (!runId) { w(ctx.stderr, '오류: runId를 지정하세요\n' + USAGE); return 2; }
  const res = await ctx.api.post(`${BASE}/${encodeURIComponent(runId)}/import`);
  if (args.options.json) { w(ctx.stdout, JSON.stringify(res, null, 2) + '\n'); return 0; }
  w(ctx.stdout, `Run ${res?.runId ?? runId} 가져옴 (읽기 전용): 이벤트 ${res?.events ?? 0}, 메트릭 ${res?.metrics ?? 0}, 리포트 ${res?.reports ?? 0}, 본문 ${res?.bodies ?? 0}\n`);
  return 0;
}

/** Runs "archive <ls|get|import>". */
export async function run(args, ctx) {
  const sub = args.positionals[0];
  if (sub === 'ls') return ls(args, ctx);
  if (sub === 'get') return get(args, ctx);
  if (sub === 'import') return importRun(args, ctx);
  // Unknown subcommand: usage error (exit 1 keeps the foundation stub contract: "not implemented" message).
  w(ctx.stderr, `명령이 아직 구현되지 않았습니다: archive ${sub ?? ''}\n${USAGE}`.replace(': archive \n', '\n'));
  return 1;
}
