// M4 acceptance: Target replicas (AC-P2-1) and scenario load mode (AC-P2-9).
// docs/m4-contracts.md §S5/§X5 (replicas), §S2/§X4/§L (load). Docker + MongoDB; runs only with AIRSIM_E2E=1.
//
// AC-P2-1: examples/golden-store/replicas.yaml (store-api × 3 behind one proxy, restart: on-failure added):
// - three Target containers + one proxy, services doc replicas[] / docker.targetIds[], reservation × 3;
// - 30 sequential requests through the expose URL → 10 per replica (event target.replica);
// - one replica crashes itself (module-stub POST /__crash inside that container; `docker kill` would skip the
//   restart policy) while requests keep flowing → no failed request, service degraded then healthy again;
// - `airsim down <run>` leaves no labelled container, network or volume.
// AC-P2-9: `airsim scenario run <run> order-payment.yaml --load --concurrency 20 --duration 60s` → load report
// (iterations, per-step p50/p95/p99, error rate), load.progress frames while it runs, stored events ≈ 1 % of the
// requests while the metrics count every request; concurrency 51 → 400 load-invalid; stop works.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { E2E, REPO_ROOT, GOLDEN_DIR, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
const SCENARIO_FILE = resolve(GOLDEN_DIR, 'scenarios/order-payment.yaml');
const MiB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stack;
let tmpHome;

/** Minimal SSE collector: parses `event:`/`data:` frames from a run stream, stamping arrival time. */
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

function runCli(args, timeoutMs = 240000) {
  return new Promise((done) => {
    const p = spawn(process.execPath, [CLI, ...args], {
      cwd: REPO_ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, HOME: tmpHome, USERPROFILE: tmpHome, AIRSIM_SERVER: stack.adminUrl },
    });
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.on('close', (code) => { clearTimeout(timer); done({ code, out, err }); });
  });
}

async function startRun(config) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await stack.waitForStatus(r.body.runId, ['running'], 180000);
  return r.body.runId;
}

const stopRun = (runId) => stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});

const getRun = async (runId) => (await stack.api(`/api/sim/runs/${runId}`)).body;
const serviceOf = (run, id) => (run.services || []).find((s) => (s.serviceId ?? s._id ?? s.id) === id);

/** Containers of a run filtered by labels (`-a`: stopped ones too). */
function containers(runId, ...labels) {
  const out = stack.docker(['ps', '-a', '--format', '{{.ID}} {{.Names}}', '--filter', `label=io.aircode.sim.run=${runId}`,
    ...labels.flatMap((l) => ['--filter', `label=${l}`])]).trim();
  return out ? out.split('\n').map((line) => { const [id, name] = line.split(' '); return { id, name }; }) : [];
}

function labelled(runId) {
  const filter = ['--filter', `label=io.aircode.sim.run=${runId}`];
  return {
    containers: stack.docker(['ps', '-aq', ...filter]).trim(),
    networks: stack.docker(['network', 'ls', '-q', ...filter]).trim(),
    volumes: stack.docker(['volume', 'ls', '-q', ...filter]).trim(),
  };
}

/** Every event of a query (paged, newest first). */
async function allEvents(runId, query) {
  const items = [];
  let cursor = null;
  for (let i = 0; i < 200; i++) {
    const q = new URLSearchParams({ limit: '500', ...query, ...(cursor ? { cursor } : {}) });
    const r = await stack.api(`/api/sim/runs/${runId}/events?${q}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    items.push(...(r.body.items || []));
    cursor = r.body.nextCursor;
    if (!cursor) break;
  }
  return items;
}

/** GET through the store-api expose URL (the proxy ctl ingress listener). */
async function get(base, path) {
  const res = await fetch(new URL(path, base), { signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  let body = text;
  try { body = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, body, headers: res.headers };
}

before(async () => {
  if (!E2E) return;
  tmpHome = mkdtempSync(join(tmpdir(), 'airsim-e2e-replicas-home-'));
  stack = await startStack();
});

after(async () => {
  if (stack) await stack.stop();
  if (tmpHome) rmSync(tmpHome, { recursive: true, force: true });
});

t('AC-P2-1: replicas.yaml: 3 Targets + 1 proxy, round-robin 10/10/10, crash of one replica fails nothing, airsim down cleans up', async () => {
  // restart: on-failure so the crashed replica comes back (Docker applies the policy to a self-inflicted exit).
  const config = loadGolden('replicas', { services: { 'store-api': { restart: 'on-failure' } } });
  const runId = await startRun(config);
  const sse = openSse(`${stack.adminUrl}/api/sim/runs/${runId}/stream`);
  let down = false;
  try {
    // ── Containers: three Targets, one proxy ────────────────────────────────
    const targets = containers(runId, 'io.aircode.sim.service=store-api', 'io.aircode.sim.role=target');
    assert.equal(targets.length, 3, JSON.stringify(targets));
    assert.deepEqual(targets.map((c) => c.name).sort(),
      [`airsim_${runId}_store-api`, `airsim_${runId}_store-api-r1`, `airsim_${runId}_store-api-r2`]);
    const proxies = containers(runId, 'io.aircode.sim.service=store-api', 'io.aircode.sim.role=proxy');
    assert.equal(proxies.length, 1, JSON.stringify(proxies));

    let run = await getRun(runId);
    const svc = serviceOf(run, 'store-api');
    assert.equal(svc.status, 'healthy', JSON.stringify(svc));
    assert.ok(Array.isArray(svc.replicas) && svc.replicas.length === 3, JSON.stringify(svc.replicas));
    assert.deepEqual(svc.replicas.map((r) => r.replica), [0, 1, 2]);
    for (const r of svc.replicas) {
      assert.equal(r.state, 'healthy', JSON.stringify(svc.replicas));
      assert.ok(r.containerId && r.ip, JSON.stringify(r));
    }
    assert.equal(new Set(svc.replicas.map((r) => r.ip)).size, 3, JSON.stringify(svc.replicas));
    assert.equal(svc.docker?.targetIds?.length, 3, JSON.stringify(svc.docker));
    assert.equal(svc.docker.targetId, svc.docker.targetIds[0]);
    const byName = new Map(targets.map((c) => [c.name, c.id]));
    const r1Id = svc.replicas[1].containerId;
    assert.ok(r1Id.startsWith(byName.get(`airsim_${runId}_store-api-r1`)), `${r1Id} is replica 1`);

    // ── Capacity reservation: Target reservation × 3 (+ proxy + driver) ─────
    const expected = 3 * 256 * MiB + 128 * MiB + 128 * MiB;
    assert.equal(run.reservationBytes, expected, `reservationBytes ${run.reservationBytes}`);
    const cap = await stack.api('/api/sim/admin/capacity');
    assert.equal(cap.status, 200, JSON.stringify(cap.body));
    const capRun = (cap.body.runs || []).find((x) => x.runId === runId);
    assert.equal(capRun?.reservationBytes, expected, JSON.stringify(cap.body.runs));

    // ── Round-robin: 30 requests → 10 per replica ───────────────────────────
    const base = await stack.expose(runId, 'store-api', 8080);
    const hosts = new Set();
    for (let i = 0; i < 3; i++) {
      const w = await get(base, '/__whoami');
      assert.equal(w.status, 200, JSON.stringify(w.body));
      hosts.add(w.body.hostname);
    }
    assert.equal(hosts.size, 3, `three consecutive requests reach three replicas: ${[...hosts]}`);

    const startedAt = new Date(Date.now() - 1000).toISOString();
    for (let i = 0; i < 30; i++) {
      const r = await get(base, '/v2/categories');
      assert.equal(r.status, 200, JSON.stringify(r.body));
    }
    const evs = await poll(async () => {
      const items = (await allEvents(runId, { service: 'store-api', direction: 'ingress', from: startedAt }))
        .filter((e) => e.request?.path === '/v2/categories');
      return items.length >= 30 ? items : null;
    }, 30000, '30 store-api ingress events');
    assert.equal(evs.length, 30);
    const perReplica = [0, 0, 0];
    for (const e of evs) {
      assert.ok(e.target && Number.isInteger(e.target.replica), `event target: ${JSON.stringify(e.target)}`);
      assert.equal(e.target.host, svc.replicas[e.target.replica].ip, JSON.stringify(e.target));
      perReplica[e.target.replica] += 1;
    }
    assert.deepEqual(perReplica, [10, 10, 10]);

    // ── Crash replica 1 by itself while traffic keeps flowing ───────────────
    const mark = sse.events.length;
    const crashedAt = Date.now();
    stack.docker(['exec', r1Id, 'wget', '-qO-', '--post-data=', 'http://127.0.0.1:8080/__crash']);
    const statusFrames = () => sse.events.slice(mark)
      .filter((e) => e.name === 'service.status' && e.data?.serviceId === 'store-api');
    const failures = [];
    let sent = 0;
    let degradedAt = null;
    let healthyAt = null;
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      try {
        const r = await get(base, '/v2/categories');
        if (r.status !== 200) failures.push({ status: r.status, body: r.body });
      } catch (err) {
        failures.push({ error: err.message });
      }
      sent += 1;
      const frames = statusFrames();
      const d = frames.find((e) => e.data.status === 'degraded');
      if (d) degradedAt ??= d.at;
      if (degradedAt && !healthyAt) healthyAt = frames.find((e) => e.data.status === 'healthy' && e.at >= degradedAt)?.at ?? null;
      // The stub restarts within a second: keep the traffic going for a few seconds past the crash either way.
      if (healthyAt && Date.now() - crashedAt >= 5000) break;
      await sleep(50);
    }
    const dump = () => JSON.stringify(statusFrames().map((e) => [e.data.status, e.data.reason ?? null, e.at - crashedAt]));
    assert.deepEqual(failures, [], `no failed request during the crash (${sent} sent)`);
    assert.ok(sent >= 20, `traffic kept flowing (${sent} requests)`);
    assert.ok(degradedAt, `service degraded after the crash; frames=${dump()}`);
    assert.ok(healthyAt, `service healthy again after the restart; frames=${dump()}`);
    console.log(`AC-P2-1 crash: degraded after ${degradedAt - crashedAt} ms, healthy after ${healthyAt - crashedAt} ms, ${sent} requests`);

    run = await poll(async () => {
      const cur = await getRun(runId);
      const s = serviceOf(cur, 'store-api');
      return s?.status === 'healthy' && s.replicas?.every((x) => x.state === 'healthy') ? cur : null;
    }, 30000, 'store-api healthy with every replica healthy');
    const after = serviceOf(run, 'store-api');
    assert.ok(after.replicas[1].restarts >= 1, JSON.stringify(after.replicas));
    assert.equal(after.replicas[0].restarts, 0, JSON.stringify(after.replicas));
    assert.equal(after.replicas[2].restarts, 0, JSON.stringify(after.replicas));
    assert.ok(['running', 'degraded'].includes(run.status));
    await poll(async () => (await getRun(runId)).status === 'running', 30000, 'run back to running');

    // ── airsim down → nothing labelled left ──────────────────────────────────
    const cli = await runCli(['down', runId]);
    assert.equal(cli.code, 0, cli.out + cli.err);
    down = true;
    await stack.waitForStatus(runId, ['stopped'], 120000);
    const left = await poll(async () => {
      const l = labelled(runId);
      return !l.containers && !l.networks && !l.volumes ? l : null;
    }, 60000, 'no labelled containers, networks or volumes').catch((err) => {
      throw new Error(`${err.message}: ${JSON.stringify(labelled(runId))}`);
    });
    assert.deepEqual(left, { containers: '', networks: '', volumes: '' });
  } finally {
    sse.close();
    if (!down) await stopRun(runId);
  }
});

t('AC-P2-9: airsim scenario run --load: report, progress frames, sampled events vs metrics, 400 over max concurrency, stop', async () => {
  const runId = await startRun(loadGolden('replicas'));
  const sse = openSse(`${stack.adminUrl}/api/sim/runs/${runId}/stream`);
  try {
    // ── concurrency 51 → 400 load-invalid (default SIM_LOAD_MAX_CONCURRENCY 50) ─
    const scenarioDoc = { name: 'probe', steps: [{ call: 'GET /categories', service: 'store-api' }] };
    const over = await stack.api(`/api/sim/runs/${runId}/scenarios`, {
      method: 'POST', body: { scenario: scenarioDoc, load: { concurrency: 51, duration: '10s' } },
    });
    assert.equal(over.status, 400, JSON.stringify(over.body));
    assert.equal(over.body.code, 'load-invalid', JSON.stringify(over.body));
    const overCli = await runCli(['scenario', 'run', runId, SCENARIO_FILE, '--load', '--concurrency', '51', '--duration', '10s']);
    assert.notEqual(overCli.code, 0, overCli.out + overCli.err);
    assert.match(overCli.out + overCli.err, /load-invalid|concurrency/);

    // ── 60 s load test through the CLI ──────────────────────────────────────
    const metricsBefore = await storeApiIngressCount(runId);
    const mark = sse.events.length;
    const t0 = Date.now();
    const cli = await runCli(['scenario', 'run', runId, SCENARIO_FILE, '--load', '--concurrency', '20', '--duration', '60s']);
    const elapsed = Date.now() - t0;
    assert.equal(cli.code, 0, cli.out + cli.err);
    assert.ok(elapsed >= 59000, `the CLI waited for the whole duration (${elapsed} ms)`);
    const reportId = /report (sc-[^)\s]+)/.exec(cli.out)?.[1];
    assert.ok(reportId, cli.out);
    assert.match(cli.out, /진행 \d+s 반복 \d+ 요청 \d+ 오류 \d+ rps/, `CLI progress lines: ${cli.out}`);
    for (const col of ['step', 'count', 'errors', 'p50', 'p95', 'p99']) assert.match(cli.out, new RegExp(`\\b${col}\\b`), cli.out);
    assert.match(cli.out, /결과: 통과/, cli.out);

    const rep = await stack.api(`/api/sim/runs/${runId}/scenarios/${reportId}`);
    assert.equal(rep.status, 200, JSON.stringify(rep.body));
    const report = rep.body;
    assert.equal(report.kind, 'scenario');
    assert.equal(report.mode, 'load');
    assert.equal(report.scenario, 'order-payment');
    assert.equal(report.status, 'passed', JSON.stringify(report.load));
    assert.equal(report.stopped, false);
    assert.ok(report.finishedAt);
    assert.deepEqual(report.loadSettings, { concurrency: 20, durationMs: 60000 });
    const load = report.load;
    assert.ok(load && typeof load === 'object', JSON.stringify(report));
    assert.ok(load.iterations > 0, JSON.stringify(load));
    assert.ok(load.requests >= load.iterations * 3, JSON.stringify(load));
    assert.equal(load.errors, 0, JSON.stringify(load));
    assert.equal(load.errors / load.requests, 0, 'error rate');
    assert.ok(load.durationMs >= 59000 && load.durationMs < 75000, `durationMs ${load.durationMs}`);
    assert.equal(load.stopped, false);
    assert.deepEqual(load.steps.map((s) => s.operation),
      ['POST /orders', 'POST /orders/{orderId}/payments', 'GET /orders/{orderId}'], JSON.stringify(load.steps));
    for (const s of load.steps) {
      assert.ok(s.count > 0, JSON.stringify(s));
      assert.equal(s.errors, 0, JSON.stringify(s));
      for (const p of ['p50', 'p95', 'p99']) assert.ok(Number.isFinite(s[p]) && s[p] >= 0, `${s.operation} ${p}: ${s[p]}`);
      assert.ok(s.p50 <= s.p95 && s.p95 <= s.p99, JSON.stringify(s));
    }
    console.log(`AC-P2-9 load: ${load.iterations} iterations, ${load.requests} requests in ${load.durationMs} ms`);

    // ── load.progress frames while it ran (about one per second) ───────────
    const progress = sse.events.slice(mark).filter((e) => e.name === 'load.progress' && e.data?.reportId === reportId);
    assert.ok(progress.length >= 30, `load.progress frames: ${progress.length}`);
    const finished = sse.events.slice(mark).find((e) => e.name === 'scenario.finished' && e.data?.reportId === reportId);
    assert.ok(finished, 'scenario.finished frame');
    assert.equal(finished.data.mode, 'load');
    assert.ok(progress.filter((e) => e.at <= finished.at).length >= 30, 'progress frames arrive during the run');
    for (const k of ['elapsedMs', 'iterations', 'requests', 'errors', 'rps']) {
      assert.equal(typeof progress[0].data[k], 'number', JSON.stringify(progress[0].data));
    }
    const elapsedSeq = progress.map((e) => e.data.elapsedMs);
    assert.ok(elapsedSeq.every((v, i) => i === 0 || v >= elapsedSeq[i - 1]), JSON.stringify(elapsedSeq));
    assert.ok(progress.some((e) => e.data.requests > 0 && e.data.rps > 0), JSON.stringify(progress.slice(-3).map((e) => e.data)));
    assert.ok(progress.at(-1).data.requests <= load.requests);

    // ── metrics count every request; stored events ≈ 1 % (capture.loadSampleRate 0.01) ─
    const counted = await poll(async () => {
      const n = (await storeApiIngressCount(runId)) - metricsBefore;
      return n >= load.requests * 0.99 ? n : null;
    }, 60000, `metrics count ≥ 99 % of ${load.requests} requests`, 2000);
    assert.ok(counted <= load.requests * 1.01 + 50, `metrics ${counted} vs requests ${load.requests}`);

    await sleep(5000); // last ingest batches
    const db = stack.server.ctx.db;
    const stored = await db.collection('events').countDocuments({ runId, 'load.reportId': reportId });
    const storedIngress = await db.collection('events').countDocuments({
      runId, serviceId: 'store-api', direction: 'ingress', 'load.reportId': reportId,
    });
    const ratio = storedIngress / load.requests;
    console.log(`AC-P2-9 sampling: ${storedIngress} stored store-api ingress events (${stored} in total) for ${load.requests} requests (${(ratio * 100).toFixed(2)} %)`);
    assert.ok(storedIngress > 0, 'some load events are stored');
    assert.ok(ratio >= 0.004 && ratio <= 0.025, `stored ratio ${ratio}`);
    const sample = (await allEvents(runId, { service: 'store-api', direction: 'ingress' })).find((e) => e.load?.reportId === reportId);
    assert.ok(sample, 'a sampled load event is listed');
    assert.deepEqual(sample.load, { reportId });

    // ── stop works (and one load test per run) ──────────────────────────────
    const long = await stack.api(`/api/sim/runs/${runId}/scenarios`, {
      method: 'POST', body: { scenario: scenarioDoc, load: { concurrency: 5, duration: '5m' } },
    });
    assert.equal(long.status, 202, JSON.stringify(long.body));
    const longId = long.body.reportId;
    const stopMark = sse.events.length;
    await poll(() => sse.events.slice(stopMark).some((e) => e.name === 'load.progress' && e.data?.reportId === longId),
      20000, 'first progress frame of the long load test');
    const busy = await stack.api(`/api/sim/runs/${runId}/scenarios`, {
      method: 'POST', body: { scenario: scenarioDoc, load: { concurrency: 1, duration: '10s' } },
    });
    assert.equal(busy.status, 409, JSON.stringify(busy.body));
    assert.equal(busy.body.code, 'load-running');
    assert.equal(busy.body.reportId, longId);
    const live = await stack.api(`/api/sim/runs/${runId}/scenarios/${longId}`);
    assert.equal(live.body.status, 'running', JSON.stringify(live.body));
    assert.ok(live.body.progress && live.body.progress.reportId === longId, JSON.stringify(live.body.progress));

    const stopAt = Date.now();
    const stopCli = await runCli(['scenario', 'stop', runId, longId], 30000);
    assert.equal(stopCli.code, 0, stopCli.out + stopCli.err);
    const stoppedReport = await poll(async () => {
      const g = await stack.api(`/api/sim/runs/${runId}/scenarios/${longId}`);
      return g.body?.finishedAt ? g.body : null;
    }, 20000, 'stopped load report finished');
    assert.ok(Date.now() - stopAt < 20000);
    assert.equal(stoppedReport.stopped, true, JSON.stringify(stoppedReport));
    assert.equal(stoppedReport.load?.stopped, true, JSON.stringify(stoppedReport.load));
    assert.ok(stoppedReport.load.durationMs < 60000, `durationMs ${stoppedReport.load.durationMs}`);
    const stoppedFrame = sse.events.slice(stopMark).find((e) => e.name === 'scenario.finished' && e.data?.reportId === longId);
    assert.ok(stoppedFrame, 'scenario.finished of the stopped test');
    assert.equal(stoppedFrame.data.stopped, true);

    const again = await stack.api(`/api/sim/runs/${runId}/scenarios/${longId}/stop`, { method: 'POST', body: {} });
    assert.equal(again.status, 409, JSON.stringify(again.body));
    assert.equal(again.body.code, 'scenario-not-running');
  } finally {
    sse.close();
    await stopRun(runId);
  }
});

/** Sum of the stored metric counts of store-api ingress traffic (every request, sampled or not). */
async function storeApiIngressCount(runId) {
  const m = await stack.api(`/api/sim/runs/${runId}/metrics?step=1m&groupBy=service,direction`);
  assert.equal(m.status, 200, JSON.stringify(m.body));
  return (m.body.series || [])
    .filter((r) => r.group?.serviceId === 'store-api' && r.group?.direction === 'ingress')
    .reduce((sum, r) => sum + (Number(r.count) || 0), 0);
}
