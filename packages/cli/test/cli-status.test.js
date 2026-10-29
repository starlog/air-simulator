import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { main } from '../bin/airsim.js';

// Shape of GET /api/sim/runs/:runId as served by packages/protocol-server/server/routes/runs.js.
const RUN = {
  runId: 'r-1', name: 'store', status: 'running',
  owner: { kind: 'user', id: 'u1', email: 'a@team.test' }, expiresAt: '2026-10-29T18:00:00.000Z',
  baseline: { name: 'store-v2', revision: 2 },
  expose: [{ serviceId: 'store-web', port: 3000, hostPort: 20001, url: 'http://127.0.0.1:20001' }],
  services: [
    { serviceId: 'store-api', status: 'healthy', proxy: { health: { status: 'healthy' } }, planRevision: 1 },
    { serviceId: 'store-web', status: 'healthy', proxy: { health: { status: 'healthy' } }, planRevision: 1 },
  ],
};

let srv;
let base;
before(async () => {
  srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url.startsWith('/api/sim/runs/r-1') ? RUN : { items: [] }));
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});
after(() => srv.close());

function capture() {
  let text = '';
  return { stream: { write: (s) => { text += s; return true; } }, get text() { return text; } };
}

test('status <runId> prints services with health, plan revision and expose URLs from the run', async () => {
  const out = capture();
  const err = capture();
  const code = await main(['status', 'r-1', '--server', base], { out: out.stream, err: err.stream });
  assert.equal(code, 0, err.text);
  assert.match(out.text, /store-web\thealthy\thealthy\tr1\thttp:\/\/127\.0\.0\.1:20001/);
  assert.match(out.text, /store-api\thealthy\thealthy\tr1\t\n/);
  assert.match(out.text, /소유자: a@team\.test/);
  assert.match(out.text, /baseline: store-v2@2/);
});
