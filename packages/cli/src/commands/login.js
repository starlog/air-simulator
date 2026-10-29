// airsim login command: verifies a personal API token and stores it in ~/.airsim/config.json.
import { mkdirSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createApi, DEFAULT_SERVER } from '../api.js';

/** Opens a URL in the default browser, ignoring every failure. */
function openUrl(url) {
  try {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    const child = spawn(cmd, [url], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch { /* ignore */ }
}

async function readLine(stream) {
  let buf = '';
  for await (const chunk of stream) {
    buf += chunk.toString();
    if (buf.includes('\n')) break;
  }
  return buf.split(/\r?\n/)[0].trim();
}

/** Runs "login --server <url> [--token <pat>]". */
export async function run(args, ctx) {
  const stored = (() => {
    try { return JSON.parse(readFileSync(join(homedir(), '.airsim', 'config.json'), 'utf8')) || {}; } catch { return {}; }
  })();
  const server = String(args.options.server || ctx.env?.AIRSIM_SERVER || stored.server || DEFAULT_SERVER).replace(/\/+$/, '');
  let token = args.options.token;
  if (!token) {
    const page = `${server}/#/me`;
    ctx.stdout.write(`토큰 발급 페이지: ${page}\n`);
    openUrl(page);
    ctx.stdout.write('개인 API 토큰을 입력하세요 (로컬 모드는 빈 줄): ');
    token = await readLine(ctx.stdin || process.stdin);
  }

  const api = createApi({ server, token: token || undefined, env: { ...(ctx.env || {}), AIRSIM_TOKEN: '' } });
  const me = await api.get('/api/sim/me');
  const local = !token && (me?.server?.authMode === 'none' || me?.server?.authMode === undefined) && me?.user?.role === 'admin';
  if (!token && !local) {
    ctx.stderr.write('오류: 토큰이 필요합니다\n');
    return 6;
  }

  const dir = join(homedir(), '.airsim');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* ignore */ }
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify(local ? { server } : { server, token }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(file, 0o600);

  if (args.options.json) ctx.stdout.write(JSON.stringify(me, null, 2) + '\n');
  else ctx.stdout.write(`로그인됨: ${me.user.email} (${me.user.role})\n`);
  return 0;
}
