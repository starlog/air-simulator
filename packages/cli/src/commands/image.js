// airsim image push|ls|rm|adopt|owners
import { createGzip } from 'node:zlib';
import { Transform } from 'node:stream';
import { createDockerLocal } from '../docker-local.js';

const enc = encodeURIComponent;

function fmtSize(n) {
  if (!Number.isFinite(n)) return '-';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${i ? n.toFixed(1) : n}${u[i]}`;
}

function printMetadata(ctx, md) {
  if (!md) return;
  const out = ctx.stdout;
  if (md.error || md.labelError) {
    out.write(`  메타데이터 오류: ${md.error?.message || md.error || md.labelError}\n`);
    return;
  }
  out.write(`  serverName: ${md.serverName ?? '-'}\n`);
  out.write(`  releaseVersion: ${md.releaseVersion ?? '-'}\n`);
  // Server metadata (readImageMetadata): protocols: [{ name, version, featuresVersion?, extraFeatures?, pendingFeatures? }].
  const protocols = Array.isArray(md.protocols) ? md.protocols : [];
  if (!protocols.length) out.write('  protocols: -\n');
  for (const p of protocols) {
    if (typeof p === 'string') { out.write(`  protocol: ${p}\n`); continue; }
    out.write(`  protocol: ${p.name ?? p.id ?? '?'}${p.version ? '@' + p.version : ''}${p.featuresVersion ? ` (featuresVersion ${p.featuresVersion})` : ''}\n`);
    if (p.extraFeatures?.length) out.write(`    extraFeatures: ${p.extraFeatures.join(', ')}\n`);
    if (p.pendingFeatures?.length) out.write(`    pendingFeatures: ${p.pendingFeatures.join(', ')}\n`);
  }
}

async function push(args, ctx) {
  const refs = args.positionals.slice(1);
  if (!refs.length) {
    ctx.stderr.write('사용법: airsim image push <ref>…\n');
    return 2;
  }
  const docker = ctx.docker || createDockerLocal();
  const me = await ctx.api.get('/api/sim/me');
  const platform = me?.server?.platform;

  // Inspect everything first so mismatches are refused before any transfer.
  const groups = new Map();
  for (const ref of refs) {
    let info;
    try {
      info = await docker.inspect(ref);
    } catch (e) {
      ctx.stderr.write(`오류: 로컬 이미지를 찾을 수 없습니다: ${ref} (${e.message})\n`);
      return 2;
    }
    const local = `${info.os}/${info.architecture}`;
    if (platform && local !== platform) {
      ctx.stderr.write(`오류: 플랫폼이 일치하지 않습니다. 로컬 이미지 ${ref} 는 ${local} 이고 서버는 ${platform} 입니다.\n`);
      ctx.stderr.write(`서버 플랫폼용으로 다시 빌드하세요: docker buildx build --platform ${platform} -t ${ref} .\n`);
      return 2;
    }
    if (!groups.has(info.id)) groups.set(info.id, { info, refs: [], first: ref });
    groups.get(info.id).refs.push(ref);
  }

  for (const [id, g] of groups) {
    const exists = await ctx.api.head(`/api/sim/images/by-id/${enc(id)}`);
    if (exists) {
      for (const ref of g.refs) {
        await ctx.api.post('/api/sim/images/tag', { imageId: id, ref });
        ctx.stdout.write(`이미 서버에 있는 이미지입니다. 업로드 없이 태그했습니다: ${ref} (${id.replace(/^sha256:/, '').slice(0, 12)})\n`);
      }
      continue;
    }
    const total = g.info.sizeBytes || 0;
    let seen = 0;
    let lastPct = 0;
    const progress = new Transform({
      transform(chunk, _e, cb) {
        seen += chunk.length;
        if (total > 0) {
          const pct = Math.min(99, Math.floor((seen / total) * 100));
          if (pct >= lastPct + 5) {
            lastPct = pct - (pct % 5);
            ctx.stderr.write(`업로드 ${g.first}: ${lastPct}%\n`);
          }
        }
        cb(null, chunk);
      },
    });
    const src = docker.save(g.first);
    src.on('error', (e) => progress.destroy(e));
    const gz = progress.pipe(createGzip());
    progress.on('error', (e) => gz.destroy(e));
    src.pipe(progress);
    const res = await ctx.api.upload('/api/sim/images/upload', gz, {
      query: { tags: g.refs.join(',') },
      headers: { 'content-type': 'application/gzip' },
    });
    ctx.stderr.write(`업로드 ${g.first}: 100%\n`);
    ctx.stdout.write(`업로드 완료: ${(res?.tags || g.refs).join(', ')} (${(res?.imageId || id).replace(/^sha256:/, '').slice(0, 12)}, ${fmtSize(res?.sizeBytes ?? total)})\n`);
    printMetadata(ctx, res?.metadata);
  }
  return 0;
}

async function ls(args, ctx) {
  const q = typeof args.options.q === 'string' ? args.options.q : args.positionals[1];
  const res = await ctx.api.get('/api/sim/images', q ? { q } : undefined);
  const items = res?.items || [];
  if (args.options.json) {
    ctx.stdout.write(JSON.stringify(items, null, 2) + '\n');
    return 0;
  }
  if (!items.length) {
    ctx.stdout.write('이미지가 없습니다\n');
    return 0;
  }
  ctx.stdout.write('REF\tID\tSIZE\tUPLOADER\n');
  for (const img of items) {
    const id = String(img._id || img.id || '').replace(/^sha256:/, '').slice(0, 12);
    const refs = (img.refs || []).map((r) => (typeof r === 'string' ? r : r.ref)).join(',') || '-';
    const up = img.uploadedBy?.email || img.uploadedBy || '-';
    ctx.stdout.write(`${refs}\t${id}\t${fmtSize(img.sizeBytes)}\t${up}\n`);
  }
  return 0;
}

export async function run(args, ctx) {
  const sub = args.positionals[0];
  switch (sub) {
    case 'push':
      return push(args, ctx);
    case 'ls':
      return ls(args, ctx);
    case 'rm': {
      const ref = args.positionals[1];
      if (!ref) { ctx.stderr.write('사용법: airsim image rm <ref>\n'); return 2; }
      await ctx.api.delete(`/api/sim/images/${enc(ref)}`);
      ctx.stdout.write(`삭제됨: ${ref}\n`);
      return 0;
    }
    case 'adopt': {
      const ref = args.positionals[1];
      if (!ref) { ctx.stderr.write('사용법: airsim image adopt <ref>\n'); return 2; }
      const r = await ctx.api.post('/api/sim/images/adopt', { ref });
      ctx.stdout.write(`가져옴: ${r?.ref || ref} (${String(r?.imageId || '').replace(/^sha256:/, '').slice(0, 12)})\n`);
      return 0;
    }
    case 'owners': {
      const repo = args.positionals[1];
      if (!repo) { ctx.stderr.write('사용법: airsim image owners <repo> [--owners a,b]\n'); return 2; }
      const path = `/api/sim/images/repos/${enc(repo)}/owners`;
      let r;
      if (typeof args.options.owners === 'string') {
        const owners = args.options.owners.split(',').map((s) => s.trim()).filter(Boolean);
        r = await ctx.api.put(path, { owners });
      } else {
        r = await ctx.api.get(path);
      }
      ctx.stdout.write(`${r?.repo || repo}: ${(r?.owners || []).join(', ') || '(없음)'}\n`);
      return 0;
    }
    default:
      ctx.stderr.write('사용법: airsim image push|ls|rm|adopt|owners\n');
      return 2;
  }
}
