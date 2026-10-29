// E2E for AC-P1-7 (trace waterfall data, docs/m3-contracts.md §S2) and AC-P1-6 (WS injection, §S19 + §X8).
// AC-P1-7: examples/golden-store/trace-chain.yaml (web-a -> web-b -> store-api, the web-client fixture forwards
// x-air-trace-id) — one request through web-a yields one trace whose spans form a single chain over three levels.
// AC-P1-6: a WebSocket client on fleet-gw /v1/trips/t-1 (through expose) receives an etaUpdated frame injected through
// POST /api/sim/runs/:runId/services/fleet-gw/ws/:connectionId/inject.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { E2E, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SEP = ' › ';

let stack;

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

async function startRun(config) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body.runId;
}

async function stopRun(runId) {
  await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});
}

async function events(runId, query) {
  const r = await stack.api(`/api/sim/runs/${runId}/events?limit=500&${new URLSearchParams(query)}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.items || [];
}

function wsUrl(httpUrl, path) {
  const u = new URL(path, httpUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  return u.toString();
}

/** Opens a WebSocket client that records every received frame and the close event. */
function openWs(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const state = { ws, received: [], closed: null };
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(String(data)); } catch { msg = { raw: String(data) }; }
      state.received.push({ at: Date.now(), msg });
    });
    ws.on('close', (code, reason) => { state.closed = { code, reason: String(reason) }; });
    ws.once('open', () => resolve(state));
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

/**
 * fleet-gw 1.8.0 (S = Fleet Dispatch Realtime API 1.0.0) against T = 2.0.0, exposed on 9000, without triggers:
 * etaUpdated (added in 2.0.0) only reaches the client when it is injected.
 */
function fleetConfig() {
  return {
    apiVersion: 'airsim/v1',
    name: 'fleet-ws-inject',
    protocols: [{ ref: 'Fleet Dispatch Realtime API', version: '2.0.0' }],
    compat: [{
      serverName: 'fleet-gw',
      releaseRange: '>=1.0.0 <2.0.0',
      protocol: 'Fleet Dispatch Realtime API',
      protocolVersion: '1.0.0',
    }],
    services: [{
      id: 'fleet-gw',
      image: 'aircode/fleet-gw:1.8.0',
      serves: [{ protocol: 'Fleet Dispatch Realtime API', port: 9000 }],
      healthcheck: { http: { port: 9000, path: '/health' } },
      expose: [{ port: 9000 }],
    }],
  };
}

before(async () => {
  if (!E2E) return;
  stack = await startStack();
  for (const img of ['aircode/fleet-gw:1.8.0', 'aircode/store-web:5.0.0-rc.2', 'aircode/store-api:3.6.0']) {
    try { stack.docker(['image', 'inspect', img]); } catch {
      throw new Error(`Missing image ${img}. Run \`bash examples/golden-store/fixtures/build.sh\`.`);
    }
  }
});

after(async () => {
  if (stack) await stack.stop();
});

t('AC-P1-7: one request web-a -> web-b -> store-api yields one trace chain over three levels', async () => {
  const runId = await startRun(loadGolden('trace-chain', (config) => {
    for (const svc of config.services) if (svc.id === 'store-api') svc.image = 'aircode/store-api:3.6.0';
    return config;
  }));
  try {
    await stack.waitForStatus(runId, ['running']);

    // web-a /call -> web-b /call?path=/v2/categories -> store-api /v2/categories.
    const traceId = randomUUID();
    const inner = `/call?${new URLSearchParams({ method: 'GET', path: '/v2/categories' })}`;
    const u = new URL('/call', await stack.expose(runId, 'web-a', 3000));
    u.searchParams.set('method', 'GET');
    u.searchParams.set('path', inner);
    const res = await fetch(u, { headers: { 'x-air-trace-id': traceId } });
    const outer = await res.json();
    assert.equal(res.status, 200, JSON.stringify(outer));
    assert.equal(outer.status, 200, `web-a -> web-b: ${JSON.stringify(outer)}`);
    assert.equal(outer.body?.status, 200, `web-b -> store-api: ${JSON.stringify(outer.body)}`);

    // Events arrive through the ingest asynchronously: wait for the whole chain.
    let last;
    const trace = await poll(async () => {
      const r = await stack.api(`/api/sim/runs/${runId}/traces/${traceId}`);
      last = r;
      if (r.status !== 200) return null;
      const spans = r.body.spans || [];
      const hasStore = spans.some((s) => s.serviceId === 'store-api' && s.direction === 'ingress');
      return hasStore && spans.length >= 5 ? r.body : null;
    }, 30000, `trace ${traceId}`).catch((err) => {
      throw new Error(`${err.message}; last=${JSON.stringify(last?.body)}`);
    });

    const dump = JSON.stringify(trace.spans, null, 1);
    assert.equal(trace.traceId, traceId);
    assert.equal(trace.spans.length, 5, dump);
    for (const s of trace.spans) {
      for (const k of ['eventId', 'serviceId', 'direction', 'peer', 'operationKey', 'decision', 'status', 'ts', 'endTs',
        'durationMs', 'depth', 'parentEventId']) {
        assert.ok(k in s, `span field ${k}: ${JSON.stringify(s)}`);
      }
      assert.equal(s.status, 200, dump);
    }
    const byId = new Map(trace.spans.map((s) => [s.eventId, s]));
    const find = (serviceId, direction) => {
      const hits = trace.spans.filter((s) => s.serviceId === serviceId && s.direction === direction);
      assert.equal(hits.length, 1, `${serviceId} ${direction}: ${dump}`);
      return hits[0];
    };
    const aIn = find('web-a', 'ingress');
    const aOut = find('web-a', 'egress');
    const bIn = find('web-b', 'ingress');
    const bOut = find('web-b', 'egress');
    const sIn = find('store-api', 'ingress');

    // Peers of each hop.
    assert.deepEqual([aOut.peer?.from, aOut.peer?.to], ['web-a', 'web-b'], dump);
    assert.deepEqual([bIn.peer?.from, bIn.peer?.to], ['web-a', 'web-b'], dump);
    assert.deepEqual([bOut.peer?.from, bOut.peer?.to], ['web-b', 'store-api'], dump);
    assert.deepEqual([sIn.peer?.from, sIn.peer?.to], ['web-b', 'store-api'], dump);
    assert.equal(sIn.operationKey, 'GET /categories', dump);

    // One chain: a single root and parent links host -> web-a -> web-b -> store-api.
    const roots = trace.spans.filter((s) => s.parentEventId === null);
    assert.deepEqual(roots.map((s) => s.eventId), [aIn.eventId], dump);
    for (const s of trace.spans) if (s.parentEventId !== null) assert.ok(byId.has(s.parentEventId), dump);
    assert.equal(aOut.parentEventId, aIn.eventId, dump);
    assert.equal(bIn.parentEventId, aOut.eventId, dump);
    assert.equal(bOut.parentEventId, bIn.eventId, dump);
    assert.equal(sIn.parentEventId, bOut.eventId, dump);

    // Depth: three levels (0 web-a, 1 web-b, 2 store-api); a hop's egress shares the depth of its ingress.
    assert.deepEqual([aIn.depth, aOut.depth, bIn.depth, bOut.depth, sIn.depth], [0, 1, 1, 2, 2], dump);
    assert.equal(new Set(trace.spans.map((s) => s.depth)).size, 3, dump);

    // Timing nests: each child starts no earlier than its parent (2 s skew allowance across containers).
    for (const s of trace.spans) {
      assert.ok(typeof s.durationMs === 'number' && s.durationMs >= 0, dump);
      if (s.parentEventId) assert.ok(Date.parse(s.ts) >= Date.parse(byId.get(s.parentEventId).ts) - 2000, dump);
    }
    assert.ok(aIn.durationMs >= sIn.durationMs, dump);

    // Unknown trace ids answer 404.
    const missing = await stack.api(`/api/sim/runs/${runId}/traces/${randomUUID()}`);
    assert.equal(missing.status, 404, JSON.stringify(missing.body));
  } finally {
    await stopRun(runId);
  }
});

t('AC-P1-6: etaUpdated injected into an open fleet-gw WS connection reaches the client', async () => {
  const runId = await startRun(fleetConfig());
  try {
    await stack.waitForStatus(runId, ['running']);
    const fleet = await openWs(wsUrl(await stack.expose(runId, 'fleet-gw', 9000), '/v1/trips/t-1'));
    try {
      // The connection works end-to-end before the injection.
      fleet.ws.send(JSON.stringify({ type: 'watchTrip', data: { requestId: 'r-1' } }));
      await poll(() => fleet.received.some((r) => r.msg?.type === 'tripSnapshot'), 10000, 'tripSnapshot');
      assert.ok(!fleet.received.some((r) => r.msg?.type === 'etaUpdated'), 'no etaUpdated before the injection');

      // connectionId = the open ws-connection event id.
      const open = await poll(async () => {
        const items = await events(runId, { kind: 'ws-connection', phase: 'open', service: 'fleet-gw' });
        return items.find((e) => String(e.request?.path || '').includes('/trips/t-1'));
      }, 20000, 'open ws-connection event');
      const connectionId = String(open._id ?? open.eventId);
      assert.equal(open.connectionId ?? connectionId, connectionId);

      const payload = { tripId: randomUUID(), target: 'pickup', etaSec: 4242, ts: new Date().toISOString() };
      const mark = Date.now();
      const r = await stack.api(`/api/sim/runs/${runId}/services/fleet-gw/ws/${connectionId}/inject`, {
        method: 'POST',
        body: { message: `/trips/{tripId}${SEP}etaUpdated`, payload },
      });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.ok(typeof r.body.eventId === 'string' && r.body.eventId, JSON.stringify(r.body));

      const got = await poll(() => fleet.received.find((x) => x.msg?.type === 'etaUpdated' && x.at >= mark), 10000,
        'injected etaUpdated at the client');
      assert.deepEqual(got.msg.data, payload);
      assert.equal(fleet.closed, null);
      assert.equal(fleet.received.filter((x) => x.msg?.type === 'etaUpdated').length, 1);

      // The injected frame is recorded as a ws-message event of the connection.
      const ev = await poll(async () => {
        const items = await events(runId, { kind: 'ws-message', connectionId });
        return items.find((e) => String(e._id) === r.body.eventId);
      }, 20000, 'injected ws-message event');
      assert.equal(ev.decision, 'simulate', JSON.stringify(ev));
      assert.equal(ev.decidedBy, 'override', JSON.stringify(ev));
      // The decision reason is stored as `decisionReason` (proxy capture.js applyDecision maps `reason` there).
      assert.equal(ev.decisionReason, 'injected', JSON.stringify(ev));
      assert.equal(ev.connectionId, connectionId, JSON.stringify(ev));
      assert.equal(ev.request?.wsDirection, 'server', JSON.stringify(ev));
      assert.equal(ev.operationKey, `/trips/{tripId}${SEP}etaUpdated`, JSON.stringify(ev));

      // A client-direction message cannot be injected; an unknown connection answers 404.
      const wrongDir = await stack.api(`/api/sim/runs/${runId}/services/fleet-gw/ws/${connectionId}/inject`, {
        method: 'POST',
        body: { message: `/trips/{tripId}${SEP}watchTrip` },
      });
      assert.equal(wrongDir.status, 400, JSON.stringify(wrongDir.body));
      assert.equal(wrongDir.body.code, 'message-not-server-direction', JSON.stringify(wrongDir.body));
      const unknown = await stack.api(`/api/sim/runs/${runId}/services/fleet-gw/ws/${randomUUID()}/inject`, {
        method: 'POST',
        body: { message: `/trips/{tripId}${SEP}etaUpdated` },
      });
      assert.equal(unknown.status, 404, JSON.stringify(unknown.body));
      assert.equal(unknown.body.code, 'connection-not-found', JSON.stringify(unknown.body));
      assert.equal(fleet.closed, null, 'rejected injections do not close the connection');
    } finally {
      await closeWs(fleet.ws);
    }
  } finally {
    await stopRun(runId);
  }
});
