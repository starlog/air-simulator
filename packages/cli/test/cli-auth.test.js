import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { main } from '../bin/airsim.js';

let server; let base; let home; const oldHome = process.env.HOME;
const seen = [];
const PAT = 'airsim_pat_' + 'a'.repeat(43);

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'airsim-home-'));
  process.env.HOME = home;
  delete process.env.AIRSIM_TOKEN; delete process.env.AIRSIM_SERVER;
  server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    seen.push(`${req.method} ${u.pathname}${u.search}`);
    const send = (st, body) => { res.writeHead(st, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    const auth = req.headers.authorization;
    if (u.pathname === '/api/sim/me') {
      if (auth === `Bearer ${PAT}`) return send(200, { user: { id: 'u1', email: 'a@b.com', name: 'A', role: 'member' }, quota: {}, server: { authMode: 'google' } });
      return send(401, { error: 'unauthenticated', code: 'unauthenticated' });
    }
    if (u.pathname === '/api/sim/runs' && req.method === 'GET') {
      return send(200, { items: [{ id: 'r1', status: 'running', owner: { email: 'o@x.com' }, expiresAt: '2030-01-01T00:00:00.000Z' }] });
    }
    if (u.pathname === '/api/sim/runs/full/extend') return send(429, { error: 'quota', code: 'quota-exceeded', limit: 2, active: 2 });
    if (u.pathname === '/api/sim/runs/r1/extend') return send(200, { runId: 'r1', expiresAt: '2031-02-03T04:05:06.000Z' });
    send(404, { error: 'nf', code: 'not-found' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  process.env.HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

const sink = () => { let s = ''; return { write: (x) => { s += x; }, get text() { return s; } }; };
async function cli(argv) {
  const out = sink(); const err = sink();
  const code = await main(argv, { out, err });
  return { code, out: out.text, err: err.text };
}

test('login --token writes config with mode 0600', async () => {
  const r = await cli(['login', '--server', base, '--token', PAT]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /a@b\.com/);
  assert.match(r.out, /member/);
  const file = join(home, '.airsim', 'config.json');
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { server: base, token: PAT });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, '.airsim')).mode & 0o777, 0o700);
});

test('401 maps to exit code 6', async () => {
  const r = await cli(['login', '--server', base, '--token', 'airsim_pat_bad']);
  assert.equal(r.code, 6);
});

test('429 quota-exceeded maps to exit code 7', async () => {
  const r = await cli(['extend', 'full', '--server', base]);
  assert.equal(r.code, 7);
});

test('extend prints expiresAt', async () => {
  const r = await cli(['extend', 'r1', '--ttl', '2h', '--server', base]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /2031-02-03T04:05:06\.000Z/);
});

test('status sends owner=me by default and owner=all with --all', async () => {
  seen.length = 0;
  let r = await cli(['status', '--server', base]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /o@x\.com/);
  assert.match(r.out, /2030-01-01/);
  assert.ok(seen.includes('GET /api/sim/runs?owner=me'));
  r = await cli(['status', '--all', '--server', base]);
  assert.equal(r.code, 0, r.err);
  assert.ok(seen.includes('GET /api/sim/runs?owner=all'));
});
