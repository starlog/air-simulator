// airsim validate command.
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

/** Runs "validate <file>". Exit 2 when the config is invalid. */
export async function run(args, ctx) {
  const p = await prepare(args, ctx);
  if (p.code) return p.code;
  const res = await ctx.api.post('/api/sim/configs/validate', { config: p.config });
  const errors = res?.errors || [];
  const valid = res?.valid ?? errors.length === 0;
  if (args.options.json) w(ctx.stdout, JSON.stringify(res, null, 2) + '\n');
  if (!valid || errors.length) {
    if (!args.options.json) for (const e of errors) w(ctx.stderr, `${e.path ?? ''}: ${e.message}\n`);
    return 2;
  }
  for (const x of res?.warnings || []) w(ctx.stderr, `경고: ${typeof x === 'string' ? x : x.message}\n`);
  if (!args.options.json) w(ctx.stdout, '설정이 유효합니다\n');
  return 0;
}
