import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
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

test('sim.yaml loads (compatFile inlined) and parses with triggers normalized to ms', async () => {
  const cfg = await loadParsed('sim.yaml');
  assert.deepEqual(cfg.protocols.map((p) => `${p.ref}@${p.version}`), [
    'Online Store API@2.0.0', 'Fleet Dispatch Realtime API@2.0.0', 'Wallet Ledger RPC@2.0.0',
  ]);
  assert.ok(cfg.compat.some((c) => c.serverName === 'fleet-gw' && c.protocolVersion === '1.0.0' && c.releaseRange === '>=1.0.0 <2.0.0'));
  assert.equal(cfg.compatFile, undefined);
  const byId = Object.fromEntries(cfg.services.map((s) => [s.id, s]));
  assert.deepEqual(Object.keys(byId), ['store-api', 'store-db', 'fleet-gw', 'ledger', 'store-web']);
  assert.equal(byId['store-api'].image, 'aircode/store-api:3.4.1');
  assert.equal(byId['fleet-gw'].image, 'aircode/fleet-gw:1.8.0');
  assert.equal(byId.ledger.virtual, true);
  assert.deepEqual(byId.ledger.serves.map((s) => [s.protocol, s.port]), [['Wallet Ledger RPC', 7000]]);
  assert.deepEqual(byId['store-web'].consumes, ['store-api', 'fleet-gw']);
  assert.deepEqual(byId['store-web'].expose.map((e) => e.port), [3000]);
  assert.deepEqual(byId['fleet-gw'].simulation.triggers, [
    { message: '/trips/{tripId} › etaUpdated', interval: 5000 },
    { message: '/notifications › noticePublished', onConnect: true },
  ]);
});

test('meta-mismatch.yaml loads and parses', async () => {
  const cfg = await loadParsed('meta-mismatch.yaml');
  assert.equal(cfg.services.length, 1);
  assert.equal(cfg.services[0].id, 'store-api');
  assert.equal(cfg.services[0].image, 'aircode/store-api:3.4.1-meta');
  assert.deepEqual(cfg.protocols.map((p) => `${p.ref}@${p.version}`), ['Online Store API@2.0.0']);
  assert.ok(cfg.compat.length >= 3);
});

const containers = [];
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();

function runImage(image) {
  const id = docker('run', '-d', '-p', '127.0.0.1::9000', '-p', '127.0.0.1::8080', image);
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

after(() => {
  for (const id of containers) {
    try { docker('rm', '-f', id); } catch { /* already gone */ }
  }
});

test('fleet-gw image serves the Fleet Dispatch S 1.0.0 WebSocket API', { skip: !DOCKER }, async () => {
  const id = runImage('aircode/fleet-gw:1.8.0');
  const port = hostPort(id, 9000);
  await waitHealthy(port);

  const labels = JSON.parse(docker('inspect', '-f', '{{json .Config.Labels}}', 'aircode/fleet-gw:1.8.0'));
  assert.equal(labels['io.aircode.sim.server.name'], 'fleet-gw');
  assert.equal(labels['io.aircode.sim.server.version'], '1.8.0');

  const received = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/trips/t-1`);
  const done = new Promise((resolveDone, reject) => {
    ws.on('message', (raw) => {
      received.push(JSON.parse(String(raw)));
      if (received.some((m) => m.type === 'tripSnapshot') && received.some((m) => m.type === 'driverLocation')) resolveDone();
    });
    ws.on('error', reject);
    setTimeout(() => reject(new Error(`timeout, received ${JSON.stringify(received)}`)), 10000);
  });
  await new Promise((r, j) => { ws.on('open', r); ws.on('error', j); });
  ws.send(JSON.stringify({ type: 'watchTrip', data: { requestId: 'r-1' } }));
  await done;
  ws.close();

  const snapshot = received.find((m) => m.type === 'tripSnapshot');
  assert.ok(snapshot.data.trip);
  assert.equal(snapshot.data.requestId, 'r-1');
  const loc = received.find((m) => m.type === 'driverLocation');
  assert.equal(loc.data.position.accuracyM, 12.7);

  const recorded = await (await fetch(`http://127.0.0.1:${port}/__messages`)).json();
  assert.deepEqual(recorded, [{ channel: '/trips/{tripId}', type: 'watchTrip', data: { requestId: 'r-1' } }]);
  assert.equal((await fetch(`http://127.0.0.1:${port}/__messages`, { method: 'DELETE' })).status, 204);
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/__messages`)).json(), []);
});

test('store-api:3.4.1-meta answers 2.0.0 at the metadata endpoint and labels 1.1.0', { skip: !DOCKER }, async () => {
  const id = runImage('aircode/store-api:3.4.1-meta');
  const port = hostPort(id, 8080);
  await waitHealthy(port);

  const meta = await (await fetch(`http://127.0.0.1:${port}/.well-known/air-meta`)).json();
  assert.equal(meta.apiVersion, 'air-meta/v1');
  assert.equal(meta.serverName, 'store-api');
  assert.equal(meta.releaseVersion, '3.4.1');
  assert.equal(meta.protocols[0].name, 'Online Store API');
  assert.equal(meta.protocols[0].version, '2.0.0');

  const labels = JSON.parse(docker('inspect', '-f', '{{json .Config.Labels}}', 'aircode/store-api:3.4.1-meta'));
  assert.equal(labels['io.aircode.sim.meta.endpoint'], ':8080/.well-known/air-meta');
  assert.equal(labels['io.aircode.sim.server.version'], '3.4.1');
  assert.equal(JSON.parse(labels['io.aircode.sim.protocols'])[0].version, '1.1.0');
});
