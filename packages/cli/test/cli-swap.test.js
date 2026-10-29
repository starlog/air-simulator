import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { main } from '../bin/airsim.js';
import { createApi } from '../src/api.js';
import { run } from '../src/commands/swap.js';

// The fake server replays the shapes of protocol-server/server/routes/swap.js and runs/swap.js:
// POST .../services/:serviceId/swap -> 202 { swapId } | 400/404/409/422 { error: { code, message } };
// SSE `swap` frames { serviceId, swapId, status, error? }; run.swaps[] entries { swapId, serviceId, status, error? }.
let srv, base;
let scenario = 'done';
let lastPost;
const clients = new Set();

const sse = (name, data) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
const broadcast = (name, data) => { for (const c of clients) c.write(sse(name, data)); };

before(async () => {
  srv = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      if (req.method === 'GET' && req.url === '/api/sim/runs/r1/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(': connected\n\n');
        clients.add(res);
        res.on('close', () => clients.delete(res));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/sim/runs/r1') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ id: 'r1', swaps: scenario === 'poll' ? [{ swapId: 'sw1', serviceId: 'web', status: 'done' }] : [] }));
      }
      if (req.method === 'POST' && req.url === '/api/sim/runs/r1/services/web/swap') {
        lastPost = JSON.parse(data);
        const fail = { 'bad-image': [404, 'image-not-found'], conflict: [409, 'swap-in-progress'], invalid: [422, 'plan-invalid'] }[scenario];
        if (fail) {
          res.writeHead(fail[0], { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { code: fail[1], message: 'nope' } }));
        }
        res.writeHead(202, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ swapId: 'sw1' }));
        if (scenario === 'poll') return;
        const f = { serviceId: 'web', swapId: 'sw1' };
        setTimeout(() => broadcast('swap', { ...f, status: 'running' }), 20);
        setTimeout(() => {
          if (scenario === 'failed') broadcast('swap', { ...f, status: 'failed', error: 'health-timeout' });
          else if (scenario === 'rolled-back') broadcast('swap', { ...f, status: 'rolled-back', error: 'boom' });
          else broadcast('swap', { ...f, status: 'done' });
        }, 60);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'not-found', message: 'nf' } }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});

after(async () => {
  for (const c of clients) c.end();
  srv.closeAllConnections?.();
  await new Promise((r) => srv.close(r));
});

async function swap(argv, sc) {
  scenario = sc;
  let out = '';
  let err = '';
  const api = createApi({ server: base, env: {} });
  const code = await main(['swap', ...argv], { out: { write: (s) => { out += s; } }, err: { write: (s) => { err += s; } }, api });
  return { code, out, err };
}

test('swap --image: posts { image }, follows SSE, exit 0 on done', async () => {
  const r = await swap(['r1', 'web', '--image', 'app:2'], 'done');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(lastPost, { image: 'app:2' });
  assert.match(r.out, /진행 중/);
  assert.match(r.out, /교체 완료/);
});

test('swap --virtual <svc>: posts { virtual: true }', async () => {
  const r = await swap(['r1', 'web', '--virtual', 'web'], 'done');
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(lastPost, { virtual: true });
});

test('swap: bare virtual flag via run() (parser-independent)', async () => {
  scenario = 'done';
  let out = '';
  const api = createApi({ server: base, env: {} });
  const code = await run({ positionals: ['r1', 'web'], options: { virtual: true } }, { api, out: { write: (s) => { out += s; } }, err: { write() {} } });
  assert.equal(code, 0);
  assert.deepEqual(lastPost, { virtual: true });
});

test('swap: failed -> exit 4 with error', async () => {
  const r = await swap(['r1', 'web', '--image', 'app:3'], 'failed');
  assert.equal(r.code, 4);
  assert.match(r.err, /health-timeout/);
});

test('swap: rolled-back -> exit 4', async () => {
  const r = await swap(['r1', 'web', '--image', 'app:3'], 'rolled-back');
  assert.equal(r.code, 4);
  assert.match(r.err, /복구/);
});

test('swap: missing SSE frames are recovered from run.swaps polling', async () => {
  scenario = 'poll';
  let out = '';
  const api = createApi({ server: base, env: {} });
  const code = await run({ positionals: ['r1', 'web'], options: { image: ['app:2'] } }, { api, swapPollMs: 30, out: { write: (s) => { out += s; } }, err: { write() {} } });
  assert.equal(code, 0);
  assert.match(out, /교체 완료/);
});

test('swap: server errors map to exit codes (404/409/422 -> 1, no stream wait)', async () => {
  for (const sc of ['bad-image', 'conflict', 'invalid']) {
    const r = await swap(['r1', 'web', '--image', 'x:1'], sc);
    assert.equal(r.code, 1);
    assert.match(r.err, /nope/);
  }
});

test('swap: usage errors exit 2', async () => {
  assert.equal((await swap(['r1', 'web'], 'done')).code, 2);
  assert.equal((await swap(['r1'], 'done')).code, 2);
});
