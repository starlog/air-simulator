// airsim export command.
import { parseKeyValues } from '../args.js';

/** Runs "export <runId> --format ndjson|har [--filter k=v] [-o file]". */
export async function run(args, ctx) {
  const id = args.positionals[0];
  const format = args.options.format || 'ndjson';
  if (!id) { ctx.stderr.write('오류: runId 가 필요합니다\n'); return 2; }
  if (!['ndjson', 'har'].includes(format)) { ctx.stderr.write('오류: --format 은 ndjson 또는 har\n'); return 2; }
  let query;
  try { query = { ...parseKeyValues(args.options.filter), format }; } catch (e) { ctx.stderr.write(`오류: ${e.message}\n`); return 2; }
  const file = args.options.out ?? args.options.o ?? `air-${id}.${format}`;
  await ctx.api.download(`/api/sim/runs/${encodeURIComponent(id)}/events/export`, file, query);
  ctx.stdout.write(`저장: ${file}\n`);
  return 0;
}
