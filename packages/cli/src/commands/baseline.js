// airsim baseline command: ls | get <name[@rev]> | push <name> <file> [--note], plus helpers for --baseline.
import YAML from 'yaml';
import { substituteVars } from '@airsim/shared/overlay';
import { applyOverlay } from '@airsim/shared/overlay';
import { parseKeyValues, parseDeclares } from '../args.js';
import { inlineConfigFile } from '../load-config.js';
import { ApiError } from '../api.js';

const w = (s, t) => s.write(t);
const BASE = '/api/sim/baselines';

/** "name" or "name@rev" -> URL path. */
function refPath(ref) {
  const i = ref.indexOf('@');
  return i < 0 ? `${BASE}/${encodeURIComponent(ref)}` : `${BASE}/${encodeURIComponent(ref.slice(0, i))}@${encodeURIComponent(ref.slice(i + 1))}`;
}

async function putJson(ctx, path, body) {
  if (typeof ctx.api.put === 'function') return ctx.api.put(path, body);
  const headers = { 'content-type': 'application/json' };
  const token = ctx.api.token || ctx.env?.AIRSIM_TOKEN;
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(ctx.api.server + path, { method: 'PUT', headers, body: JSON.stringify(body) });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON */ }
  if (!res.ok) {
    const e = data?.error;
    throw new ApiError({ status: res.status, code: data?.code || e?.code || `http-${res.status}`, message: (typeof e === 'string' ? e : e?.message) || text || res.statusText });
  }
  return data;
}

/** Overlay body for POST /runs: only non-empty parts. */
export function baselineOverlay(overlay = {}) {
  const out = {};
  if (overlay.images && Object.keys(overlay.images).length) out.images = overlay.images;
  if (overlay.virtual?.length) out.virtual = overlay.virtual;
  if (overlay.only) out.only = overlay.only;
  if (overlay.declare?.length) out.declare = overlay.declare;
  return out;
}

/** Shared prepare() for plan/validate/up --baseline: fetch, substitute --set locally, apply overlay. */
export async function prepareFromBaseline(args, ctx) {
  const o = args.options;
  let images, declare, set;
  try { images = parseKeyValues(o.image); declare = parseDeclares(o.declare); set = parseKeyValues(o.set); } catch (e) {
    w(ctx.stderr, `오류: ${e.message}\n`); return { code: 2 };
  }
  const bl = await ctx.api.get(refPath(o.baseline));
  const { text, missing } = substituteVars(String(bl?.config ?? ''), { ...(ctx.env || {}), ...set });
  if (missing.length) {
    w(ctx.stderr, `설정 오류: 값이 없는 변수: ${missing.join(', ')} (--set K=V 로 지정하세요)\n`);
    return { code: 2 };
  }
  let config;
  try { config = YAML.parse(text); } catch (e) {
    w(ctx.stderr, `설정 오류: ${e.message}\n`); return { code: 2 };
  }
  const r = applyOverlay(config, { images, virtual: o.virtual || [], only: o.only || null, declare });
  if (r.errors.length) {
    for (const e of r.errors) w(ctx.stderr, `${e.path}: ${e.message}\n`);
    return { code: 2 };
  }
  return { config: r.config, overlay: r.overlay, warnings: [] };
}

async function ls(args, ctx) {
  const res = await ctx.api.get(BASE);
  const items = res?.items || [];
  if (args.options.json) { w(ctx.stdout, JSON.stringify(res, null, 2) + '\n'); return 0; }
  if (!items.length) { w(ctx.stdout, '(베이스라인 없음)\n'); return 0; }
  const rows = [['NAME', 'REV', 'MAINTAINERS', 'UPDATED', 'DESCRIPTION'],
    ...items.map((b) => [b.name, b.latestRevision ?? '', (b.maintainers || []).join(','), b.updatedAt ?? '', b.description ?? ''])];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  for (const r of rows) w(ctx.stdout, r.map((c, i) => String(c).padEnd(widths[i])).join('  ').trimEnd() + '\n');
  return 0;
}

async function get(args, ctx) {
  const ref = args.positionals[1];
  if (!ref) { w(ctx.stderr, '오류: 베이스라인 이름을 지정하세요 (name[@rev])\n'); return 2; }
  const res = await ctx.api.get(refPath(ref));
  if (args.options.json) { w(ctx.stdout, JSON.stringify(res, null, 2) + '\n'); return 0; }
  const text = String(res?.config ?? '');
  w(ctx.stdout, text.endsWith('\n') ? text : text + '\n');
  return 0;
}

async function push(args, ctx) {
  const [, name, file] = args.positionals;
  if (!name || !file) { w(ctx.stderr, '오류: 사용법: baseline push <name> <file> [--note <text>]\n'); return 2; }
  const inlined = await inlineConfigFile(file, { cwd: ctx.cwd });
  if (inlined.errors.length) {
    for (const e of inlined.errors) w(ctx.stderr, `${e.path}: ${e.message}\n`);
    return 2;
  }
  let exists = true;
  try { await ctx.api.get(`${BASE}/${encodeURIComponent(name)}`); } catch (e) {
    if (e instanceof ApiError && e.status === 404) exists = false; else throw e;
  }
  const body = { config: inlined.text };
  if (args.options.note) body.note = args.options.note;
  let res;
  if (exists) res = await putJson(ctx, `${BASE}/${encodeURIComponent(name)}`, body);
  else res = await ctx.api.post(BASE, { name, ...body });
  if (args.options.json) w(ctx.stdout, JSON.stringify(res, null, 2) + '\n');
  else w(ctx.stdout, `베이스라인 ${res?.name ?? name} 리비전 ${res?.revision} ${exists ? '저장' : '생성'}됨\n`);
  return 0;
}

/** Runs "baseline <ls|get|push>". */
export async function run(args, ctx) {
  const sub = args.positionals[0];
  if (sub === 'ls') return ls(args, ctx);
  if (sub === 'get') return get(args, ctx);
  if (sub === 'push') return push(args, ctx);
  w(ctx.stderr, '오류: 사용법: baseline ls | get <name[@rev]> | push <name> <file> [--note <text>]\n');
  return 2;
}
