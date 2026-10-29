import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../bin/airsim.js';

let srv, base, dir;
const bodyOf = {};

const json = (res, code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'airsim-cmds-'));
  await writeFile(join(dir, 'ok.yaml'), 'name: t\nservices:\n  - id: s1\n    protocol: http\n    image: x:1\n');
  srv = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      bodyOf[req.url] = data ? JSON.parse(data) : undefined;
      if (req.url === '/api/sim/configs/validate') return json(res, 200, { ok: false, config: null, errors: [{ path: 'services[0].image', message: 'required' }] });
      if (req.url === '/api/sim/plans/preview') {
        return json(res, 200, { services: [{ id: 's1', operations: [{ key: 'GET /products/{productId}', classification: 'changed', decision: 'simulate', decidedBy: 'classification' }] }], warnings: ['careful'] });
      }
      if (req.url === '/api/sim/runs' && req.method === 'POST') return json(res, 201, { id: 'r1', status: 'preparing' });
      // Routes and payloads mirror packages/protocol-server/server/routes/{events,conformance}.js.
      if (req.url.startsWith('/api/sim/runs/r1/events/export?')) { res.writeHead(200, { 'content-type': 'application/x-ndjson' }); return res.end('{"a":1}\n'); }
      if (req.url === '/api/sim/runs/r1/conformance' && req.method === 'POST') return json(res, 202, { reportId: 'c1' });
      if (req.url === '/api/sim/runs/r1/conformance/c1') {
        return json(res, 200, {
          _id: 'c1', runId: 'r1', serviceId: 's1', finishedAt: new Date().toISOString(),
          summary: { passed: 1, failed: 1, inconclusive: 0, skipped: 0 },
          results: [{ operation: 'GET /y', status: 'passed' }, { operation: 'GET /x', status: 'failed', reason: 'status-mismatch' }],
        });
      }
      json(res, 404, { error: { code: 'not-found', message: 'nf' } });
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${srv.address().port}`;
});

after(async () => {
  await new Promise((r) => srv.close(r));
  await rm(dir, { recursive: true, force: true });
});

function run(argv) {
  let out = '', err = '';
  const io = { out: { write: (s) => { out += s; } }, err: { write: (s) => { err += s; } } };
  return main([...argv, '--server', base], io).then((code) => ({ code, out, err }));
}

test('validate prints errors and exits 2', async () => {
  const r = await run(['validate', join(dir, 'ok.yaml')]);
  assert.equal(r.code, 2);
  assert.match(r.err, /services\[0\]\.image: required/);
});

test('plan renders a table and warnings', async () => {
  const r = await run(['plan', join(dir, 'ok.yaml')]);
  assert.equal(r.code, 0);
  assert.match(r.out, /OPERATION\s+CLASSIFICATION\s+DECISION\s+DECIDED BY/);
  assert.match(r.out, /GET \/products\/\{productId\}\s+changed\s+simulate\s+classification/);
  assert.match(r.out, /careful/);
  const j = await run(['plan', join(dir, 'ok.yaml'), '--json']);
  assert.equal(JSON.parse(j.out).services[0].id, 's1');
});

test('up --detach posts the run with overlay applied', async () => {
  const r = await run(['up', join(dir, 'ok.yaml'), '--detach', '--name', 'demo', '--image', 's1=y:2']);
  assert.equal(r.code, 0);
  assert.match(r.out, /r1/);
  assert.equal(bodyOf['/api/sim/runs'].name, 'demo');
  assert.equal(bodyOf['/api/sim/runs'].config.services[0].image, 'y:2');
});

test('export downloads to a file', async () => {
  const file = join(dir, 'out.ndjson');
  const r = await run(['export', 'r1', '--format', 'ndjson', '-o', file]);
  assert.equal(r.code, 0);
  assert.equal(await readFile(file, 'utf8'), '{"a":1}\n');
});

test('conform exits 1 when a case failed', async () => {
  const r = await run(['conform', 'r1', '--service', 's1']);
  assert.equal(r.code, 1);
  assert.match(r.out, /전체 2 통과 1 실패 1/);
  assert.match(r.out, /GET \/x: status-mismatch/);
  assert.equal(bodyOf['/api/sim/runs/r1/conformance'].service, 's1');
});
