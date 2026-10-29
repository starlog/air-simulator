import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs, parseKeyValues, parseDeclares } from '../src/args.js';
import { createApi, ApiError } from '../src/api.js';
import { loadConfigFile } from '../src/load-config.js';
import { exitCodeFor } from '../bin/airsim.js';

test('parseArgs handles repeatable options', () => {
  const r = parseArgs(['up', 'cfg.yaml', '--set', 'a=1', '--set', 'b=2', '--image', 'x=img:1', '--virtual', 'y', '--virtual', 'z',
    '--only', 'a,b', '--declare', 'x:+sel', '--declare', 'y:-sel2', '-o', 'out.json', '--detach', '--server', 'http://h:1']);
  assert.equal(r.command, 'up');
  assert.deepEqual(r.positionals, ['cfg.yaml']);
  assert.deepEqual(r.options.set, ['a=1', 'b=2']);
  assert.deepEqual(r.options.virtual, ['y', 'z']);
  assert.deepEqual(r.options.only, ['a', 'b']);
  assert.equal(r.options.out, 'out.json');
  assert.equal(r.options.detach, true);
  assert.deepEqual(parseKeyValues(r.options.set), { a: '1', b: '2' });
  assert.deepEqual(parseDeclares(r.options.declare), [
    { serviceId: 'x', sign: '+', selector: 'sel' }, { serviceId: 'y', sign: '-', selector: 'sel2' }]);
  assert.deepEqual(parseArgs(['--bogus']).command, null);
  assert.ok(parseArgs(['--bogus']).errors.length);
});

test('loadConfigFile resolves relative files, vars and local extends', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'airsim-cli-'));
  try {
    await mkdir(join(dir, 'sub'));
    await writeFile(join(dir, 'compat.yaml'), '- serverName: s\n  protocol: p\n  releaseRange: ">=1"\n');
    await writeFile(join(dir, 'a.env'), '# c\nFOO=bar\nBAZ="q"\n');
    await writeFile(join(dir, 'data.txt'), 'hello');
    await writeFile(join(dir, 'base.yaml'), 'name: base\nservices:\n  - id: s1\n    protocol: http\n    image: base:1\n');
    await writeFile(join(dir, 'sub', 'main.yaml'),
      'extends: ../base.yaml\nname: ${NAME:-dflt}\nservices:\n  - id: s1\n    image: ${IMG}\n    compatFile: ../compat.yaml\n    envFile: ../a.env\n    files:\n      - path: /d.txt\n        from: ../data.txt\n');
    const r = await loadConfigFile(join(dir, 'sub', 'main.yaml'), { env: {}, set: { IMG: 'img:2' } });
    assert.deepEqual(r.errors, []);
    assert.equal(r.sourceDir, join(dir, 'sub'));
    assert.equal(r.config.name, 'dflt');
    const s = r.config.services[0];
    assert.equal(s.image, 'img:2');
    assert.equal(s.protocol, 'http');
    assert.equal(s.compat, undefined);
    assert.equal(s.compatFile, undefined);
    assert.equal(r.config.compat[0].serverName, 's');
    assert.deepEqual(s.env, { FOO: 'bar', BAZ: 'q' });
    assert.equal(s.files[0].content, 'hello');
    assert.equal(s.files[0].from, undefined);

    const miss = await loadConfigFile(join(dir, 'sub', 'main.yaml'), { env: {} });
    assert.equal(miss.config, null);
    assert.match(miss.errors[0].message, /IMG/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('api maps errors, streams SSE and detects unreachable server', async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/bad') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: 'config-invalid', message: 'nope', details: [1] } }));
    } else if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"a":1}');
    } else if (req.url === '/sse') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: traffic\ndata: {"n":1}\n\n: ping\n\ndata: x\n\n');
      res.end();
    } else { res.writeHead(404); res.end(); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const api = createApi({ server: `http://127.0.0.1:${srv.address().port}` });
    assert.deepEqual(await api.get('/ok'), { a: 1 });
    await assert.rejects(api.post('/bad', {}), (e) => {
      assert.ok(e instanceof ApiError);
      assert.equal(e.status, 400);
      assert.equal(e.code, 'config-invalid');
      assert.deepEqual(e.details, [1]);
      assert.equal(exitCodeFor(e), 2);
      return true;
    });
    await assert.rejects(api.get('/nf'), (e) => e.code === 'http-404');
    const evs = [];
    for await (const ev of api.stream('/sse')) evs.push(ev);
    assert.equal(evs.length, 2);
    assert.equal(evs[0].event, 'traffic');
    assert.deepEqual(evs[0].json, { n: 1 });
  } finally {
    await new Promise((r) => srv.close(r));
  }
  const dead = createApi({ server: 'http://127.0.0.1:1' });
  await assert.rejects(dead.get('/x'), (e) => e.code === 'server-unreachable' && exitCodeFor(e) === 5);
});

test('exit code mapping', () => {
  assert.equal(exitCodeFor({ code: 'images-missing' }), 3);
  assert.equal(exitCodeFor({ code: 'metadata-mismatch' }), 3);
  assert.equal(exitCodeFor({ code: 'supported-version-unsatisfied' }), 3);
  assert.equal(exitCodeFor({ code: 'start-failed' }), 4);
});

test('golden example configs load and pass the config schema', async () => {
  const { parseConfig } = await import('@airsim/shared/config-schema');
  for (const name of ['sim-rest', 'baseline']) {
    const file = new URL(`../../../examples/golden-store/${name}.yaml`, import.meta.url).pathname;
    const r = await loadConfigFile(file, { env: {} });
    assert.deepEqual(r.errors, [], name);
    assert.equal(r.config.compatFile, undefined);
    assert.equal(r.config.compat.length, 3);
    const parsed = parseConfig(r.config);
    assert.deepEqual(parsed.errors ?? [], [], `${name}: ${JSON.stringify(parsed.errors)}`);
  }
});

test('prune accepts --run <id>', () => {
  const a = parseArgs(['prune', '--run', 'r-1']);
  assert.deepEqual(a.errors ?? [], []);
  assert.equal(a.options.run, 'r-1');
});
