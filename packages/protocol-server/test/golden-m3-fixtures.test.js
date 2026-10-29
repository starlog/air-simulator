import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { loadConfigFile } from '../../cli/src/load-config.js';
import { parseConfig } from '../../shared/src/config-schema.js';

const here = dirname(fileURLToPath(import.meta.url));
const golden = resolve(here, '../../../examples/golden-store');
const DOCKER = process.env.AIRSIM_DOCKER_TESTS === '1';

async function loadParsed(name) {
  const loaded = await loadConfigFile(resolve(golden, name), { env: {} });
  assert.deepEqual(loaded.errors, []);
  assert.ok(loaded.config);
  const parsed = parseConfig(loaded.config);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.ok, true);
  return parsed.config;
}

test('scope-split.yaml splits one image into two scoped services', async () => {
  const cfg = await loadParsed('scope-split.yaml');
  const byId = Object.fromEntries(cfg.services.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(byId), ['catalog', 'order']);
  assert.equal(byId.catalog.image, 'aircode/store-api:3.6.0');
  assert.equal(byId.order.image, 'aircode/store-api:3.6.0');
  assert.deepEqual(byId.catalog.serves[0].scope.include, ['tag:Catalog', 'tag:Reviews']);
  assert.deepEqual(byId.order.serves[0].scope.include, ['tag:Orders', 'tag:Payments', 'tag:Customers']);
});

test('trace-chain.yaml chains web-a -> web-b -> store-api', async () => {
  const cfg = await loadParsed('trace-chain.yaml');
  const byId = Object.fromEntries(cfg.services.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(byId), ['store-api', 'web-b', 'web-a']);
  assert.equal(byId['web-a'].env.STORE_API_URL, 'http://web-b:3000');
  assert.equal(byId['web-b'].env.STORE_API_URL, 'http://store-api:8080');
  assert.deepEqual(byId['web-a'].consumes, ['web-b']);
  assert.deepEqual(byId['web-b'].consumes, ['store-api']);
});

test('ledger.yaml runs the ledger image as a real module', async () => {
  const cfg = await loadParsed('ledger.yaml');
  const ledger = cfg.services.find((s) => s.id === 'ledger');
  assert.equal(ledger.image, 'aircode/ledger:1.1.0');
  assert.notEqual(ledger.virtual, true);
  assert.deepEqual(ledger.serves.map((s) => [s.protocol, s.port]), [['Wallet Ledger RPC', 7000]]);
  assert.deepEqual(cfg.protocols.map((p) => `${p.ref}@${p.version}`), ['Wallet Ledger RPC@1.1.0']);
});

test('scenarios/order-payment.yaml is a create -> pay -> get scenario with captures', () => {
  const sc = YAML.parse(readFileSync(resolve(golden, 'scenarios/order-payment.yaml'), 'utf8'));
  assert.equal(sc.name, 'order-payment');
  assert.deepEqual(sc.steps.map((s) => s.call), ['POST /orders', 'POST /orders/{orderId}/payments', 'GET /orders/{orderId}']);
  assert.ok(sc.steps.every((s) => s.service === 'store-api'));
  assert.ok(sc.steps[0].capture.orderId.startsWith('$.'));
  assert.ok(sc.steps[1].request.path.includes('{{orderId}}'));
});

const containers = [];
let network = null;
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

function runImage(image, name, ...extra) {
  const id = docker('run', '-d', '--network', network, '--name', name, '-p', '127.0.0.1::3000', '-p', '127.0.0.1::8080', '-p', '127.0.0.1::7000', ...extra, image);
  containers.push(id);
  return id;
}

function hostPort(id, port) {
  const out = docker('port', id, `${port}/tcp`);
  return Number(out.split('\n')[0].split(':').pop());
}

async function waitHealthy(port) {
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.status === 200) return;
    } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`container on ${port} did not become healthy`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

function setupNetwork() {
  if (network) return;
  network = `airsim-m3fx-${randomBytes(4).toString('hex')}`;
  docker('network', 'create', network);
}

after(() => {
  for (const id of containers) {
    try { docker('rm', '-f', id); } catch { /* already gone */ }
  }
  if (network) {
    try { docker('network', 'rm', network); } catch { /* already gone */ }
  }
});

const suffix = randomBytes(3).toString('hex');

test('web-client forwards x-air-trace-id along web-a -> web-b -> store-api', { skip: !DOCKER }, async () => {
  setupNetwork();
  const api = runImage('aircode/store-api:3.6.0', `m3-api-${suffix}`);
  const b = runImage('aircode/store-web:5.0.0-rc.2', `m3-web-b-${suffix}`, '-e', `STORE_API_URL=http://m3-api-${suffix}:8080`);
  const a = runImage('aircode/store-web:5.0.0-rc.2', `m3-web-a-${suffix}`, '-e', `STORE_API_URL=http://m3-web-b-${suffix}:3000`);
  const apiPort = hostPort(api, 8080);
  await waitHealthy(apiPort);
  await waitHealthy(hostPort(b, 3000));
  const aPort = hostPort(a, 3000);
  await waitHealthy(aPort);
  const inner = new URLSearchParams({ method: 'GET', path: '/categories' }).toString();
  const outer = new URLSearchParams({ method: 'GET', path: `/call?${inner}` });
  const r = await fetch(`http://127.0.0.1:${aPort}/call?${outer}`, { headers: { 'x-air-trace-id': 'trace-m3-chain-1' } });
  assert.equal(r.status, 200);
  const body = await r.json();
  assert.equal(body.status, 200);
  const seen = await (await fetch(`http://127.0.0.1:${apiPort}/__requests`)).json();
  const hit = seen.find((x) => x.path.endsWith('/categories'));
  assert.ok(hit, 'store-api saw the call');
  assert.equal(hit.headers['x-air-trace-id'], 'trace-m3-chain-1');
});

test('web-client GET /blob returns deterministic bytes', { skip: !DOCKER }, async () => {
  setupNetwork();
  const id = runImage('aircode/store-web:5.0.0-rc.2', `m3-blob-${suffix}`);
  const port = hostPort(id, 3000);
  await waitHealthy(port);
  const N = 300000;
  const r = await fetch(`http://127.0.0.1:${port}/blob?bytes=${N}`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/octet-stream/);
  const buf = Buffer.from(await r.arrayBuffer());
  assert.equal(buf.length, N);
  for (const i of [0, 1, 250, 251, 252, 65535, 65536, N - 1]) assert.equal(buf[i], i % 251, `byte ${i}`);
  const r0 = await fetch(`http://127.0.0.1:${port}/blob?bytes=0`);
  assert.equal((await r0.arrayBuffer()).byteLength, 0);
});

test('module-stub POST /__tcp talks to a TCP echo server', { skip: !DOCKER }, async () => {
  setupNetwork();
  const echoName = `m3-echo-${suffix}`;
  const echo = docker('run', '-d', '--network', network, '--name', echoName, 'node:22-alpine', 'node', '-e',
    "require('net').createServer((s)=>{s.on('data',(d)=>s.end(d));}).listen(7777)");
  containers.push(echo);
  const stub = runImage('aircode/store-api:3.6.0', `m3-tcp-${suffix}`);
  const port = hostPort(stub, 8080);
  await waitHealthy(port);
  // The echo server may need a moment to start listening.
  let out;
  for (let i = 0; i < 20; i++) {
    const q = new URLSearchParams({ target: `${echoName}:7777`, data: 'hello', timeoutMs: '3000' });
    const r = await fetch(`http://127.0.0.1:${port}/__tcp?${q}`, { method: 'POST' });
    assert.equal(r.status, 200);
    out = await r.json();
    if (!out.error) break;
    await new Promise((res) => setTimeout(res, 250));
  }
  assert.equal(out.error, undefined);
  assert.equal(out.bytesOut, 5);
  assert.equal(out.bytesIn, 5);
  assert.equal(out.hex, Buffer.from('hello').toString('hex'));
  const bad = await fetch(`http://127.0.0.1:${port}/__tcp?target=nope`, { method: 'POST' });
  assert.equal(bad.status, 400);
});

test('ledger image answers JSON-RPC calls and batches on /rpc', { skip: !DOCKER }, async () => {
  setupNetwork();
  const id = runImage('aircode/ledger:1.1.0', `m3-ledger-${suffix}`);
  const port = hostPort(id, 7000);
  await waitHealthy(port);
  const labels = JSON.parse(docker('inspect', '-f', '{{json .Config.Labels}}', 'aircode/ledger:1.1.0'));
  assert.equal(labels['io.aircode.sim.server.name'], 'ledger');
  assert.equal(labels['io.aircode.sim.server.version'], '1.1.0');
  const post = (body) => fetch(`http://127.0.0.1:${port}/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const batch = [
    { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'acc_01HF3K' } },
    { jsonrpc: '2.0', id: 2, method: 'system.ping' },
    { jsonrpc: '2.0', method: 'session.heartbeat' },
    { jsonrpc: '2.0', id: 3, method: 'no.such.method' },
  ];
  const r = await post(batch);
  assert.equal(r.status, 200);
  const out = await r.json();
  assert.equal(out.length, 3);
  const byId = Object.fromEntries(out.map((x) => [x.id, x]));
  assert.equal(byId[1].jsonrpc, '2.0');
  assert.equal(typeof byId[1].result, 'object');
  assert.equal(byId[1].result.id, 'acc_01HF3K');
  assert.ok('result' in byId[2]);
  assert.equal(byId[3].error.code, -32601);
  const one = await (await post({ jsonrpc: '2.0', id: 'x', method: 'account.get', params: { accountId: 'a' } })).json();
  assert.equal(one.id, 'x');
  const seen = await (await fetch(`http://127.0.0.1:${port}/__requests`)).json();
  assert.equal(seen.length, 2);
  assert.equal((await fetch(`http://127.0.0.1:${port}/__requests`, { method: 'DELETE' })).status, 204);
});
