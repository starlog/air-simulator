// AC-P1-12: live image swap of one service during a run (M3 §S6, §X7, PRD FR-1.12b).
// Full golden config (examples/golden-store/sim.yaml): store-api 3.4.1 (Online Store API 1.1.0 against T = 2.0.0)
// is swapped to 3.6.0 (S = 2.0.0) while a client keeps calling a bypass operation through store-web and a fleet-gw
// WebSocket connection stays open. A swap to a missing image changes nothing. The virtual ledger is swapped to the
// real aircode/ledger:1.1.0 module during JSON-RPC traffic from store-web: its proxy is recreated on the new service
// network and the calls reach the new Target (bypass).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { E2E, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SEP = ' › ';
const OLD_IMAGE = 'aircode/store-api:3.4.1';
const NEW_IMAGE = 'aircode/store-api:3.6.0';
const OTHER_TARGETS = ['store-db', 'fleet-gw', 'store-web'];
const PROXIES = ['store-api', 'store-db', 'fleet-gw', 'ledger', 'store-web'];
const LEDGER_IMAGE = 'aircode/ledger:1.1.0';

let stack;
let runId;
let startError;
let sse;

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

/** Minimal SSE collector: parses `event:`/`data:` frames from the run stream. */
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
          try { events.push({ name, data: JSON.parse(data) }); } catch { /* ignore */ }
        }
      }
    } catch { /* aborted */ }
  })();
  return { events, close: () => ac.abort() };
}

/**
 * Full golden config with fleet-gw:9000 exposed and a 1 s etaUpdated trigger. The run pins Wallet Ledger RPC 1.1.0
 * (the version aircode/ledger:1.1.0 serves, ledger.yaml compat rule) so the virtual -> real ledger swap ends with
 * every method bypassed.
 */
function goldenConfig() {
  return loadGolden('sim', (config) => {
    config.protocols = config.protocols.map((p) => (p.ref === 'Wallet Ledger RPC' ? { ...p, version: '1.1.0' } : p));
    config.compat = [...(config.compat || []), {
      serverName: 'ledger', releaseRange: '>=1.0.0 <2.0.0', protocol: 'Wallet Ledger RPC', protocolVersion: '1.1.0',
    }];
    for (const svc of config.services) {
      if (svc.id === 'store-api') svc.image = OLD_IMAGE; // ignore a STORE_API_IMAGE from the environment
      if (svc.id === 'fleet-gw') {
        svc.expose = [{ port: 9000 }];
        svc.simulation.triggers = svc.simulation.triggers.map((tr) => (
          tr.message === `/trips/{tripId}${SEP}etaUpdated` ? { ...tr, interval: '1s' } : tr));
      }
    }
    return config;
  });
}

/** Container ids of this run by `role:serviceId`. */
function containers() {
  const out = stack.docker([
    'ps', '--no-trunc', '--format', '{{.ID}} {{.Label "io.aircode.sim.role"}} {{.Label "io.aircode.sim.service"}}',
    '--filter', `label=io.aircode.sim.run=${runId}`,
  ]).trim().split('\n').filter(Boolean);
  const map = {};
  for (const line of out) {
    const [id, role, service] = line.split(' ');
    map[`${role}:${service}`] = id;
  }
  return map;
}

async function getRun() {
  const r = await stack.api(`/api/sim/runs/${runId}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

const serviceOf = (run, id) => (run.services || []).find((s) => s.serviceId === id);

async function storePlan() {
  const p = await stack.api(`/api/sim/runs/${runId}/services/store-api/plan`);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const proto = (p.body.protocols || []).find((x) => x.name === 'Online Store API');
  assert.ok(proto, JSON.stringify((p.body.protocols || []).map((x) => x.name)));
  return { revision: p.body.revision, proto };
}

/** One bypass call through store-web -> store-api: { status, code, decision, retryAfter }. */
async function bypassCall() {
  const r = await stack.call(runId, 'GET', '/v2/categories');
  return {
    at: Date.now(),
    status: r.status,
    code: r.body?.code ?? null,
    decision: r.headers?.['x-air-decision'] ?? null,
    retryAfter: r.headers?.['retry-after'] ?? null,
    error: r.error ?? null,
  };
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

before(async () => {
  if (!E2E) return;
  stack = await startStack();
  try {
    const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config: goldenConfig() } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    runId = r.body.runId;
    sse = openSse(`${stack.adminUrl}/api/sim/runs/${runId}/stream`);
    await stack.waitForStatus(runId, ['running'], 180000);
  } catch (err) {
    startError = err;
  }
});

after(async () => {
  sse?.close();
  if (stack && runId) await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});
  if (stack) await stack.stop();
});

t('AC-P1-12: a swap to a missing image answers 404 image-not-found and changes nothing', async () => {
  if (startError) throw startError;
  const before = { containers: containers(), plan: await storePlan(), run: await getRun() };
  assert.ok(before.containers['target:store-api'], JSON.stringify(before.containers));
  const swapsBefore = (before.run.swaps || []).length;

  const missing = `aircode/store-api:0.0.0-missing-${randomBytes(4).toString('hex')}`;
  const r = await stack.api(`/api/sim/runs/${runId}/services/store-api/swap`, { method: 'POST', body: { image: missing } });
  assert.equal(r.status, 404, JSON.stringify(r.body));
  assert.equal(r.body.code, 'image-not-found', JSON.stringify(r.body));

  await sleep(1500);
  const after = { containers: containers(), plan: await storePlan(), run: await getRun() };
  assert.deepEqual(after.containers, before.containers, 'no container was replaced');
  assert.equal(after.plan.revision, before.plan.revision, 'plan revision unchanged');
  assert.equal((after.run.swaps || []).length, swapsBefore, 'no swaps history entry');
  assert.equal(after.run.status, 'running');
  const svc = serviceOf(after.run, 'store-api');
  assert.equal(svc.status, 'healthy', JSON.stringify(svc));
  assert.equal(svc.image?.ref, OLD_IMAGE, JSON.stringify(svc.image));
  assert.equal(svc.planRevision ?? before.plan.revision, before.plan.revision);
  assert.equal(sse.events.filter((e) => e.name === 'swap').length, 0, 'no SSE swap event');
  const call = await bypassCall();
  assert.equal(call.status, 200, JSON.stringify(call));
  assert.equal(call.decision, 'bypass', JSON.stringify(call));
});

t('AC-P1-12: store-api 3.4.1 -> 3.6.0 during traffic (503 swapping, revision +1, all bypass, WS stays open)', async () => {
  if (startError) throw startError;
  const before = { containers: containers(), plan: await storePlan(), run: await getRun() };
  const oldTarget = before.containers['target:store-api'];
  assert.ok(oldTarget, JSON.stringify(before.containers));
  assert.equal(serviceOf(before.run, 'store-api')?.image?.ref, OLD_IMAGE);
  // Sanity: with S = 1.1.0 not every operation is bypassed.
  assert.ok(before.plan.proto.operations.some((op) => op.decision !== 'bypass'),
    `3.4.1 already bypasses everything: ${JSON.stringify(before.plan.proto.operations.map((op) => [op.key, op.decision]))}`);
  const first = await bypassCall();
  assert.equal(first.status, 200, JSON.stringify(first));
  assert.equal(first.decision, 'bypass', JSON.stringify(first));

  // An open fleet-gw WebSocket connection (1 s etaUpdated trigger).
  const fleet = await openWs(wsUrl(await stack.expose(runId, 'fleet-gw', 9000), '/v1/trips/t-1'));
  try {
    fleet.ws.send(JSON.stringify({ type: 'watchTrip', data: { requestId: 'r-before' } }));
    await poll(() => fleet.received.some((r) => r.msg?.type === 'tripSnapshot'), 10000, 'tripSnapshot before the swap');

    // Client traffic: back-to-back bypass calls until the swap has finished.
    let swapFinished = false;
    const calls = [];
    const traffic = (async () => {
      while (!swapFinished) {
        try {
          calls.push(await bypassCall());
        } catch (err) {
          calls.push({ at: Date.now(), status: null, error: err.message });
          await sleep(50);
        }
      }
    })();
    await sleep(300);

    const r = await stack.api(`/api/sim/runs/${runId}/services/store-api/swap`, { method: 'POST', body: { image: NEW_IMAGE } });
    let record;
    try {
      assert.equal(r.status, 202, JSON.stringify(r.body));
      assert.ok(typeof r.body.swapId === 'string' && r.body.swapId, JSON.stringify(r.body));
      record = await poll(async () => {
        const run = await getRun();
        const rec = (run.swaps || []).find((s) => s.swapId === r.body.swapId);
        return rec && rec.status !== 'running' ? rec : null;
      }, 180000, 'swap finished');
    } finally {
      swapFinished = true;
      await traffic;
    }
    const swapId = r.body.swapId;
    const doneAt = Date.now();

    // History entry.
    assert.equal(record.status, 'done', JSON.stringify(record));
    assert.equal(record.serviceId, 'store-api');
    assert.equal(record.from?.image, OLD_IMAGE, JSON.stringify(record.from));
    assert.equal(record.to?.image, NEW_IMAGE, JSON.stringify(record.to));
    assert.equal(record.from?.planRevision, before.plan.revision, JSON.stringify(record.from));
    assert.equal(record.to?.planRevision, before.plan.revision + 1, JSON.stringify(record.to));
    assert.ok(record.startedAt && record.finishedAt, JSON.stringify(record));
    assert.equal(record.error, undefined, JSON.stringify(record.error));

    // SSE: swap running -> done, plan.updated with the new revision.
    const swapEvents = await poll(() => {
      const list = sse.events.filter((e) => e.name === 'swap' && e.data.swapId === swapId);
      return list.some((e) => e.data.status === 'done') ? list : null;
    }, 10000, 'SSE swap done');
    assert.deepEqual(swapEvents.map((e) => e.data.status), ['running', 'done'], JSON.stringify(swapEvents));
    assert.ok(swapEvents.every((e) => e.data.serviceId === 'store-api'), JSON.stringify(swapEvents));
    await poll(() => sse.events.some((e) => e.name === 'plan.updated' && e.data.serviceId === 'store-api'
      && e.data.revision === before.plan.revision + 1), 10000, 'SSE plan.updated');

    // Traffic during the switch: only 200 bypass or 503 swapping (Retry-After), and at least one 503.
    const unexpected = calls.filter((c) => !(c.status === 200 && c.decision === 'bypass')
      && !(c.status === 503 && c.code === 'swapping'));
    assert.deepEqual(unexpected, [], `unexpected responses during the swap (${calls.length} calls)`);
    const swapping = calls.filter((c) => c.status === 503);
    assert.ok(swapping.length >= 1, `no 503 swapping among ${calls.length} calls`);
    assert.ok(swapping.every((c) => c.retryAfter !== null), JSON.stringify(swapping.slice(0, 3)));
    assert.ok(calls.some((c) => c.status === 200 && c.at < swapping[0].at), 'bypass calls before the switch');

    // None after: every call after the swap finished reaches the new Target.
    const afterCalls = [];
    for (let i = 0; i < 20; i += 1) afterCalls.push(await bypassCall());
    for (const c of afterCalls) {
      assert.equal(c.status, 200, JSON.stringify(c));
      assert.equal(c.decision, 'bypass', JSON.stringify(c));
    }

    // Plan revision +1 and every Online Store API operation bypassed (S = T = 2.0.0).
    const plan = await storePlan();
    assert.equal(plan.revision, before.plan.revision + 1);
    assert.equal(plan.proto.supported?.version, '2.0.0', JSON.stringify(plan.proto.supported));
    assert.ok(plan.proto.operations.length > 0);
    const notBypass = plan.proto.operations.filter((op) => op.decision !== 'bypass').map((op) => `${op.key}=${op.decision}`);
    assert.deepEqual(notBypass, [], 'every Online Store API operation is bypassed');

    // Containers: a new store-api Target on 3.6.0; every other container (proxies included) unchanged.
    const now = containers();
    const newTarget = now['target:store-api'];
    assert.ok(newTarget, JSON.stringify(now));
    assert.notEqual(newTarget, oldTarget, 'store-api Target replaced');
    // Targets are pinned to the image id (§E), so compare ids.
    const newImageId = stack.docker(['image', 'inspect', '-f', '{{.Id}}', NEW_IMAGE]).trim();
    assert.equal(stack.docker(['inspect', '-f', '{{.Image}}', newTarget]).trim(), newImageId);
    assert.equal(record.to?.imageId, newImageId, JSON.stringify(record.to));
    assert.equal(stack.docker(['inspect', '-f', '{{.State.Running}}', newTarget]).trim(), 'true');
    for (const id of OTHER_TARGETS) {
      assert.equal(now[`target:${id}`], before.containers[`target:${id}`], `${id} Target unchanged`);
    }
    for (const id of PROXIES) {
      assert.ok(before.containers[`proxy:${id}`], `proxy of ${id}`);
      assert.equal(now[`proxy:${id}`], before.containers[`proxy:${id}`], `${id} proxy unchanged`);
    }

    // Service record and run status.
    const run = await getRun();
    assert.equal(run.status, 'running');
    const svc = serviceOf(run, 'store-api');
    assert.equal(svc.status, 'healthy', JSON.stringify(svc));
    assert.equal(svc.image?.ref, NEW_IMAGE, JSON.stringify(svc.image));
    assert.equal(svc.planRevision, before.plan.revision + 1);
    for (const id of OTHER_TARGETS) assert.equal(serviceOf(run, id)?.status, 'healthy', id);

    // The fleet-gw WebSocket connection stayed open and keeps working.
    assert.equal(fleet.closed, null, `fleet-gw WS closed: ${JSON.stringify(fleet.closed)}`);
    assert.equal(fleet.ws.readyState, WebSocket.OPEN);
    await poll(() => fleet.received.some((x) => x.msg?.type === 'etaUpdated' && x.at > doneAt), 10000,
      'etaUpdated after the swap');
    const mark = Date.now();
    fleet.ws.send(JSON.stringify({ type: 'watchTrip', data: { requestId: 'r-after' } }));
    await poll(() => fleet.received.some((x) => x.msg?.type === 'tripSnapshot' && x.at >= mark), 10000,
      'tripSnapshot after the swap');
    assert.equal(fleet.closed, null);
  } finally {
    await closeWs(fleet.ws);
  }
});

// ── virtual -> real ─────────────────────────────────────────────────────────

/** Env of a container as an object. */
function containerEnv(id) {
  const list = JSON.parse(stack.docker(['inspect', '-f', '{{json .Config.Env}}', id]));
  return Object.fromEntries(list.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
}

/** Named volumes mounted by a container. */
function containerVolumes(id) {
  return JSON.parse(stack.docker(['inspect', '-f', '{{json .Mounts}}', id]))
    .filter((m) => m.Type === 'volume').map((m) => `${m.Name}:${m.Destination}`).sort();
}

/** GETs a stub debug route from inside a container (the route is not part of the protocol). */
function stubGet(containerId, port, path) {
  const script = `fetch('http://127.0.0.1:${port}${path}').then((r) => r.text()).then((t) => process.stdout.write(t))`;
  return JSON.parse(stack.docker(['exec', containerId, 'node', '-e', script]));
}

let webUrl;
/** One JSON-RPC `system.ping` call store-web -> ledger:7000/rpc: { status, decision, rpcError, hasResult, error }. */
async function ledgerCall(id) {
  webUrl ??= await stack.expose(runId, 'store-web', 3000);
  const u = new URL('/call', webUrl);
  u.searchParams.set('method', 'POST');
  u.searchParams.set('base', 'http://ledger:7000');
  u.searchParams.set('path', '/rpc');
  u.searchParams.set('body', JSON.stringify({ jsonrpc: '2.0', id, method: 'system.ping' }));
  const r = await (await fetch(u)).json();
  return {
    at: Date.now(),
    id,
    status: r.status ?? null,
    decision: r.headers?.['x-air-decision'] ?? null,
    rpcError: r.body?.error?.code ?? null,
    hasResult: !!r.body && typeof r.body === 'object' && 'result' in r.body,
    error: r.error ?? null,
  };
}

const isSimulated = (c) => c.status === 200 && c.decision === 'simulate' && c.hasResult;
const isBypassed = (c) => c.status === 200 && c.decision === 'bypass' && c.hasResult;
const isSwapping = (c) => c.rpcError === -32050;

t('virtual -> real: ledger swapped to aircode/ledger:1.1.0 during JSON-RPC traffic; the recreated proxy serves the new Target', async () => {
  if (startError) throw startError;
  try { stack.docker(['image', 'inspect', LEDGER_IMAGE]); } catch {
    throw new Error(`Missing image ${LEDGER_IMAGE}. Run \`bash examples/golden-store/fixtures/build.sh\`.`);
  }
  const before = { containers: containers(), run: await getRun() };
  assert.equal(serviceOf(before.run, 'ledger')?.virtual, true, JSON.stringify(serviceOf(before.run, 'ledger')));
  assert.equal(before.containers['target:ledger'], undefined, 'a virtual service has no Target');
  const oldProxy = before.containers['proxy:ledger'];
  assert.ok(oldProxy, JSON.stringify(before.containers));
  const oldEnv = containerEnv(oldProxy);
  assert.equal(JSON.parse(oldEnv.AIRSIM_SUBNETS).svc, undefined, 'the virtual proxy has no svc subnet');
  const oldVolumes = containerVolumes(oldProxy);
  assert.ok(oldVolumes.some((v) => v.endsWith(':/spool')), JSON.stringify(oldVolumes));

  // The virtual ledger simulates.
  let seq = 0;
  const first = await ledgerCall(++seq);
  assert.ok(isSimulated(first), JSON.stringify(first));

  // JSON-RPC traffic until the swap has finished.
  let swapFinished = false;
  const calls = [];
  const traffic = (async () => {
    while (!swapFinished) {
      try {
        calls.push(await ledgerCall(++seq));
      } catch (err) {
        calls.push({ at: Date.now(), status: null, error: err.message });
      }
      await sleep(50);
    }
  })();
  await sleep(300);

  const r = await stack.api(`/api/sim/runs/${runId}/services/ledger/swap`, { method: 'POST', body: { image: LEDGER_IMAGE } });
  let record;
  try {
    assert.equal(r.status, 202, JSON.stringify(r.body));
    record = await poll(async () => {
      const run = await getRun();
      const rec = (run.swaps || []).find((s) => s.swapId === r.body.swapId);
      return rec && rec.status !== 'running' ? rec : null;
    }, 180000, 'ledger swap finished');
  } finally {
    swapFinished = true;
    await traffic;
  }
  const swapId = r.body.swapId;
  assert.equal(record.status, 'done', JSON.stringify(record));
  assert.equal(record.serviceId, 'ledger');
  assert.equal(record.from?.virtual, true, JSON.stringify(record.from));
  assert.equal(record.to?.virtual, false, JSON.stringify(record.to));
  assert.equal(record.to?.image, LEDGER_IMAGE, JSON.stringify(record.to));

  // Traffic: simulated before the switch; during it only simulate / swapping / bypass answers or short errors
  // while the proxy is recreated.
  assert.ok(calls.length > 0 && isSimulated(calls[0]), JSON.stringify(calls.slice(0, 3)));
  const odd = calls.filter((c) => !isSimulated(c) && !isBypassed(c) && !isSwapping(c) && c.status === 200);
  assert.deepEqual(odd, [], `unexpected 200 answers during the swap (${calls.length} calls)`);

  // The ledger proxy was recreated with the svc subnet; same spool volume, same ingest token.
  const now = containers();
  const newProxy = now['proxy:ledger'];
  assert.ok(newProxy && newProxy !== oldProxy, JSON.stringify(now));
  const netName = `airsim_${runId}_svc_ledger`;
  const subnet = stack.docker(['network', 'inspect', '-f', '{{(index .IPAM.Config 0).Subnet}}', netName]).trim();
  const newEnv = containerEnv(newProxy);
  assert.equal(JSON.parse(newEnv.AIRSIM_SUBNETS).svc, subnet, newEnv.AIRSIM_SUBNETS);
  assert.equal(newEnv.AIRSIM_TOKEN, oldEnv.AIRSIM_TOKEN, 'ingest token kept');
  assert.deepEqual(containerVolumes(newProxy), oldVolumes);
  const nets = JSON.parse(stack.docker(['inspect', '-f', '{{json .NetworkSettings.Networks}}', newProxy]));
  assert.ok(nets[netName], `new proxy on ${netName}: ${Object.keys(nets).join(', ')}`);

  // A new running Target on the ledger image id.
  const target = now['target:ledger'];
  assert.ok(target, JSON.stringify(now));
  const imageId = stack.docker(['image', 'inspect', '-f', '{{.Id}}', LEDGER_IMAGE]).trim();
  assert.equal(stack.docker(['inspect', '-f', '{{.Image}}', target]).trim(), imageId);
  assert.equal(stack.docker(['inspect', '-f', '{{.State.Running}}', target]).trim(), 'true');

  // After the swap: JSON-RPC calls through store-web are bypassed to the new Target (it may still be starting:
  // the ledger has no healthcheck, so wait for the first answer).
  await poll(async () => isBypassed(await ledgerCall(++seq)), 20000, 'first bypassed ledger call');
  const afterIds = [];
  for (let i = 0; i < 10; i += 1) {
    const c = await ledgerCall(++seq);
    assert.ok(isBypassed(c), JSON.stringify(c));
    afterIds.push(c.id);
  }
  const received = stubGet(target, 7000, '/__requests')
    .filter((q) => q.method === 'POST' && q.path === '/rpc' && q.body?.method === 'system.ping').map((q) => q.body.id);
  for (const id of afterIds) assert.ok(received.includes(id), `Target received call ${id}: ${JSON.stringify(received)}`);

  // Plan: Wallet Ledger RPC served by the module (S = T = 1.1.0), system.ping bypassed.
  const p = await stack.api(`/api/sim/runs/${runId}/services/ledger/plan`);
  assert.equal(p.status, 200, JSON.stringify(p.body));
  const proto = (p.body.protocols || []).find((x) => x.name === 'Wallet Ledger RPC');
  assert.equal(proto?.supported?.version, '1.1.0', JSON.stringify(proto?.supported));
  assert.equal(proto.operations.find((op) => op.key === 'system.ping')?.decision, 'bypass',
    JSON.stringify(proto.operations.map((op) => [op.key, op.decision])));

  // SSE + service record; every other proxy is unchanged.
  const swapEvents = await poll(() => {
    const list = sse.events.filter((e) => e.name === 'swap' && e.data.swapId === swapId);
    return list.some((e) => e.data.status === 'done') ? list : null;
  }, 10000, 'SSE ledger swap done');
  assert.deepEqual(swapEvents.map((e) => e.data.status), ['running', 'done']);
  const run = await getRun();
  assert.equal(run.status, 'running');
  const svc = serviceOf(run, 'ledger');
  assert.equal(svc.status, 'healthy', JSON.stringify(svc));
  assert.notEqual(svc.virtual, true);
  assert.equal(svc.image?.ref, LEDGER_IMAGE, JSON.stringify(svc.image));
  for (const id of PROXIES.filter((x) => x !== 'ledger')) {
    assert.equal(now[`proxy:${id}`], before.containers[`proxy:${id}`], `${id} proxy unchanged`);
  }
});
