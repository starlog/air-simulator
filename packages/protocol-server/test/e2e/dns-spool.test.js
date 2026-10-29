// AC-P1-4 (DNS stub, M3 §S5 + §X12) and AC-P1-8 (proxy disk spool, M3 §S5 + §X9) end to end.
//
// One stack with the server config `dnsStub: true` (SIM_DNS_STUB), a small proxy ring buffer (proxyRingSize 20)
// and 1 s heartbeats runs the golden REST config (examples/golden-store/sim-rest.yaml).
//
// AC-P1-4: a Target cannot resolve an external name (`wget https://example.com` fails, a `kind: 'dns'` egress
// event with `error.code = 'egress-blocked'` is stored) while the run's service names still resolve.
//
// AC-P1-8 scaling: the acceptance criterion pauses the ingest for 10 minutes. Here the outage lasts
// OUTAGE_MS (20 s): long enough to cross both spool triggers of §X9 (ring buffer full: 20 entries, and
// "ingest unreachable for more than 5 s"), short enough for CI. The traffic sent during the outage
// (CALLS requests, at least 2 events each on the store-web proxy) is several times the ring size, so without
// the spool events would be dropped (the M1 behaviour of AC-22). After resume every event identified by its
// trace id must be stored exactly once, the proxies report no drops, and the heartbeats carry spool stats.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { E2E, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RING_SIZE = 20;
const CALLS = 60;
const OUTAGE_MS = 20000;

let stack;
let runId;

async function waitFor(fn, timeoutMs, what) {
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

/** Pages through the event list API until exhausted. */
async function listAll(id, params = {}) {
  const items = [];
  let cursor;
  do {
    const qs = new URLSearchParams({ ...params, limit: '500' });
    if (cursor) qs.set('cursor', cursor);
    const r = await stack.api(`/api/sim/runs/${id}/events?${qs}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    items.push(...r.body.items);
    cursor = r.body.nextCursor;
  } while (cursor);
  return items;
}

function container(id, svc, role) {
  const out = stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${id}`,
    '--filter', `label=io.aircode.sim.service=${svc}`, '--filter', `label=io.aircode.sim.role=${role}`]).trim();
  assert.ok(out, `no running ${role} container for ${svc}`);
  return out.split('\n')[0];
}

/** docker exec that never throws: { code, out }. */
function exec(cid, args) {
  try {
    return { code: 0, out: stack.docker(['exec', cid, ...args]) };
  } catch (err) {
    return { code: err.status ?? 1, out: `${err.stdout || ''}${err.stderr || ''}` };
  }
}

function proxyLogs(cid) {
  try {
    return stack.docker(['logs', '--tail', '40', cid]);
  } catch {
    return '';
  }
}

async function services(id) {
  const run = (await stack.api(`/api/sim/runs/${id}`)).body;
  return Object.fromEntries((run.services || []).map((s) => [s.serviceId, s]));
}

before(async () => {
  if (!E2E) return;
  stack = await startStack({ dnsStub: true, proxyRingSize: RING_SIZE, proxyHeartbeatMs: 1000 });
  const config = loadGolden('sim-rest', { services: { 'store-api': { image: 'aircode/store-api:3.4.1' } } });
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  runId = r.body.runId;
  await stack.waitForStatus(runId, ['running'], 180000);
});

after(async () => {
  if (!stack) return;
  await stack.resumeIngest().catch(() => {});
  if (runId) await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});
  await stack.stop();
});

t('AC-P1-4: with the DNS stub an external name is blocked and recorded, service names still resolve', async () => {
  const target = container(runId, 'store-api', 'target');
  const proxy = container(runId, 'store-api', 'proxy');

  // Wiring (§S5): the Target resolves through its own proxy's svc IP, the proxy runs the stub.
  const dns = JSON.parse(stack.docker(['inspect', '-f', '{{json .HostConfig.Dns}}', target]));
  assert.ok(Array.isArray(dns) && dns.length === 1, `target dns: ${JSON.stringify(dns)}`);
  const stubIp = dns[0];
  const proxyEnv = JSON.parse(stack.docker(['inspect', '-f', '{{json .Config.Env}}', proxy]));
  assert.ok(proxyEnv.includes('AIRSIM_DNS_STUB=1'), `proxy env: ${JSON.stringify(proxyEnv)}`);

  // External name: the download fails (NXDOMAIN from the stub, nothing leaves the sandbox).
  const wget = exec(target, ['wget', '-q', '-T', '3', '-O', '/dev/null', 'https://example.com']);
  assert.notEqual(wget.code, 0, `wget must fail: ${wget.out}`);

  // ... and a dns egress event with egress-blocked is stored for store-api.
  const ev = await waitFor(async () => {
    const items = await listAll(runId, { kind: 'dns' });
    return items.find((e) => e.serviceId === 'store-api' && e.peer?.to === 'example.com');
  }, 30000, 'dns event for example.com').catch((err) => {
    throw new Error(`${err.message}\nproxy log:\n${proxyLogs(proxy)}`);
  });
  assert.equal(ev.kind, 'dns');
  assert.equal(ev.direction, 'egress');
  assert.equal(ev.decision, 'reject');
  assert.equal(ev.peer.from, 'store-api');
  assert.equal(ev.error?.code, 'egress-blocked');

  // Service names still resolve, through Docker's resolver ...
  const lookup = (name) => exec(target, ['node', '-e',
    `require('dns').lookup(${JSON.stringify(name)}, { family: 4 }, (e, a) => { if (e) { console.error(e.code); process.exit(1); } console.log(a); })`]);
  for (const name of ['store-db', 'store-web']) {
    const r = lookup(name);
    assert.equal(r.code, 0, `lookup ${name}: ${r.out}`);
    assert.match(r.out.trim(), /^\d+\.\d+\.\d+\.\d+$/, `lookup ${name}: ${r.out}`);
  }
  // ... and when asked directly, the stub itself answers service names with the proxy svc IP.
  const direct = exec(target, ['nslookup', '-type=a', 'store-db', stubIp]);
  assert.equal(direct.code, 0, `nslookup store-db @${stubIp}: ${direct.out}`);
  assert.match(direct.out, new RegExp(`^Address:\\s*${stubIp.replaceAll('.', '\\.')}\\s*$`, 'm'),
    `stub answer for store-db should be ${stubIp}: ${direct.out}`);
  const blocked = exec(target, ['nslookup', '-type=a', 'example.com', stubIp]);
  assert.match(blocked.out, /NXDOMAIN|can't find|can't resolve/i, `stub answer for example.com: ${blocked.out}`);

  // A plain service call keeps working with the stub in place.
  const ok = await stack.call(runId, 'GET', '/v2/categories');
  assert.equal(ok.status, 200, JSON.stringify(ok));
});

t('AC-P1-8: an ingest outage beyond the ring size is spooled to disk and replayed exactly once', async () => {
  const webProxy = container(runId, 'store-web', 'proxy');
  const apiProxy = container(runId, 'store-api', 'proxy');

  // Spool on (§S5): heartbeats carry spool stats before the outage.
  const pre = await waitFor(async () => {
    const s = await services(runId);
    return s['store-web']?.proxy?.spool && s['store-api']?.proxy?.spool ? s : null;
  }, 30000, 'heartbeat spool stats');
  for (const id of ['store-web', 'store-api']) {
    const sp = pre[id].proxy.spool;
    assert.equal(typeof sp.bytes, 'number', `${id} spool: ${JSON.stringify(sp)}`);
    assert.equal(typeof sp.segments, 'number', `${id} spool: ${JSON.stringify(sp)}`);
  }
  const droppedBefore = Object.fromEntries(['store-web', 'store-api'].map((id) => [id, pre[id].proxy.dropped || 0]));

  const traces = Array.from({ length: CALLS }, () => randomUUID());
  const startedAt = Date.now();
  await stack.pauseIngest();
  let spoolListing = { web: '', api: '' };
  try {
    let served = 0;
    for (let i = 0; i < CALLS; i += 10) {
      const res = await Promise.all(traces.slice(i, i + 10).map((tr) => (
        stack.call(runId, 'GET', '/v2/categories', undefined, { 'x-air-trace-id': tr }))));
      served += res.filter((r) => r.status === 200).length;
    }
    assert.equal(served, CALLS, 'requests are served while the ingest is down');
    // Keep the ingest down past the 5 s outage trigger, then check the segments on the volume.
    const rest = OUTAGE_MS - (Date.now() - startedAt);
    if (rest > 0) await sleep(rest);
    spoolListing = {
      web: exec(webProxy, ['sh', '-c', 'ls -l /spool']).out,
      api: exec(apiProxy, ['sh', '-c', 'ls -l /spool']).out,
    };
  } finally {
    await stack.resumeIngest();
  }
  assert.match(spoolListing.web, /spool-\d+\.ndjson/, `store-web proxy /spool during the outage:\n${spoolListing.web}`);
  assert.match(spoolListing.api, /spool-\d+\.ndjson/, `store-api proxy /spool during the outage:\n${spoolListing.api}`);

  // Heartbeats after resume report the spool (non-empty until the replay finished, then drained).
  let maxSpoolBytes = 0;
  const want = new Set(traces);
  const count = (items) => {
    const m = new Map();
    for (const e of items) if (want.has(e.traceId)) m.set(e.traceId, (m.get(e.traceId) || 0) + 1);
    return m;
  };
  let egress = new Map();
  let ingress = new Map();
  await waitFor(async () => {
    const s = await services(runId);
    for (const id of ['store-web', 'store-api']) maxSpoolBytes = Math.max(maxSpoolBytes, s[id]?.proxy?.spool?.bytes || 0);
    egress = count(await listAll(runId, { service: 'store-web', direction: 'egress' }));
    ingress = count(await listAll(runId, { service: 'store-api', direction: 'ingress' }));
    return egress.size === CALLS && ingress.size === CALLS;
  }, 180000, 'every spooled event after resume').catch((err) => {
    throw new Error(`${err.message}: egress ${egress.size}/${CALLS}, ingress ${ingress.size}/${CALLS}\n`
      + `store-web proxy log:\n${proxyLogs(webProxy)}`);
  });

  // Exactly once: one store-web egress event and one store-api ingress event per call.
  for (const tr of traces) {
    assert.equal(egress.get(tr), 1, `store-web egress events for trace ${tr}`);
    assert.equal(ingress.get(tr), 1, `store-api ingress events for trace ${tr}`);
  }
  const all = await listAll(runId, {});
  const ids = all.map((e) => e.id ?? e._id);
  assert.equal(new Set(ids).size, ids.length, 'event ids are unique');

  // Spool drained, stats in heartbeats, nothing dropped.
  const final = await waitFor(async () => {
    const s = await services(runId);
    for (const id of ['store-web', 'store-api']) maxSpoolBytes = Math.max(maxSpoolBytes, s[id]?.proxy?.spool?.bytes || 0);
    const drained = ['store-web', 'store-api'].every((id) => s[id]?.proxy?.spool?.bytes === 0 && s[id]?.proxy?.spool?.segments === 0);
    return drained ? s : null;
  }, 60000, 'drained spool in heartbeats');
  assert.ok(maxSpoolBytes > 0, 'a heartbeat after resume reported the non-empty spool');
  for (const id of ['store-web', 'store-api']) {
    assert.equal((final[id].proxy.dropped || 0) - droppedBefore[id], 0, `${id} dropped events`);
  }
  const leftover = {
    web: exec(webProxy, ['sh', '-c', 'ls /spool']).out.trim(),
    api: exec(apiProxy, ['sh', '-c', 'ls /spool']).out.trim(),
  };
  assert.doesNotMatch(leftover.web + leftover.api, /spool-\d+\.ndjson/, `segments left after replay: ${JSON.stringify(leftover)}`);
});
