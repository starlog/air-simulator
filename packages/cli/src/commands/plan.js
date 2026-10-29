// airsim plan command.
import { applyOverlay } from '@airsim/shared/overlay';
import { parseKeyValues, parseDeclares } from '../args.js';
import { prepareFromBaseline } from './baseline.js';

const w = (s, t) => s.write(t);

/** Loads a config file and applies CLI overlays. Returns { config } or { code } after printing errors. */
async function prepare(args, ctx) {
  if (args.options.baseline) return prepareFromBaseline(args, ctx);
  const file = args.positionals[0];
  if (!file) { w(ctx.stderr, "오류: 설정 파일을 지정하세요\n"); return { code: 2 }; }
  const o = args.options;
  const loaded = await ctx.loadConfigFile(file, { env: ctx.env, cwd: ctx.cwd, set: o.set });
  if (!loaded.config) {
    for (const e of loaded.errors) w(ctx.stderr, `${e.path}: ${e.message}\n`);
    return { code: 2 };
  }
  let images, declare;
  try { images = parseKeyValues(o.image); declare = parseDeclares(o.declare); } catch (e) {
    w(ctx.stderr, `오류: ${e.message}\n`); return { code: 2 };
  }
  const r = applyOverlay(loaded.config, { images, virtual: o.virtual || [], only: o.only || null, declare });
  if (r.errors.length) {
    for (const e of r.errors) w(ctx.stderr, `${e.path}: ${e.message}\n`);
    return { code: 2 };
  }
  return { config: r.config, overlay: r.overlay, warnings: loaded.warnings };
}

function table(rows) {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map((r) => r.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
}

/** Runs "plan <file>". */
export async function run(args, ctx) {
  const p = await prepare(args, ctx);
  if (p.code) return p.code;
  const res = await ctx.api.post('/api/sim/plans/preview', { config: p.config, overlay: p.overlay });
  if (args.options.json) { w(ctx.stdout, JSON.stringify(res, null, 2) + '\n'); return 0; }
  const services = Array.isArray(res?.services) ? res.services : Object.entries(res?.services || {}).map(([id, v]) => ({ id, ...v }));
  for (const s of services) {
    w(ctx.stdout, `\n[${s.id ?? s.serviceId}]\n`);
    const ops = s.operations || s.plan?.operations || [];
    if (!ops.length) { w(ctx.stdout, '(작업 없음)\n'); continue; }
    const rows = [['OPERATION', 'CLASSIFICATION', 'DECISION', 'DECIDED BY']];
    for (const op of ops) rows.push([op.key ?? op.operationKey ?? '', op.classification ?? '', op.decision ?? '', op.decidedBy ?? '']);
    w(ctx.stdout, table(rows) + '\n');
  }
  const warnings = [...(res?.warnings || []), ...services.flatMap((s) => s.warnings || [])];
  if (warnings.length) {
    w(ctx.stdout, '\n경고:\n');
    for (const x of warnings) w(ctx.stdout, `  - ${typeof x === 'string' ? x : x.message ?? JSON.stringify(x)}\n`);
  }
  return 0;
}
