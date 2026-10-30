import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfigFile } from '../../cli/src/load-config.js';
import { parseConfig } from '../../shared/src/config-schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const golden = resolve(here, '../../../examples/golden-store');
const DOCKER = process.env.AIRSIM_DOCKER_TESTS === '1';

async function loadParsed(name, env = {}) {
  const loaded = await loadConfigFile(resolve(golden, name), { env });
  assert.deepEqual(loaded.errors, []);
  assert.ok(loaded.config);
  const parsed = parseConfig(loaded.config);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.ok, true);
  return parsed;
}

const byId = (cfg) => Object.fromEntries(cfg.services.map((s) => [s.id, s]));

test('tcp-decoders.yaml declares one decoder per datastore', async () => {
  const { config } = await loadParsed('tcp-decoders.yaml');
  const s = byId(config);
  assert.deepEqual(Object.keys(s), ['store-api', 'store-db', 'cache', 'pg']);
  assert.equal(s['store-db'].image, 'mongo:7');
  assert.equal(s.cache.image, 'redis:7');
  assert.equal(s.pg.image, 'postgres:16');
  assert.equal(s.pg.env.POSTGRES_HOST_AUTH_METHOD, 'trust');
  assert.equal(s['store-db'].serves[0].capture.decoder, 'mongodb');
  assert.equal(s.cache.serves[0].capture.decoder, 'redis');
  assert.equal(s.pg.serves[0].capture.decoder, 'postgres');
});

test('replicas.yaml runs store-api with three replicas', async () => {
  const { config } = await loadParsed('replicas.yaml');
  assert.equal(byId(config)['store-api'].replicas, 3);
});

test('tls.yaml terminates TLS on store-api:8443', async () => {
  const { config } = await loadParsed('tls.yaml');
  assert.equal(config.run.tls.enabled, true);
  const serve = byId(config)['store-api'].serves[0];
  assert.equal(serve.tls, 'terminate');
  assert.equal(serve.port, 8443);
});

test('egress-allow.yaml allows host.docker.internal:EXT_PORT with a default', async () => {
  const dflt = await loadParsed('egress-allow.yaml');
  assert.deepEqual(byId(dflt.config)['store-web'].egress.allow, ['host.docker.internal:9099']);
  assert.ok(dflt.warnings.some((w) => w.code === 'external-egress'));
  const custom = await loadParsed('egress-allow.yaml', { EXT_PORT: '18080' });
  assert.deepEqual(byId(custom.config)['store-web'].egress.allow, ['host.docker.internal:18080']);
});

const containers = [];
let network = null;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const suffix = randomBytes(3).toString('hex');
const prefix = `airsim-fx4-${suffix}`;

function setupNetwork() {
  if (network) return;
  network = `${prefix}-net`;
  docker('network', 'create', network);
}

function run(name, image, extra = [], args = []) {
  setupNetwork();
  const id = docker('run', '-d', '--network', network, '--name', `${prefix}-${name}`, ...extra, image, ...args);
  containers.push(id);
  return id;
}

const hostPort = (id, port) => Number(docker('port', id, `${port}/tcp`).split('\n')[0].split(':').pop());

async function waitFor(fn, what, ms = 60000) {
  const deadline = Date.now() + ms;
  let last;
  for (;;) {
    try {
      const out = await fn();
      if (out) return out;
    } catch (e) { last = e; }
    if (Date.now() > deadline) throw new Error(`${what} did not become ready${last ? `: ${last.message}` : ''}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

const waitHealthy = (port) => waitFor(async () => (await fetch(`http://127.0.0.1:${port}/health`)).status === 200, `container on ${port}`, 20000);

after(() => {
  for (const id of containers) {
    try { docker('rm', '-f', id); } catch { /* already gone */ }
  }
  if (network) {
    try { docker('network', 'rm', network); } catch { /* already gone */ }
  }
});

const post = (port, path, body) => fetch(`http://127.0.0.1:${port}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

async function probe(port, path, body) {
  const r = await post(port, path, body);
  const out = await r.json();
  assert.equal(r.status, 200, JSON.stringify(out));
  return out;
}

test('module-stub probes talk to mongo, redis and postgres', { skip: !DOCKER, timeout: 180000 }, async () => {
  run('mongo', 'mongo:7');
  run('redis', 'redis:7');
  run('pg', 'postgres:16', ['-e', 'POSTGRES_HOST_AUTH_METHOD=trust']);
  const stub = run('stub', 'aircode/store-api:3.6.0', [
    '-p', '127.0.0.1::8080',
    '-e', `MONGO_URL=mongodb://${prefix}-mongo:27017/fx4`,
    '-e', `REDIS_ADDR=${prefix}-redis:6379`,
    '-e', `PG_ADDR=${prefix}-pg:5432`,
  ]);
  const port = hostPort(stub, 8080);
  await waitHealthy(port);

  const who = await (await fetch(`http://127.0.0.1:${port}/__whoami`)).json();
  assert.equal(typeof who.hostname, 'string');
  assert.ok(who.hostname.length > 0);
  assert.equal(who.hostname, docker('inspect', '-f', '{{.Config.Hostname}}', stub));

  await waitFor(async () => (await probe(port, '/__mongo', { op: 'find', collection: 'items' })).ok === 1, 'mongo', 60000);
  const ins = await probe(port, '/__mongo', { op: 'insert', collection: 'items', docs: [{ sku: 'a-1', qty: 2 }, { sku: 'b-2', qty: 5 }] });
  assert.equal(ins.ok, 1);
  assert.equal(ins.n, 2);
  const found = await probe(port, '/__mongo', { op: 'find', collection: 'items', filter: { sku: 'b-2' } });
  assert.equal(found.docs.length, 1);
  assert.equal(found.docs[0].qty, 5);

  await waitFor(async () => (await probe(port, '/__redis', { cmd: ['PING'] })).reply === 'PONG', 'redis', 30000);
  assert.equal((await probe(port, '/__redis', { cmd: ['SET', 'k1', 'v1'] })).reply, 'OK');
  assert.equal((await probe(port, '/__redis', { cmd: ['GET', 'k1'] })).reply, 'v1');
  assert.equal((await probe(port, '/__redis', { cmd: ['GET', 'missing'] })).reply, null);

  const pg = await waitFor(async () => {
    const r = await post(port, '/__pg', { sql: "SELECT 1 AS one, 'two' AS two UNION ALL SELECT 3, 'four'" });
    return r.status === 200 ? r.json() : null;
  }, 'postgres', 90000);
  assert.deepEqual(pg.columns, ['one', 'two']);
  assert.deepEqual(pg.rows, [{ one: '1', two: 'two' }, { one: '3', two: 'four' }]);

  const bad = await post(port, '/__pg', { sql: 'SELECT * FROM no_such_table' });
  assert.equal(bad.status, 502);
  assert.match((await bad.json()).message, /no_such_table/);
});

test('web-client calls an h2c upstream with http2=1 and base', { skip: !DOCKER, timeout: 120000 }, async () => {
  run('h2c', 'node:22-alpine', [], ['node', '-e',
    "const h=require('http2');h.createServer((q,s)=>{s.writeHead(200,{'content-type':'application/json'});s.end(JSON.stringify({httpVersion:q.httpVersion,path:q.url}));}).listen(7788)"]);
  const web = run('web', 'aircode/store-web:5.0.0-rc.2', ['-p', '127.0.0.1::3000']);
  const port = hostPort(web, 3000);
  await waitHealthy(port);
  const q = new URLSearchParams({ method: 'GET', path: '/ping', base: `http://${prefix}-h2c:7788`, http2: '1' });
  const body = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${port}/call?${q}`);
    return r.status === 200 ? r.json() : null;
  }, 'h2c echo', 20000);
  assert.equal(body.status, 200);
  assert.equal(body.body.httpVersion, '2.0');
  assert.equal(body.body.path, '/ping');
  // Without http2=1 the same h2c-only upstream is not reachable over HTTP/1.1.
  const q1 = new URLSearchParams({ method: 'GET', path: '/ping', base: `http://${prefix}-h2c:7788` });
  const r1 = await fetch(`http://127.0.0.1:${port}/call?${q1}`);
  assert.equal(r1.status, 502);
});
