import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { main } from '../bin/airsim.js';
import { inlineConfigFile } from '../src/load-config.js';

let srv, base, dir;
const calls = [];
let stored = null;

const json = (res, code, v) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(v)); };

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'airsim-bl-'));
  await writeFile(join(dir, 'compat.yaml'), '- serverName: s1\n  path: /x\n  decision: reject\n');
  await writeFile(join(dir, 'sim.yaml'), 'name: t\ncompatFile: ./compat.yaml\nservices:\n  - id: s1\n    protocol: http\n    image: "store:${STORE_TAG:-3.4.1}"\n');
  srv = http.createServer((req, res) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      const body = data ? JSON.parse(data) : undefined;
      calls.push({ method: req.method, url: req.url, body });
      if (req.url === '/api/sim/baselines/store') {
        if (req.method === 'GET') {
          if (!stored) return json(res, 404, { error: 'nf', code: 'baseline-not-found' });
          return json(res, 200, { name: 'store', revision: 1, config: stored });
        }
        if (req.method === 'PUT') { stored = body.config; return json(res, 200, { name: 'store', revision: 2 }); }
      }
      if (req.url === '/api/sim/baselines' && req.method === 'POST') { stored = body.config; return json(res, 201, { name: body.name, revision: 1 }); }
      if (req.url === '/api/sim/baselines/store@1') return json(res, 200, { name: 'store', revision: 1, config: stored });
      if (req.url === '/api/sim/plans/preview') return json(res, 200, { services: [], warnings: [] });
      if (req.url === '/api/sim/runs' && req.method === 'POST') return json(res, 202, { runId: 'r9', warnings: [{ code: 'baseline-image-drift', message: 'drifted' }] });
      json(res, 404, { error: 'nf', code: 'not-found' });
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
const last = () => calls[calls.length - 1];

test('inlineConfigFile inlines compatFile and keeps placeholders', async () => {
  const r = await inlineConfigFile(join(dir, 'sim.yaml'));
  assert.deepEqual(r.errors, []);
  assert.match(r.text, /\$\{STORE_TAG:-3\.4\.1\}/);
  assert.doesNotMatch(r.text, /compatFile/);
  assert.equal(YAML.parse(r.text).compat[0].serverName, 's1');
});

test('push uses POST first then PUT', async () => {
  const r1 = await run(['baseline', 'push', 'store', join(dir, 'sim.yaml'), '--note', 'first']);
  assert.equal(r1.code, 0, r1.err);
  assert.equal(last().method, 'POST');
  assert.equal(last().url, '/api/sim/baselines');
  assert.equal(last().body.name, 'store');
  assert.equal(last().body.note, 'first');
  assert.match(last().body.config, /\$\{STORE_TAG:-3\.4\.1\}/);
  assert.doesNotMatch(last().body.config, /compatFile/);
  const r2 = await run(['baseline', 'push', 'store', join(dir, 'sim.yaml')]);
  assert.equal(r2.code, 0, r2.err);
  assert.equal(last().method, 'PUT');
  assert.equal(last().url, '/api/sim/baselines/store');
});

test('baseline get prints YAML', async () => {
  const r = await run(['baseline', 'get', 'store@1']);
  assert.equal(r.code, 0);
  assert.match(r.out, /name: t/);
});

test('up --baseline sends the documented body and prints warnings', async () => {
  const r = await run(['up', '--baseline', 'store@1', '--set', 'STORE_TAG=3.5.0', '--image', 's1=x:2', '--pin', '--name', 'n1', '--detach']);
  assert.equal(r.code, 0, r.err);
  const c = last();
  assert.equal(c.url, '/api/sim/runs');
  assert.deepEqual(c.body, { baseline: 'store@1', set: { STORE_TAG: '3.5.0' }, overlay: { images: { s1: 'x:2' } }, pin: true, name: 'n1' });
  assert.match(r.err, /baseline-image-drift/);
});

test('plan --baseline previews the substituted config', async () => {
  const r = await run(['plan', '--baseline', 'store', '--set', 'STORE_TAG=9.9.9']);
  assert.equal(r.code, 0, r.err);
  const c = last();
  assert.equal(c.url, '/api/sim/plans/preview');
  assert.equal(c.body.config.services[0].image, 'store:9.9.9');
});
