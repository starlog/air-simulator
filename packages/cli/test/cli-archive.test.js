import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../bin/airsim.js';
import { createApi } from '../src/api.js';

let srv, base, dir;
const calls = [];
const BYTES = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4, 5]);
const json = (res, code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'airsim-arch-'));
  srv = http.createServer((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/sim/archives' && req.method === 'GET') {
      return json(res, 200, { items: [{ runId: 'r1', _id: 'r1', file: 'r1.tar.zst', sizeBytes: 2048, createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-04-01T00:00:00Z', runName: 'demo', owner: { id: 'u1', name: 'felix' }, imported: false }] });
    }
    if (u.pathname === '/api/sim/archives/r1' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(BYTES.length) });
      return res.end(BYTES);
    }
    if (u.pathname === '/api/sim/archives/r1/import' && req.method === 'POST') return json(res, 200, { runId: 'r1', events: 5, metrics: 2, reports: 1, bodies: 0 });
    if (u.pathname === '/api/sim/archives/r2/import') return json(res, 409, { error: 'exists', code: 'run-exists' });
    if (u.pathname === '/api/sim/archives/r3/import') return json(res, 422, { error: 'bad', code: 'archive-invalid' });
    json(res, 404, { error: 'nf', code: 'archive-not-found' });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(async () => {
  srv.close();
  await rm(dir, { recursive: true, force: true });
});

const run = async (argv) => {
  let out = '';
  let err = '';
  const code = await main(argv, { out: { write: (s) => { out += s; } }, err: { write: (s) => { err += s; } }, api: createApi({ server: base, env: {} }) });
  return { code, out, err };
};

test('archive ls: owner=me by default, all with --all', async () => {
  calls.length = 0;
  let r = await run(['archive', 'ls']);
  assert.equal(r.code, 0);
  assert.match(r.out, /r1\s+demo\s+felix\s+2\.0KiB/);
  assert.ok(calls.includes('GET /api/sim/archives?owner=me'));
  r = await run(['archive', 'ls', '--all', '--json']);
  assert.ok(calls.includes('GET /api/sim/archives?owner=all'));
  assert.equal(JSON.parse(r.out).items[0].runId, 'r1');
});

test('archive get downloads to -o and default name', async () => {
  const f = join(dir, 'out.bin');
  let r = await run(['archive', 'get', 'r1', '-o', f]);
  assert.equal(r.code, 0);
  assert.deepEqual(await readFile(f), BYTES);
  const prev = process.cwd();
  process.chdir(dir);
  try {
    r = await main(['archive', 'get', 'r1'], { out: { write() {} }, err: { write() {} }, api: createApi({ server: base, env: {} }) });
  } finally { process.chdir(prev); }
  assert.equal(r, 0);
  assert.deepEqual(await readFile(join(dir, 'r1.tar.zst')), BYTES);
});

test('archive get: missing archive maps to exit 1, missing runId to 2', async () => {
  let r = await run(['archive', 'get', 'nope', '-o', join(dir, 'x')]);
  assert.equal(r.code, 1);
  assert.match(r.err, /archive-not-found/);
  r = await run(['archive', 'get']);
  assert.equal(r.code, 2);
});

test('archive import prints counts; 409 and 422 are reported', async () => {
  let r = await run(['archive', 'import', 'r1']);
  assert.equal(r.code, 0);
  assert.match(r.out, /이벤트 5, 메트릭 2, 리포트 1, 본문 0/);
  r = await run(['archive', 'import', 'r2']);
  assert.equal(r.code, 1);
  assert.match(r.err, /run-exists/);
  r = await run(['archive', 'import', 'r3']);
  assert.equal(r.code, 1);
  assert.match(r.err, /archive-invalid/);
  r = await run(['archive', 'import']);
  assert.equal(r.code, 2);
});
