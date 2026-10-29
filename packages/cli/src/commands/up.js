// airsim up command.
import { applyOverlay } from '@airsim/shared/overlay';
import { parseKeyValues, parseDeclares } from '../args.js';
import { baselineOverlay } from './baseline.js';

const w = (s, t) => s.write(t);

/** Loads a config file and applies CLI overlays. Returns { config } or { code } after printing errors. */
async function prepare(args, ctx) {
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

const runIdOf = (r) => r?.id ?? r?.runId;

function exitForFailure(code = '') {
  if (code === 'images-missing' || code.startsWith('metadata-') || code.startsWith('supported-version-')) return 3;
  return 4;
}

function printExpose(run, ctx) {
  for (const s of run?.services || []) {
    const ex = s.expose ?? s.exposeUrls;
    const list = Array.isArray(ex) ? ex : ex ? [ex] : [];
    for (const u of list) w(ctx.stdout, `  ${s.id}: ${typeof u === 'string' ? u : u.url}\n`);
  }
}

/** Runs "up <file>". */
export async function run(args, ctx) {
  let body;
  if (args.options.baseline) {
    // The server resolves the baseline, substitutes --set and applies the overlay.
    const o = args.options;
    try {
      body = {
        baseline: o.baseline,
        set: parseKeyValues(o.set),
        overlay: baselineOverlay({ images: parseKeyValues(o.image), virtual: o.virtual || [], only: o.only || null, declare: parseDeclares(o.declare) }),
        pin: !!o.pin,
      };
    } catch (e) { w(ctx.stderr, `오류: ${e.message}\n`); return 2; }
  } else {
    const p = await prepare(args, ctx);
    if (p.code) return p.code;
    body = { config: p.config, overlay: p.overlay };
  }
  if (args.options.name) body.name = args.options.name;
  const created = await ctx.api.post('/api/sim/runs', body);
  for (const x of created?.warnings || []) w(ctx.stderr, `경고 [${x.code ?? ''}]: ${x.message ?? x}\n`);
  const id = runIdOf(created);
  if (args.options.json && args.options.detach) { w(ctx.stdout, JSON.stringify(created, null, 2) + '\n'); return 0; }
  w(ctx.stdout, `Run 생성: ${id}\n`);
  if (args.options.detach) return 0;

  const ac = new AbortController();
  let stopping = false;
  const onSigint = () => {
    if (stopping) return;
    stopping = true;
    w(ctx.stdout, '중지 중...\n');
    ctx.api.post(`/api/sim/runs/${id}/stop`, {}).catch((e) => w(ctx.stderr, `오류: ${e.message}\n`));
  };
  process.on('SIGINT', onSigint);
  let shown = false;
  try {
    for await (const ev of ctx.api.stream(`/api/sim/runs/${id}/stream`)) {
      const d = ev.json || {};
      const type = d.type || ev.event;
      if (type === 'run.status' || ev.event === 'run.status') {
        const st = d.status ?? d.to;
        w(ctx.stdout, `run ${st}\n`);
        if (st === 'stopped') return 0;
        if (st === 'failed') {
          const code = d.error?.code ?? d.code ?? '';
          w(ctx.stderr, `실패 [${code}]: ${d.error?.message ?? d.message ?? ''}\n`);
          return exitForFailure(code);
        }
        if ((st === 'running' || st === 'degraded') && !shown) {
          shown = true;
          printExpose(await ctx.api.get(`/api/sim/runs/${id}`), ctx);
        }
      } else if (type === 'service.status' || ev.event === 'service.status') {
        w(ctx.stdout, `service ${d.serviceId ?? d.id}: ${d.status}${d.message ? ' - ' + d.message : ''}\n`);
      } else if (type === 'alert' || ev.event === 'alert' || ev.event === 'alerts') {
        w(ctx.stdout, `alert: ${d.message ?? ev.data}\n`);
      }
    }
  } finally {
    process.off('SIGINT', onSigint);
    ac.abort();
  }
  return 0;
}
