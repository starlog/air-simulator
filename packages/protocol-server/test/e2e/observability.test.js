import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { E2E, REPO_ROOT, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
let stack;
let tmp;
let runId;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 120000);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

async function startRun(config) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body.runId;
}

async function stopRun(id) {
  await stack.api(`/api/sim/runs/${id}/stop`, { method: 'POST', body: {} });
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

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(1000);
  }
  throw new Error(`timeout waiting for ${what}`);
}

const target = (id, svc) => stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${id}`,
  '--filter', `label=io.aircode.sim.service=${svc}`, '--filter', 'label=io.aircode.sim.role=target']).trim();

before(async () => {
  if (!E2E) return;
  tmp = mkdtempSync(join(tmpdir(), 'airsim-e2e-obs-'));
  stack = await startStack();
  runId = await startRun(loadGolden('sim-rest'));
  await stack.waitForStatus(runId, ['running']);
});

after(async () => {
  if (stack) {
    if (runId) await stopRun(runId);
    await stack.stop();
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

t('masking: Authorization is stored masked in egress and ingress, trace filter returns both', async () => {
  const r = await stack.call(runId, 'GET', '/v2/categories', undefined, { Authorization: 'Bearer secret-abcd' });
  assert.ok(r.status, JSON.stringify(r));
  const egress = await waitFor(async () => {
    const items = await listAll(runId, { service: 'store-web', direction: 'egress' });
    return items.find((e) => e.request?.headers?.authorization === 'Bearer ****abcd'
      || e.request?.headers?.Authorization === 'Bearer ****abcd');
  }, 60000, 'masked egress event');
  assert.ok(egress.traceId);
  // Since M3 the web-client fixture forwards the inbound x-air-trace-id, so the trace also holds the host ->
  // store-web ingress event of /call; the store-web -> store-api hop is its egress + ingress pair.
  const events = await waitFor(async () => {
    const items = (await listAll(runId, { trace: egress.traceId }))
      .filter((e) => (e.direction === 'egress' && e.serviceId === 'store-web') || (e.direction === 'ingress' && e.serviceId === 'store-api'));
    return items.length >= 2 ? items : null;
  }, 60000, 'trace events');
  assert.equal(events.length, 2, JSON.stringify(events.map((e) => [e.direction, e.serviceId])));
  assert.deepEqual(events.map((e) => e.direction).sort(), ['egress', 'ingress']);
  for (const e of events) {
    const h = e.request.headers;
    assert.equal(h.authorization ?? h.Authorization, 'Bearer ****abcd');
  }
  assert.ok(!JSON.stringify(events).includes('secret-abcd'));
});

t('expose: host request to store-web records a passthrough event from host with a body', async () => {
  const url = await stack.expose(runId, 'store-web', 3000);
  const res = await fetch(`${url.replace(/\/$/, '')}/`);
  assert.equal(res.status, 200);
  assert.ok((await res.text()).includes('store-web'));
  const ev = await waitFor(async () => {
    const items = await listAll(runId, { service: 'store-web', direction: 'ingress', peer: 'host' });
    return items.find((e) => e.kind === 'http' && e.decision === 'passthrough' && e.peer?.from === 'host');
  }, 60000, 'host passthrough event');
  const full = (await stack.api(`/api/sim/runs/${runId}/events/${ev.id ?? ev._id}`)).body;
  assert.equal(full.peer.from, 'host');
  assert.ok(full.response?.body !== undefined && full.response.body !== null, 'response body recorded');
});

t('tcp: store-api to store-db connection is recorded on both proxies and closed', async () => {
  const apiTarget = target(runId, 'store-api');
  assert.ok(apiTarget);
  try { stack.docker(['exec', apiTarget, 'sh', '-c', 'printf ping | nc -w 2 store-db 27017']); } catch { /* nc may exit non-zero on close */ }
  const closed = (svc, dir) => async () => {
    const items = await listAll(runId, { service: svc, direction: dir, kind: 'tcp' });
    // bytesIn = caller -> upstream. MongoDB sends nothing back for a 4-byte "ping", so bytesOut stays 0.
    const done = items.filter((e) => e.phase === 'closed' && e.tcp?.bytesIn > 0);
    return done.length ? done : null;
  };
  const eg = await waitFor(closed('store-api', 'egress'), 60000, 'store-api tcp egress closed');
  const ig = await waitFor(closed('store-db', 'ingress'), 60000, 'store-db tcp ingress closed');
  assert.equal(eg[0].kind, 'tcp');
  assert.equal(ig[0].kind, 'tcp');
  assert.ok(eg[0].tcp.bytesIn >= 4 && ig[0].tcp.bytesIn >= 4);
});

t('resilience: events sent during an ingest outage arrive exactly once and metrics match', async () => {
  // Warm-up call to learn the operation key. Wait for this call's own event (by trace id) so
  // that `before` cannot be counted before it lands.
  const warmTrace = `warm-${Date.now()}`;
  await stack.call(runId, 'GET', '/v2/categories', undefined, { 'x-air-trace-id': warmTrace });
  const warm = await waitFor(async () => {
    const items = await listAll(runId, { service: 'store-api', direction: 'ingress' });
    return items.find((e) => e.traceId === warmTrace);
  }, 60000, 'warm-up ingress event');
  const op = warm.operationKey;
  assert.ok(op);
  const countOp = async () => (await listAll(runId, { service: 'store-api', direction: 'ingress', op })).length;
  const before = await countOp();

  await stack.pauseIngest();
  let resumed = false;
  try {
    const started = Date.now();
    for (let i = 0; i < 100; i += 10) {
      await Promise.all(Array.from({ length: 10 }, () => stack.call(runId, 'GET', '/v2/categories')));
    }
    const wait = 60000 - (Date.now() - started);
    if (wait > 0) await sleep(wait);
    assert.equal(await countOp(), before, 'no new events while ingest is paused');
    await stack.resumeIngest();
    resumed = true;
  } finally {
    if (!resumed) await stack.resumeIngest();
  }

  await waitFor(async () => (await countOp()) >= before + 100, 60000, '100 buffered ingress events');
  await sleep(3000);
  const items = await listAll(runId, { service: 'store-api', direction: 'ingress', op });
  assert.equal(items.length, before + 100);
  const ids = items.map((e) => e.id ?? e._id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate events');

  const m = await stack.api(`/api/sim/runs/${runId}/metrics?step=1m&groupBy=service,operation,direction`);
  assert.equal(m.status, 200);
  const sum = m.body.series
    .filter((r) => r.group?.serviceId === 'store-api' && r.group?.operationKey === op && r.group?.direction === 'ingress')
    .reduce((a, r) => a + r.count, 0);
  assert.equal(sum, before + 100);
});

t('export: ndjson filters, HAR 1.2 with _air.decision, CLI export writes HAR', async () => {
  // Produce a simulated exchange first (payments is added in 2.0.0, so 3.4.1 simulates it).
  const sim = await stack.call(runId, 'POST', '/v2/orders/ord-1/payments', { method: 'card', token: 'tok_1' }, { 'Idempotency-Key': '6f1c2a3b-4d5e-4f60-8a71-92b3c4d5e6f7' });
  assert.ok(sim.status < 500, JSON.stringify(sim));
  await waitFor(async () => {
    const items = await listAll(runId, { service: 'store-api', direction: 'ingress', decision: 'simulate' });
    return items.length ? items : null;
  }, 60000, 'simulate event');
  const res = await fetch(`${stack.adminUrl}/api/sim/runs/${runId}/events/export?format=ndjson&service=store-api&decision=simulate`);
  assert.equal(res.status, 200);
  const lines = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.ok(lines.length > 0, 'simulate events exist');
  for (const e of lines) {
    assert.equal(e.serviceId, 'store-api');
    assert.equal(e.decision, 'simulate');
  }

  const harRes = await fetch(`${stack.adminUrl}/api/sim/runs/${runId}/events/export?format=har&service=store-api&decision=simulate`);
  const har = await harRes.json();
  assert.equal(har.log.version, '1.2');
  assert.ok(har.log.creator?.name);
  assert.ok(har.log.entries.length > 0);
  for (const en of har.log.entries) {
    assert.ok(en.request && en.response && en.startedDateTime !== undefined);
    assert.equal(en._air.decision, 'simulate');
  }

  const out = join(tmp, 'run.har');
  const cli = await runCli(['export', runId, '--format', 'har', '-o', out, '--server', stack.adminUrl,
    '--filter', 'service=store-api', '--filter', 'decision=simulate']);
  assert.equal(cli.code, 0, cli.out);
  const fileHar = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(fileHar.log.version, '1.2');
  assert.equal(fileHar.log.entries.length, har.log.entries.length);
});

t('egress routing: Host store-api and catalog reach different modules; duplicate tcp port fails validation', async () => {
  const config = loadGolden('sim-rest', (c) => {
    c.name = 'egress-routing';
    delete c.protocols;
    delete c.compat;
    delete c.conformance;
    c.services = [
      {
        id: 'store-api',
        image: 'aircode/store-api:3.4.1',
        serves: [{ protocol: 'http', port: 8080 }],
        healthcheck: { http: { port: 8080, path: '/health' } },
      },
      {
        id: 'catalog',
        image: 'aircode/store-api:3.4.1',
        serves: [{ protocol: 'http', port: 8080 }],
        healthcheck: { http: { port: 8080, path: '/health' } },
      },
      {
        id: 'store-web',
        image: 'aircode/store-web:5.0.0-rc.2',
        serves: [{ protocol: 'http', port: 3000 }],
        consumes: ['store-api', 'catalog'],
      },
    ];
    return c;
  });
  const id = await startRun(config);
  try {
    await stack.waitForStatus(id, ['running']);
    const web = target(id, 'store-web');
    assert.ok(web);
    const get = (host, n) => {
      for (let i = 0; i < n; i += 1) {
        // http passthrough forwards the path unchanged; the 3.4.1 stub serves /v1.
        stack.docker(['exec', web, 'wget', '-T', '5', '-q', '-O', '-', `http://${host}:8080/v1/categories`]);
      }
    };
    const seen = (svc) => {
      const out = stack.docker(['exec', target(id, svc), 'wget', '-T', '5', '-q', '-O', '-', 'http://127.0.0.1:8080/__requests']);
      return JSON.parse(out).filter((r) => r.path === '/v1/categories').length;
    };
    const apiBefore = seen('store-api');
    const catBefore = seen('catalog');
    get('store-api', 1);
    get('catalog', 3);
    assert.equal(seen('store-api') - apiBefore, 1);
    assert.equal(seen('catalog') - catBefore, 3);
  } finally {
    await stopRun(id);
  }

  const bad = loadGolden('sim-rest', (c) => {
    c.services = [
      { id: 'db-a', image: 'mongo:7', serves: [{ protocol: 'tcp', port: 27017 }] },
      { id: 'db-b', image: 'mongo:7', serves: [{ protocol: 'tcp', port: 27017 }] },
    ];
    delete c.conformance;
    return c;
  });
  const v = await stack.api('/api/sim/configs/validate', { method: 'POST', body: { config: bad } });
  assert.equal(v.body.ok, false, JSON.stringify(v.body));
  assert.ok(JSON.stringify(v.body.errors).includes('tcp port 27017'), JSON.stringify(v.body.errors));
  writeFileSync(join(tmp, 'bad.yaml'), YAML.stringify(bad));
});
