// M4 acceptance: event replay (AC-P2-8), docs/m4-contracts.md §S1 (server), §X3 (proxy), §L (CLI).
// Docker + MongoDB; runs only with AIRSIM_E2E=1.
//
// A google-mode stack (fake OIDC) runs the full golden config (examples/golden-store/sim.yaml) owned by alice:
// - store-web calls store-api with an Authorization header; the store-api ingress event is replayed through the
//   REST API and through `airsim replay` → a new event with replayOf and the same decision; Authorization (masked
//   in the capture) is listed in skippedHeaders and neither recorded on the replayed request nor sent to the Target.
// - another member (bob) gets 403 forbidden (API and CLI).
// - a JSON-RPC call to the virtual ledger and a fleet-gw WebSocket client message are replayable.
// - once the run is stopped the replay answers 409 run-not-running.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { E2E, REPO_ROOT, loadGolden, docker } from './helpers.js';
import { startTeamStack } from './team-helpers.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
const ADMIN = 'admin@team.test';
const ALICE = 'alice@team.test';
const BOB = 'bob@team.test';
const SEP = ' › ';
const SECRET = 'Bearer e2e-replay-secret-0001';
const WATCH_TRIP = `/trips/{tripId}${SEP}watchTrip`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let team;
let alice;
let bob;
let aliceApi;
let bobApi;
let runId;
let startError;
let tmpHome;
/** The replayed store-api ingress event (reused by the stopped-run case). */
let httpOriginal;

async function poll(fn, timeoutMs, what, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** Full golden config with fleet-gw:9000 and ledger:7000 exposed. */
function goldenConfig() {
  return loadGolden('sim', (config) => {
    for (const svc of config.services) {
      if (svc.id === 'fleet-gw') svc.expose = [{ port: 9000 }];
      if (svc.id === 'ledger') svc.expose = [{ port: 7000 }];
    }
    return config;
  });
}

/** Expose URL of serviceId:port (the run is read with alice's bearer token). */
async function exposeUrl(serviceId, port) {
  const run = (await aliceApi(`/api/sim/runs/${runId}`)).body;
  const e = (run.expose || []).find((x) => x.serviceId === serviceId && x.port === port);
  assert.ok(e?.url, `expose URL of ${serviceId}:${port}: ${JSON.stringify(run.expose)}`);
  return e.url;
}

/** store-web /call → store-api (headers are sent by store-web on its upstream call). */
async function webCall(method, path, body, headers) {
  const u = new URL('/call', await exposeUrl('store-web', 3000));
  u.searchParams.set('method', method);
  u.searchParams.set('path', path);
  if (body !== undefined) u.searchParams.set('body', typeof body === 'string' ? body : JSON.stringify(body));
  if (headers) u.searchParams.set('headers', JSON.stringify(headers));
  const res = await fetch(u);
  return res.json();
}

/** Requests recorded by the store-api module stub (the /__requests route itself is not recorded). */
const moduleRequests = async () => (await webCall('GET', '/__requests')).body;

async function events(query) {
  const r = await aliceApi(`/api/sim/runs/${runId}/events?limit=500&${new URLSearchParams(query)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.items || [];
}

/** Waits until the full event is stored and returns it. */
async function eventById(eventId) {
  return poll(async () => {
    const r = await aliceApi(`/api/sim/runs/${runId}/events/${encodeURIComponent(eventId)}`);
    return r.status === 200 ? r.body : null;
  }, 30000, `event ${eventId}`);
}

const replayPath = (eventId) => `/api/sim/runs/${runId}/events/${encodeURIComponent(eventId)}/replay`;
const headerNames = (e) => Object.keys(e?.request?.headers || {}).map((k) => k.toLowerCase());

function runCli(args, token) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        AIRSIM_SERVER: team.stack.adminUrl,
        AIRSIM_TOKEN: token,
      },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 60000);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
  });
}

/** Asserts that `fresh` is a replay of `original` with the same decision. */
function assertReplayOf(fresh, original) {
  assert.notEqual(fresh._id, original._id);
  assert.equal(fresh.replayOf, original._id, JSON.stringify({ replayOf: fresh.replayOf }));
  assert.equal(fresh.kind, original.kind);
  assert.equal(fresh.serviceId, original.serviceId);
  assert.equal(fresh.direction, original.direction);
  assert.equal(fresh.operationKey, original.operationKey);
  assert.equal(fresh.decision, original.decision, `decision ${fresh.decision} (original ${original.decision})`);
  assert.ok(!headerNames(fresh).includes('x-air-replay-of'), `replay marker recorded: ${JSON.stringify(fresh.request?.headers)}`);
}

function wsUrl(httpUrl, path) {
  const u = new URL(path, httpUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}

/** Opens a WebSocket client that records every received frame. */
function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const received = [];
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { msg = { raw: String(data) }; }
      received.push(msg);
    });
    ws.once('open', () => resolve({ ws, received }));
    ws.once('unexpected-response', (_req, res) => reject(new Error(`handshake ${url} -> HTTP ${res.statusCode}`)));
    ws.once('error', reject);
  });
}

function closeWs(ws) {
  return new Promise((resolve) => {
    if (ws.readyState === WebSocket.CLOSED) return resolve();
    ws.once('close', () => resolve());
    ws.close(1000, 'done');
    setTimeout(resolve, 3000).unref?.();
  });
}

/** Client messages recorded by the fleet-gw ws-stub Target ([{ channel, type, data }]). */
function fleetMessages() {
  const id = docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
    '--filter', 'label=io.aircode.sim.service=fleet-gw', '--filter', 'label=io.aircode.sim.role=target']).trim().split('\n')[0];
  assert.ok(id, 'fleet-gw Target container');
  return JSON.parse(docker(['exec', id, 'wget', '-qO-', 'http://127.0.0.1:9000/__messages']));
}

before(async () => {
  if (!E2E) return;
  tmpHome = mkdtempSync(join(tmpdir(), 'airsim-e2e-replay-'));
  try {
    team = await startTeamStack({ admins: [ADMIN], domains: ['team.test'] });
    alice = await team.login(ALICE);
    bob = await team.login(BOB);
    assert.ok(alice.token && bob.token, 'members logged in');
    aliceApi = team.as(alice.token);
    bobApi = team.as(bob.token);
    for (const img of ['aircode/fleet-gw:1.8.0', 'aircode/store-web:5.0.0-rc.2', 'aircode/store-api:3.4.1']) {
      try { docker(['image', 'inspect', img]); } catch {
        throw new Error(`Missing image ${img}. Run \`bash examples/golden-store/fixtures/build.sh\`.`);
      }
    }
    const r = await aliceApi('/api/sim/runs', { method: 'POST', body: { config: goldenConfig() } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    runId = r.body.runId;
    await team.waitForStatus(aliceApi, runId, ['running'], 180000);
  } catch (err) {
    startError = err;
  }
});

after(async () => {
  if (team) {
    if (runId) await aliceApi(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});
    await team.stop();
  }
  if (tmpHome) rmSync(tmpHome, { recursive: true, force: true });
});

t('AC-P2-8: store-api ingress request replayed via API and CLI; Authorization skipped; other member 403', async () => {
  if (startError) throw startError;

  // Original request: store-web → store-api with an Authorization header (bypass to the 3.4.1 Target).
  const del = await webCall('DELETE', '/__requests');
  assert.equal(del.status, 204, JSON.stringify(del));
  const r = await webCall('GET', '/v2/categories', undefined, { Authorization: SECRET });
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.equal(r.headers['x-air-decision'], 'bypass', JSON.stringify(r.headers));
  const sent = (await moduleRequests()).filter((x) => x.path === '/v1/categories');
  assert.equal(sent.length, 1, JSON.stringify(sent));
  assert.equal(sent[0].headers.authorization, SECRET, 'the original request reached the Target with Authorization');

  const listed = await poll(async () => (await events({ service: 'store-api', direction: 'ingress', kind: 'http' }))
    .find((e) => e.request?.path === '/v2/categories' && !e.replayOf && e.decision === 'bypass'), 30000, 'store-api ingress event');
  httpOriginal = await eventById(listed._id);
  const authValue = Object.entries(httpOriginal.request?.headers || {}).find(([k]) => k.toLowerCase() === 'authorization')?.[1];
  assert.ok(authValue, `Authorization recorded (masked): ${JSON.stringify(httpOriginal.request?.headers)}`);
  assert.ok(String(authValue).includes('****'), `Authorization masked: ${authValue}`);
  assert.ok(!String(authValue).includes('e2e-replay-secret'), 'secret never stored');

  // Another member cannot replay alice's run.
  const denied = await bobApi(replayPath(httpOriginal._id), { method: 'POST', body: {} });
  assert.equal(denied.status, 403, JSON.stringify(denied.body));
  assert.equal(denied.body.code, 'forbidden', JSON.stringify(denied.body));
  const deniedCli = await runCli(['replay', runId, httpOriginal._id], bob.token);
  assert.equal(deniedCli.code, 6, `${deniedCli.out}${deniedCli.err}`);
  assert.match(deniedCli.err, /\[forbidden\]/);
  await webCall('DELETE', '/__requests');

  // Replay through the REST API.
  const rep = await aliceApi(replayPath(httpOriginal._id), { method: 'POST', body: {} });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  assert.equal(rep.body.replayOf, httpOriginal._id);
  assert.ok(rep.body.eventId && rep.body.eventId !== httpOriginal._id, JSON.stringify(rep.body));
  assert.ok(Array.isArray(rep.body.skippedHeaders), JSON.stringify(rep.body));
  assert.ok(rep.body.skippedHeaders.includes('authorization'), `skippedHeaders: ${JSON.stringify(rep.body.skippedHeaders)}`);

  const fresh = await eventById(rep.body.eventId);
  assertReplayOf(fresh, httpOriginal);
  assert.equal(fresh.request?.method, 'GET');
  assert.equal(fresh.request?.path, '/v2/categories');
  assert.equal(fresh.response?.status, 200, JSON.stringify(fresh.response));
  assert.ok(!headerNames(fresh).includes('authorization'), `Authorization on the replayed request: ${JSON.stringify(fresh.request?.headers)}`);

  // The Target received the replayed request without Authorization.
  const replayedAtTarget = (await moduleRequests()).filter((x) => x.path === '/v1/categories');
  assert.equal(replayedAtTarget.length, 1, JSON.stringify(replayedAtTarget));
  assert.equal(replayedAtTarget[0].headers.authorization, undefined, JSON.stringify(replayedAtTarget[0].headers));

  // Replay through the CLI (--json, then the human output).
  const cliJson = await runCli(['replay', runId, httpOriginal._id, '--json'], alice.token);
  assert.equal(cliJson.code, 0, `${cliJson.out}${cliJson.err}`);
  const ans = JSON.parse(cliJson.out);
  assert.equal(ans.replayOf, httpOriginal._id);
  assert.ok(ans.eventId && ans.eventId !== rep.body.eventId && ans.eventId !== httpOriginal._id, JSON.stringify(ans));
  assert.ok(ans.skippedHeaders.includes('authorization'), JSON.stringify(ans));
  const viaCli = await eventById(ans.eventId);
  assertReplayOf(viaCli, httpOriginal);
  assert.ok(!headerNames(viaCli).includes('authorization'), JSON.stringify(viaCli.request?.headers));

  const cliText = await runCli(['replay', runId, httpOriginal._id], alice.token);
  assert.equal(cliText.code, 0, `${cliText.out}${cliText.err}`);
  const newId = /새 이벤트 id: (\S+)/.exec(cliText.out)?.[1];
  assert.ok(newId && newId !== ans.eventId, cliText.out);
  assert.match(cliText.out, new RegExp(`replayOf: ${httpOriginal._id}`));
  assert.match(cliText.out, /제외한 헤더: .*authorization/);
  assertReplayOf(await eventById(newId), httpOriginal);

  // Every replayed request reached the Target without Authorization.
  const all = (await moduleRequests()).filter((x) => x.path === '/v1/categories');
  assert.equal(all.length, 3, JSON.stringify(all));
  for (const x of all) assert.equal(x.headers.authorization, undefined, JSON.stringify(x.headers));
});

t('AC-P2-8: a JSON-RPC call to the virtual ledger is replayable', async () => {
  if (startError) throw startError;
  const url = new URL('/v2/rpc', await exposeUrl('ledger', 7000)).toString();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'rp-1', method: 'account.get', params: { accountId: 'acc-1' } }),
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(res.headers.get('x-air-decision'), 'simulate');
  assert.equal(body.id, 'rp-1');

  const listed = await poll(async () => (await events({ service: 'ledger', kind: 'jsonrpc' }))
    .find((e) => !e.replayOf && !e.batchId && e.operationKey === 'account.get'), 30000, 'ledger jsonrpc event');
  const original = await eventById(listed._id);
  assert.equal(original.direction, 'ingress');

  const rep = await aliceApi(replayPath(original._id), { method: 'POST', body: {} });
  assert.equal(rep.status, 200, JSON.stringify(rep.body));
  assert.equal(rep.body.replayOf, original._id);
  assert.ok(Array.isArray(rep.body.skippedHeaders), JSON.stringify(rep.body));

  const fresh = await eventById(rep.body.eventId);
  assertReplayOf(fresh, original);
  assert.equal(fresh.decision, 'simulate');
  assert.equal(fresh.response?.status, 200, JSON.stringify(fresh.response));
});

t('AC-P2-8: a fleet-gw WebSocket client message is replayed to the Target over the open connection', async () => {
  if (startError) throw startError;
  const base = await exposeUrl('fleet-gw', 9000);
  const trip = await openWs(wsUrl(base, '/v1/trips/t-1'));
  try {
    trip.ws.send(JSON.stringify({ type: 'watchTrip', data: { requestId: 'rp-ws-1' } }));
    const atTarget = () => fleetMessages().filter((m) => m.type === 'watchTrip' && m.data?.requestId === 'rp-ws-1');
    await poll(() => atTarget().length === 1, 15000, 'watchTrip at fleet-gw');

    const listed = await poll(async () => (await events({ service: 'fleet-gw', kind: 'ws-message', op: WATCH_TRIP }))
      .find((e) => !e.replayOf && e.request?.wsDirection === 'client'), 30000, 'watchTrip ws-message event');
    const original = await eventById(listed._id);
    assert.ok(original.connectionId, 'connectionId');
    assert.ok(JSON.stringify(original.request).includes('rp-ws-1'), JSON.stringify(original.request));

    const rep = await aliceApi(replayPath(original._id), { method: 'POST', body: {} });
    assert.equal(rep.status, 200, JSON.stringify(rep.body));
    assert.equal(rep.body.replayOf, original._id);
    assert.deepEqual(rep.body.skippedHeaders, []);

    const fresh = await eventById(rep.body.eventId);
    assertReplayOf(fresh, original);
    assert.equal(fresh.request?.wsDirection, 'client');
    assert.equal(fresh.request?.wsMessage, 'watchTrip');
    assert.equal(fresh.connectionId, original.connectionId);

    // The frame took the client path to the Target over the same connection.
    await poll(() => atTarget().length === 2, 15000, 'replayed watchTrip at fleet-gw');
    assert.equal(trip.ws.readyState, WebSocket.OPEN, 'the client connection stays open');
  } finally {
    await closeWs(trip.ws);
  }
});

t('AC-P2-8: a stopped run answers 409 run-not-running', async () => {
  if (startError) throw startError;
  assert.ok(httpOriginal, 'the HTTP case recorded an event');
  const stop = await aliceApi(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
  assert.ok([200, 202].includes(stop.status), JSON.stringify(stop.body));
  await team.waitForStatus(aliceApi, runId, ['stopped'], 120000);

  const r = await aliceApi(replayPath(httpOriginal._id), { method: 'POST', body: {} });
  assert.equal(r.status, 409, JSON.stringify(r.body));
  assert.equal(r.body.code, 'run-not-running', JSON.stringify(r.body));
  const cli = await runCli(['replay', runId, httpOriginal._id], alice.token);
  assert.equal(cli.code, 1, `${cli.out}${cli.err}`);
  assert.match(cli.err, /\[run-not-running\]/);
});
