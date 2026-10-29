// Full golden config (examples/golden-store/sim.yaml) through real containers:
// AC-1 (full topology), AC-28 (virtual ledger, JSON-RPC calls and batches), AC-12 (Fleet WS through the proxy),
// and the M1 store-web REST flow.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { E2E, REPO_ROOT, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SERVICES = ['store-api', 'store-db', 'fleet-gw', 'ledger', 'store-web'];
const TARGETS = ['store-api', 'store-db', 'fleet-gw', 'store-web'];
const SEP = ' › ';
const LEDGER_T = JSON.parse(readFileSync(
  join(REPO_ROOT, 'packages/protocol-server/test/fixtures/designer/wallet-ledger-rpc@2.0.0.json'), 'utf8',
));

let stack;
let runId;
let startError;

async function poll(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** Full golden config with fleet-gw:9000 and ledger:7000 exposed and a 1 s etaUpdated trigger. */
function goldenConfig() {
  return loadGolden('sim', (config) => {
    for (const svc of config.services) {
      if (svc.id === 'fleet-gw') {
        svc.expose = [{ port: 9000 }];
        svc.simulation.triggers = svc.simulation.triggers.map((tr) => (
          tr.message === `/trips/{tripId}${SEP}etaUpdated` ? { ...tr, interval: '1s' } : tr));
      }
      if (svc.id === 'ledger') svc.expose = [{ port: 7000 }];
    }
    return config;
  });
}

async function events(query) {
  const r = await stack.api(`/api/sim/runs/${runId}/events?limit=500&${new URLSearchParams(query)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.items || [];
}

const dockerPs = (...filters) => stack.docker([
  'ps', '--format', '{{.ID}} {{.Label "io.aircode.sim.role"}}', '--filter', `label=io.aircode.sim.run=${runId}`,
  ...filters.flatMap((f) => ['--filter', `label=${f}`]),
]).trim().split('\n').filter(Boolean).map((l) => { const [id, role] = l.split(' '); return { id, role }; });

const targetOf = (serviceId) => dockerPs(`io.aircode.sim.service=${serviceId}`, 'io.aircode.sim.role=target')[0]?.id;

function wsUrl(httpUrl, path) {
  const u = new URL(path, httpUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}

/** Opens a WebSocket client that records every received frame as { at, msg }. */
function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const received = [];
    const opened = Date.now();
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { msg = { raw: String(data) }; }
      received.push({ at: Date.now() - opened, msg });
    });
    ws.once('open', () => resolve({ ws, received, openedAt: Date.now() }));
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

before(async () => {
  if (!E2E) return;
  stack = await startStack();
  try {
    const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config: goldenConfig() } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    runId = r.body.runId;
    await stack.waitForStatus(runId, ['running'], 180000);
  } catch (err) {
    startError = err;
  }
});

after(async () => {
  if (stack && runId) await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});
  if (stack) await stack.stop();
});

t('AC-1 (full): running run, ready proxies, Targets for every non-virtual service, none for ledger', async () => {
  if (startError) throw startError;
  const run = (await stack.api(`/api/sim/runs/${runId}`)).body;
  assert.equal(run.status, 'running');
  const byId = new Map((run.services || []).map((s) => [s.serviceId, s]));
  for (const id of SERVICES) {
    const s = byId.get(id);
    assert.ok(s, `service ${id} in ${JSON.stringify([...byId.keys()])}`);
    assert.equal(s.proxy?.ready, true, `proxy of ${id} ready: ${JSON.stringify(s.proxy)}`);
  }
  for (const id of TARGETS) {
    const id2 = targetOf(id);
    assert.ok(id2, `Target container of ${id}`);
    assert.equal(stack.docker(['inspect', '-f', '{{.State.Running}}', id2]).trim(), 'true', `${id} Target running`);
  }
  const ledger = dockerPs('io.aircode.sim.service=ledger');
  assert.deepEqual(ledger.map((c) => c.role), ['proxy'], `ledger containers: ${JSON.stringify(ledger)}`);
});

t('AC-28: virtual ledger simulates every Wallet Ledger RPC 2.0.0 method, calls and batches', async () => {
  if (startError) throw startError;
  const p = (await stack.api(`/api/sim/runs/${runId}/services/ledger/plan`));
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const plan = p.body.plan?.protocols ? p.body.plan : p.body;
  const proto = plan.protocols.find((x) => x.name === 'Wallet Ledger RPC');
  assert.ok(proto, JSON.stringify(plan.protocols.map((x) => x.name)));
  assert.equal(proto.supported, null);
  assert.equal(proto.target?.version, '2.0.0');
  assert.deepEqual(proto.operations.map((op) => op.key).sort(), LEDGER_T.spec.methods.map((m) => m.name).sort());
  for (const op of proto.operations) {
    assert.equal(op.decision, 'simulate', `${op.key}: ${op.decision}`);
  }

  const url = new URL('/v2/rpc', await stack.expose(runId, 'ledger', 7000)).toString();
  const rpc = async (body) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, headers: res.headers, body: json };
  };

  // Single call -> synthesized result.
  const one = await rpc({ jsonrpc: '2.0', id: 'a1', method: 'account.get', params: { accountId: 'acc-1' } });
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.equal(one.headers.get('x-air-decision'), 'simulate');
  assert.equal(one.body.jsonrpc, '2.0');
  assert.equal(one.body.id, 'a1');
  assert.ok(one.body.result && typeof one.body.result === 'object', JSON.stringify(one.body));
  assert.equal(one.body.error, undefined);

  // Batch with a notification in the middle -> exactly 2 responses, in order.
  const batch = await rpc([
    { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'acc-1' } },
    {
      jsonrpc: '2.0',
      method: 'hold.create',
      params: {
        accountId: 'acc-1', amount: { amount: '10.00', currency: 'EUR' },
        expiresAt: new Date(Date.now() + 86400000).toISOString(), idempotencyKey: '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7',
      },
    },
    { jsonrpc: '2.0', id: 2, method: 'transfer.get', params: { transferId: 'tr-1' } },
  ]);
  assert.equal(batch.status, 200, JSON.stringify(batch.body));
  assert.ok(Array.isArray(batch.body), JSON.stringify(batch.body));
  assert.equal(batch.body.length, 2, JSON.stringify(batch.body));
  assert.deepEqual(batch.body.map((r) => r.id), [1, 2]);
  for (const r of batch.body) assert.ok(r.result && typeof r.result === 'object', JSON.stringify(r));

  // Empty batch -> a single Invalid Request error.
  const empty = await rpc([]);
  assert.equal(empty.status, 200, JSON.stringify(empty.body));
  assert.ok(!Array.isArray(empty.body), JSON.stringify(empty.body));
  assert.equal(empty.body.error?.code, -32600, JSON.stringify(empty.body));
  assert.equal(empty.body.id, null);

  // Events: one jsonrpc-batch container + 3 jsonrpc elements (batchId) with decision simulate.
  const batchEv = await poll(async () => {
    const list = await events({ service: 'ledger', kind: 'jsonrpc-batch' });
    return list.find((e) => e.decision !== 'reject' && e.response?.status === 200) || null;
  }, 30000, 'jsonrpc-batch event');
  assert.equal(batchEv.phase, 'complete');
  const elements = await poll(async () => {
    const list = (await events({ service: 'ledger', kind: 'jsonrpc' })).filter((e) => e.batchId === batchEv._id);
    return list.length >= 3 ? list : null;
  }, 30000, 'jsonrpc batch element events');
  assert.equal(elements.length, 3);
  assert.deepEqual(elements.map((e) => e.operationKey).sort(), ['account.get', 'hold.create', 'transfer.get']);
  for (const e of elements) {
    assert.equal(e.decision, 'simulate', `${e.operationKey}: ${e.decision}`);
    assert.equal(e.phase, 'complete');
  }
  const single = (await events({ service: 'ledger', kind: 'jsonrpc', op: 'account.get' })).filter((e) => !e.batchId);
  assert.ok(single.some((e) => e.decision === 'simulate'), 'single account.get event');

  // Layout marks ledger as virtual.
  const lay = await stack.api(`/api/sim/runs/${runId}/layout`);
  assert.equal(lay.status, 200, JSON.stringify(lay.body));
  const node = lay.body.topology.nodes.find((n) => n.serviceId === 'ledger');
  assert.ok(node, JSON.stringify(lay.body.topology.nodes));
  assert.equal(node.virtual, true);
  const card = lay.body.groups.flatMap((g) => g.cards).find((c) => c.serviceId === 'ledger');
  assert.ok(card, 'ledger card');
  assert.equal(card.virtual, true);
  const fleetNode = lay.body.topology.nodes.find((n) => n.serviceId === 'fleet-gw');
  assert.equal(fleetNode?.virtual, false);
});

t('AC-12: Fleet WS through the proxy (transform, triggers, synthesized channel, events)', async () => {
  if (startError) throw startError;
  const base = await stack.expose(runId, 'fleet-gw', 9000);
  const fleetTarget = targetOf('fleet-gw');
  assert.ok(fleetTarget, 'fleet-gw Target');
  const targetMessages = () => JSON.parse(stack.docker(['exec', fleetTarget, 'wget', '-qO-', 'http://127.0.0.1:9000/__messages']));

  // 1. Client sends a T-shaped locationUpdate; the S Target receives the S shape.
  const driver = await openWs(wsUrl(base, '/v1/driver'));
  const ts = new Date().toISOString();
  driver.ws.send(JSON.stringify({
    type: 'locationUpdate',
    data: { position: { lat: 52.52, lng: 13.405, accuracyM: 12.7 }, headingDeg: 90, speedKmh: 30, ts },
  }));
  const got = await poll(() => targetMessages().find((m) => m.channel === '/driver' && m.type === 'locationUpdate'),
    15000, 'locationUpdate at fleet-gw');
  assert.equal('headingDeg' in got.data, false, JSON.stringify(got));
  assert.equal(got.data.position.accuracyM, 13, JSON.stringify(got));
  assert.equal(got.data.position.lat, 52.52);
  assert.equal(got.data.ts, ts);
  // The connection is stored as phase 'open' while it lives (closed later replaces it, same _id).
  const opened = await poll(async () => {
    const list = await events({ service: 'fleet-gw', kind: 'ws-connection', op: '/driver' });
    return list.find((e) => e.phase === 'open') || null;
  }, 20000, 'open ws-connection /driver');
  await closeWs(driver.ws);
  const closed = await poll(async () => {
    const list = await events({ service: 'fleet-gw', kind: 'ws-connection', op: '/driver' });
    return list.find((e) => e._id === opened._id && e.phase === 'closed') || null;
  }, 30000, 'closed ws-connection /driver (same _id)');
  assert.equal(closed.ws?.closeCode, 1000, JSON.stringify(closed.ws));
  assert.ok(closed.ws.messagesIn >= 1, JSON.stringify(closed.ws));

  // 2. /v1/trips/t-1 + watchTrip -> tripSnapshot, driverLocation and etaUpdated (1 s interval trigger).
  const trip = await openWs(wsUrl(base, '/v1/trips/t-1'));
  trip.ws.send(JSON.stringify({ type: 'watchTrip', data: { requestId: 'r-1' } }));
  await sleep(3000);
  const names = trip.received.map((r) => r.msg?.type);
  assert.ok(names.includes('tripSnapshot'), `tripSnapshot in ${JSON.stringify(names)}`);
  assert.ok(names.includes('driverLocation'), `driverLocation in ${JSON.stringify(names)}`);
  const eta = trip.received.filter((r) => r.msg?.type === 'etaUpdated');
  assert.ok(eta.length >= 2, `etaUpdated x${eta.length} within 3 s: ${JSON.stringify(trip.received)}`);
  assert.ok(eta.every((r) => r.msg.data && typeof r.msg.data === 'object'), JSON.stringify(eta));
  await closeWs(trip.ws);

  // 3. /v1/notifications (added channel, synthesized) -> noticePublished on connect.
  const notes = await openWs(wsUrl(base, '/v1/notifications'));
  await poll(() => notes.received.find((r) => r.msg?.type === 'noticePublished'), 5000, 'noticePublished on connect');
  await closeWs(notes.ws);

  // 4. Stored events: ws-connection (open -> closed) and ws-message with transform lists.
  for (const [address, decision] of [['/driver', 'bypass'], ['/trips/{tripId}', 'bypass'], ['/notifications', 'simulate']]) {
    const conn = await poll(async () => {
      const list = await events({ service: 'fleet-gw', kind: 'ws-connection', op: address });
      return list.find((e) => e.phase === 'closed') || null;
    }, 30000, `closed ws-connection ${address}`);
    assert.equal(conn.decision, decision, `${address}: ${conn.decision}`);
    assert.equal(conn.request?.method, 'GET');
    assert.ok(conn.ws, `ws block on ${address}`);
    assert.ok(conn.ws.messagesIn + conn.ws.messagesOut >= 1, `${address} messages: ${JSON.stringify(conn.ws)}`);
  }

  const loc = await poll(async () => {
    const list = await events({ service: 'fleet-gw', kind: 'ws-message', op: `/driver${SEP}locationUpdate` });
    return list.find((e) => Array.isArray(e.transform) && e.transform.length) || null;
  }, 30000, 'locationUpdate ws-message event with transform');
  assert.equal(loc.phase, 'complete');
  assert.equal(loc.request?.wsDirection, 'client');
  assert.equal(loc.request?.wsMessage, 'locationUpdate');
  assert.ok(loc.connectionId, 'connectionId');
  assert.ok(loc.transform.some((x) => /headingDeg$/.test(x.path) && x.action === 'removed'), JSON.stringify(loc.transform));
  assert.ok(loc.transform.some((x) => /accuracyM$/.test(x.path) && x.action === 'coerced'), JSON.stringify(loc.transform));

  const msgs = await events({ service: 'fleet-gw', kind: 'ws-message' });
  const keys = new Set(msgs.map((e) => e.operationKey));
  for (const k of [`/trips/{tripId}${SEP}watchTrip`, `/trips/{tripId}${SEP}tripSnapshot`, `/trips/{tripId}${SEP}etaUpdated`,
    `/notifications${SEP}noticePublished`]) {
    assert.ok(keys.has(k), `ws-message ${k} in ${JSON.stringify([...keys])}`);
  }
  const etaEv = msgs.find((e) => e.operationKey === `/trips/{tripId}${SEP}etaUpdated`);
  assert.equal(etaEv.decision, 'simulate');
  assert.equal(etaEv.request?.wsDirection, 'server');
});

t('store-web REST flow still works (GET /v2/categories through /call -> bypass)', async () => {
  if (startError) throw startError;
  const r = await stack.call(runId, 'GET', '/v2/categories');
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.equal(r.headers['x-air-decision'], 'bypass');
  const ev = await poll(async () => {
    const list = await events({ service: 'store-api', direction: 'ingress', decision: 'bypass' });
    return list.find((e) => e.request?.path === '/v2/categories') || null;
  }, 30000, 'bypass event for /v2/categories');
  assert.equal(ev.response?.status, 200);
});
