// E2E: dashboard layout document for the golden runs (FR-8.11..8.15) and restart status updates (AC-13 server side).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { E2E, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
let stack;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const HEALTH_BUDGET_MS = 90000;

/** Minimal SSE collector: parses `event:`/`data:` frames from the run stream, stamping arrival time. */
function openSse(url) {
  const events = [];
  const ac = new AbortController();
  (async () => {
    try {
      const res = await fetch(url, { signal: ac.signal });
      const dec = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += dec.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          let name = 'message';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) name = line.slice(6).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          try { events.push({ name, data: JSON.parse(data), at: Date.now() }); } catch { /* ignore */ }
        }
      }
    } catch { /* aborted */ }
  })();
  return { events, close: () => ac.abort() };
}

async function poll(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await sleep(300);
  }
  throw new Error(`timeout waiting for ${what}`);
}

const card = (layout, id) => layout.groups.flatMap((g) => g.cards).find((c) => c.serviceId === id);
const widgetTypes = (c) => c.tabs.flatMap((tab) => tab.widgets.map((w) => w.type));

before(async () => {
  if (E2E) stack = await startStack();
});

after(async () => {
  if (stack) await stack.stop();
});

t('golden sim run: layout groups, card tabs and topology edges', async () => {
  const config = loadGolden('sim');
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const runId = r.body.runId;
  try {
    await stack.waitForStatus(runId, ['running']);
    const res = await stack.api(`/api/sim/runs/${runId}/layout`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const layout = res.body;
    assert.equal(layout.runId, runId);
    assert.equal(layout.mode, 'cards');
    assert.ok(Array.isArray(layout.kpis) && layout.kpis.length > 0);

    assert.deepEqual(
      layout.groups.map((g) => g.id),
      ['commerce', 'Fleet Dispatch Realtime API', 'Wallet Ledger RPC', 'infra', 'clients'],
    );

    const api = card(layout, 'store-api');
    for (const w of ['statusCodes', 'topOperations', 'decisionDonut']) assert.ok(widgetTypes(api).includes(w), `store-api ${w}`);
    const gw = card(layout, 'fleet-gw');
    for (const w of ['wsConnections', 'wsRates', 'wsMessages']) assert.ok(widgetTypes(gw).includes(w), `fleet-gw ${w}`);
    const ledger = card(layout, 'ledger');
    for (const w of ['rpcMethods', 'rpcErrors']) assert.ok(widgetTypes(ledger).includes(w), `ledger ${w}`);
    assert.equal(ledger.virtual, true);
    assert.ok(widgetTypes(card(layout, 'store-db')).includes('tcpConnections'));
    const web = card(layout, 'store-web');
    for (const w of ['statusCodes', 'topPaths', 'egressTargets']) assert.ok(widgetTypes(web).includes(w), `store-web ${w}`);

    const edges = layout.topology.expectedEdges;
    assert.ok(edges.some((e) => e.from === 'store-web' && e.to === 'store-api'), JSON.stringify(edges));
    assert.ok(edges.some((e) => e.from === 'store-web' && e.to === 'fleet-gw'), JSON.stringify(edges));
    assert.ok(layout.topology.nodes.some((n) => n.serviceId === 'ledger' && n.virtual === true));
  } finally {
    await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST' }).catch(() => {});
  }
});

t('AC-13: crashing a restart:on-failure Target shows restarting then healthy, layout.updated and header status', async () => {
  const config = loadGolden('sim-rest', { services: { 'store-api': { restart: 'on-failure' } } });
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const runId = r.body.runId;
  const sse = openSse(`${stack.adminUrl}/api/sim/runs/${runId}/stream`);
  try {
    await stack.waitForStatus(runId, ['running']);
    const before = (await stack.api(`/api/sim/runs/${runId}/layout`)).body;
    assert.equal(card(before, 'store-api').header.status, 'healthy');
    const mark = sse.events.length;

    const target = stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
      '--filter', 'label=io.aircode.sim.service=store-api', '--filter', 'label=io.aircode.sim.role=target']).trim();
    assert.ok(target, 'store-api target container');
    const crashedAt = Date.now();
    // Self-crash: `docker kill` counts as a manual stop and skips the restart policy.
    stack.docker(['exec', target, 'wget', '-qO-', '--post-data=', 'http://127.0.0.1:8080/__crash']);

    const statusOf = (s) => (e) => e.name === 'service.status' && e.data.serviceId === 'store-api' && e.data.status === s;
    const dump = () => JSON.stringify(sse.events.slice(mark).filter((e) => /^(service|run)\.status|layout\.updated/.test(e.name)).map((e) => [e.name, e.data, e.at - crashedAt]));
    const restarting = await poll(() => sse.events.slice(mark).find(statusOf('restarting')), 15000, 'SSE restarting')
      .catch((e) => { throw new Error(`${e.message}; events=${dump()}`); });
    const healthy = await poll(() => sse.events.slice(mark).find((e) => statusOf('healthy')(e) && e.at >= restarting.at), HEALTH_BUDGET_MS, 'SSE healthy after restart');
    const restartingMs = restarting.at - crashedAt;
    assert.ok(restartingMs <= 5000, `restarting within 5 s (${restartingMs} ms)`);
    const healthyMs = healthy.at - crashedAt;
    console.log(`AC-13 timings: restarting after ${restartingMs} ms, healthy after ${healthyMs} ms`);
    assert.ok(healthyMs <= HEALTH_BUDGET_MS, `healthy within budget (${healthyMs} ms)`);

    const updated = await poll(() => sse.events.slice(mark).filter((e) => e.name === 'layout.updated'), 20000, 'layout.updated');
    assert.ok(updated.length >= 1);
    const maxRev = Math.max(...updated.map((e) => e.data.revision));
    assert.ok(maxRev > before.revision, `revision ${maxRev} > ${before.revision}`);

    const finalRun = (await stack.api(`/api/sim/runs/${runId}`)).body;
    const svc = finalRun.services.find((s) => (s.serviceId ?? s._id ?? s.id) === 'store-api');
    const after = await poll(async () => {
      const l = (await stack.api(`/api/sim/runs/${runId}/layout`)).body;
      return card(l, 'store-api').header.status === 'healthy' ? l : null;
    }, 20000, 'layout header healthy');
    assert.equal(card(after, 'store-api').header.status, svc.status);
    assert.ok(after.revision >= maxRev);
  } finally {
    sse.close();
    await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST' }).catch(() => {});
  }
});
