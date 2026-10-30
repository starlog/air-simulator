// E2E for AC-P1-13 (docs/m3-contracts.md §X13): JSON-RPC conformance against the real ledger module
// (aircode/ledger:1.1.0, examples/golden-store/ledger.yaml) and WebSocket conformance against fleet-gw
// (aircode/fleet-gw:1.8.0) with conformance.auth.ws sending `/connection › hello` with a token.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { E2E, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
let stack;
const started = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WS_TOKEN = 'tok-e2e-ws';
const TRANSFER_METHODS = ['transfer.create', 'transfer.get', 'transfer.list', 'transfer.quote'];

async function waitFor(fn, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(500);
  }
  throw new Error('timeout waiting for condition');
}

async function startRun(config) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  started.push(r.body.runId);
  return r.body.runId;
}

async function stopRun(runId) {
  await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
}

/** Starts a conformance job and waits for the finished report. */
async function conformance(runId, body) {
  const r = await stack.api(`/api/sim/runs/${runId}/conformance`, { method: 'POST', body });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const { reportId } = r.body;
  assert.match(String(reportId), /^cf-/);
  return waitFor(async () => {
    const rep = await stack.api(`/api/sim/runs/${runId}/conformance/${reportId}`);
    return rep.status === 200 && rep.body.finishedAt ? rep.body : null;
  }, 150000);
}

const resultOf = (report, key) => report.results.find((x) => x.operation === key);

/** The Target container of a service in a run (created by this test). */
function targetContainer(runId, serviceId) {
  const id = stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
    '--filter', `label=io.aircode.sim.service=${serviceId}`, '--filter', 'label=io.aircode.sim.role=target']).trim().split('\n')[0];
  assert.ok(id, `target container of ${serviceId}`);
  return id;
}

/** GETs a stub debug route from inside the Target container (the route is not part of the protocol). */
function stubGet(runId, serviceId, port, path) {
  const script = `fetch('http://127.0.0.1:${port}${path}').then((r) => r.text()).then((t) => process.stdout.write(t))`;
  return JSON.parse(stack.docker(['exec', targetContainer(runId, serviceId), 'node', '-e', script]));
}

/** Fleet Dispatch Realtime API 1.0.0 served by aircode/fleet-gw:1.8.0 (S = T), with WS auth and a trip fixture. */
function fleetConfig(authToken = WS_TOKEN) {
  return {
    apiVersion: 'airsim/v1',
    name: 'fleet-conformance',
    protocols: [{ ref: 'Fleet Dispatch Realtime API', version: '1.0.0' }],
    compat: [{
      serverName: 'fleet-gw',
      releaseRange: '>=1.0.0 <2.0.0',
      protocol: 'Fleet Dispatch Realtime API',
      protocolVersion: '1.0.0',
    }],
    conformance: {
      timeout: 5000,
      auth: { ws: { message: '/connection › hello', payload: { token: authToken } } },
      fixtures: [{ operation: 'channel:/trips/{tripId}', request: { path: '/trips/t-1001' } }],
    },
    services: [{
      id: 'fleet-gw',
      image: 'aircode/fleet-gw:1.8.0',
      serves: [{ protocol: 'Fleet Dispatch Realtime API', port: 9000 }],
      healthcheck: { http: { port: 9000, path: '/health' } },
      // The ws-stub rejects a hello whose token differs (connectionError + close 4401).
      env: { WS_EXPECTED_TOKEN: WS_TOKEN },
    }],
  };
}

before(async () => {
  if (!E2E) return;
  stack = await startStack();
  for (const img of ['aircode/ledger:1.1.0', 'aircode/fleet-gw:1.8.0']) {
    try { stack.docker(['image', 'inspect', img]); } catch {
      throw new Error(`Missing image ${img}. Run \`bash examples/golden-store/fixtures/build.sh\`.`);
    }
  }
});

after(async () => {
  if (stack) {
    for (const id of started) await stopRun(id).catch(() => {});
    await stack.stop();
  }
});

t('JSON-RPC: ledger ns:transfer is unsafe-skipped by default and validated per method with includeUnsafe', async () => {
  const runId = await startRun(loadGolden('ledger'));
  await stack.waitForStatus(runId, ['running']);

  // JSON-RPC calls may change state: without includeUnsafe every selected method is skipped.
  const safe = await conformance(runId, { service: 'ledger', select: ['ns:transfer'] });
  assert.deepEqual(safe.results.map((r) => r.operation).sort(), TRANSFER_METHODS, JSON.stringify(safe.results));
  for (const r of safe.results) {
    assert.equal(r.status, 'skipped', JSON.stringify(r));
    assert.equal(r.reason, 'unsafe-skipped', JSON.stringify(r));
  }
  assert.deepEqual(safe.summary, { passed: 0, failed: 0, inconclusive: 0, skipped: 4 });

  const before = stubGet(runId, 'ledger', 7000, '/__requests');
  assert.equal(before.length, 0, 'no JSON-RPC call reached the ledger without includeUnsafe');

  const report = await conformance(runId, { service: 'ledger', protocol: 'Wallet Ledger RPC', select: ['ns:transfer'], includeUnsafe: true });
  assert.equal(report.serviceId, 'ledger');
  assert.equal(report.kind, 'conformance');
  assert.equal(report.options.includeUnsafe, true);
  assert.deepEqual(report.options.select, ['ns:transfer']);
  assert.equal(report.target.serverName, 'ledger');
  assert.equal(report.target.releaseVersion, '1.1.0');
  assert.deepEqual(report.results.map((r) => r.operation).sort(), TRANSFER_METHODS, JSON.stringify(report.results));
  for (const r of report.results) {
    assert.equal(r.status, 'passed', JSON.stringify(r));
    assert.ok(r.protocolId, 'result carries the protocolId');
  }
  assert.deepEqual(report.summary, { passed: 4, failed: 0, inconclusive: 0, skipped: 0 });

  // The ledger module received one JSON-RPC 2.0 call per transfer method on its RPC path.
  const reqs = stubGet(runId, 'ledger', 7000, '/__requests');
  const calls = reqs.filter((r) => r.method === 'POST' && r.path === '/rpc');
  assert.deepEqual(calls.map((r) => r.body.method).sort(), TRANSFER_METHODS, JSON.stringify(reqs));
  for (const c of calls) {
    assert.equal(c.body.jsonrpc, '2.0');
    assert.ok(c.body.id !== undefined, 'calls are not notifications');
    assert.ok(c.body.params && typeof c.body.params === 'object', 'params sent');
    assert.ok(c.headers['x-air-trace-id'], 'driver trace id forwarded');
  }

  // Both reports are stored and listed for the run.
  const list = await stack.api(`/api/sim/runs/${runId}/conformance`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const items = Array.isArray(list.body) ? list.body : list.body.items || list.body.reports || [];
  const ids = items.map((x) => x._id ?? x.reportId ?? x.id);
  assert.ok(ids.includes(safe._id), 'safe report listed');
  assert.ok(ids.includes(report._id), 'unsafe report listed');

  await stopRun(runId);
});

t('WebSocket: fleet-gw conformance with auth.ws hello validates the welcome reply', async () => {
  const runId = await startRun(fleetConfig());
  await stack.waitForStatus(runId, ['running']);

  const report = await conformance(runId, { service: 'fleet-gw' });
  const byKey = Object.fromEntries(report.results.map((r) => [r.operation, r]));
  const dump = JSON.stringify(report.results);

  // Every client message with a reply on channels whose path is concrete (or fixtured) passes.
  for (const key of [
    '/connection › hello',
    '/connection › heartbeat',
    '/driver › goOnline',
    '/driver › goOffline',
    '/driver › acceptJob',
    '/trips/{tripId} › watchTrip',
    '/trips/{tripId} › cancelTrip',
  ]) {
    assert.equal(byKey[key]?.status, 'passed', `${key}: ${dump}`);
  }
  // A path param without a fixture skips the channel.
  assert.equal(byKey['/ops/zones/{zoneId} › watchZone']?.status, 'skipped', dump);
  assert.equal(byKey['/ops/zones/{zoneId} › watchZone']?.reason, 'no-fixture', dump);
  // Messages without a reply (and server messages) are not part of the job.
  assert.equal(byKey['/driver › locationUpdate'], undefined, dump);
  assert.equal(byKey['/connection › welcome'], undefined, dump);
  assert.deepEqual(report.summary, { passed: 7, failed: 0, inconclusive: 0, skipped: 1 });

  // The fleet-gw stub (fixtures/ws-stub) enforces the hello token (WS_EXPECTED_TOKEN), so passing proves the token
  // was accepted; the auth flow is also asserted through what it recorded. The stub records client messages: every connection opened with hello carrying the configured token,
  // and the /connection › hello case itself also carried the token.
  const msgs = stubGet(runId, 'fleet-gw', 9000, '/__messages');
  const conn = msgs.filter((m) => m.channel === '/connection');
  assert.equal(conn[0]?.type, 'hello', JSON.stringify(msgs));
  assert.equal(conn[0]?.data?.token, WS_TOKEN);
  const hellos = msgs.filter((m) => m.type === 'hello');
  assert.ok(hellos.length >= 2, 'auth hello + the hello case');
  for (const h of hellos) assert.equal(h.data?.token, WS_TOKEN, JSON.stringify(h));
  for (const channel of ['/driver', '/trips/{tripId}']) {
    const first = msgs.find((m) => m.channel === channel);
    assert.equal(first?.type, 'hello', `${channel} connection starts with the auth message: ${JSON.stringify(msgs)}`);
  }
  // Fixture path params are used for the trip channel.
  assert.ok(msgs.some((m) => m.channel === '/trips/{tripId}' && m.type === 'watchTrip'));
  // The unfixtured zone channel was never opened.
  assert.ok(!msgs.some((m) => m.channel === '/ops/zones/{zoneId}'), JSON.stringify(msgs));

  // The stored report is listed for the run.
  const list = await stack.api(`/api/sim/runs/${runId}/conformance`);
  assert.equal(list.status, 200, JSON.stringify(list.body));
  const items = Array.isArray(list.body) ? list.body : list.body.items || list.body.reports || [];
  const stored = items.find((x) => (x._id ?? x.reportId ?? x.id) === report._id);
  assert.ok(stored, 'report listed');
  assert.deepEqual(stored.summary, report.summary);

  await stopRun(runId);
});

t('WebSocket: a wrong auth.ws token is rejected by fleet-gw and no case passes', async () => {
  const runId = await startRun(fleetConfig('tok-wrong'));
  await stack.waitForStatus(runId, ['running']);

  const report = await conformance(runId, { service: 'fleet-gw' });
  const dump = JSON.stringify(report.results);
  assert.equal(report.summary.passed, 0, dump);
  assert.ok(report.summary.failed + report.summary.inconclusive > 0, dump);
  const hello = report.results.find((x) => x.operation === '/connection › hello');
  assert.ok(hello && hello.status !== 'passed', dump);
  assert.ok(report.results.some((x) => x.reason === 'auth'), `auth rejection is reported: ${dump}`);

  // The stub saw only the wrong token.
  const msgs = stubGet(runId, 'fleet-gw', 9000, '/__messages');
  const hellos = msgs.filter((m) => m.type === 'hello');
  assert.ok(hellos.length >= 1);
  for (const h of hellos) assert.equal(h.data?.token, 'tok-wrong', JSON.stringify(h));

  await stopRun(runId);
});
