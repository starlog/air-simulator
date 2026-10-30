#!/usr/bin/env node
// Records the real API responses the run dashboard's container topology view (components/ContainerTopology.jsx)
// is drawn from, taken from a RUNNING AIR Simulator (real Docker run, real proxies):
//   GET /api/sim/runs/:id                       (run.topology, run.services, run.expose, run.config)
//   GET /api/sim/runs/:id/layout                (the same layout document the dashboard loads)
//   GET /api/sim/runs/:id/metrics?step=5s&from=<now-5m>&groupBy=serviceId,peer,direction
//                                               (the peers request exactly as RunDashboardPage sends it)
//   GET /api/sim/runs/:id/services/:sid/logs?container=target&tail=30   (Target container logs, every service)
//   GET /api/sim/runs/:id/services/:sid/logs?container=proxy&tail=30    (proxy container logs, every service)
//                                               (the requests the element dialog of the view sends)
// plus the other requests the dashboard makes on load (ops metrics, coverage), so the whole page can be
// rendered from recorded responses only.
//
// Usage:
//   node packages/protocol-server/test/client/record-container-topology.mjs [runId] [--base http://localhost:4300]
//        [--traffic N] [--out <file>]
//   runId    defaults to the most recently created run whose status is 'running'.
//   --base   AIR Simulator URL (default $AIRSIM_URL or http://localhost:4300); $AIRSIM_TOKEN is sent as a bearer token.
//   --traffic N  first sends N GET / requests to every exposed URL (run.expose) and waits for the proxies to
//                report them, so the dashboard's 5-minute metrics window holds observed calls.
//   --out    output file (relative paths are resolved from the current directory; default fixtures/container-topology.json).
//
// Keys whose query depends on the clock (metrics from=) are stored with the query 'step/groupBy' only
// (same convention as record-run-m4.mjs).
// Output: fixtures/container-topology.json (or --out), e.g. fixtures/topology-delivery.json for the 4-platform delivery demo:
//   { _recorded: { at, by, base, runId, ... }, responses: { "<METHOD path>": { status, body } } }
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/container-topology.json');
const WINDOW_MS = 5 * 60 * 1000; // RunDashboardPage WINDOW_MS
const OPS_GROUP_BY = 'serviceId,operationKey,decision,statusClass,direction';
const PEERS_GROUP_BY = 'serviceId,peer,direction';
const log = (...a) => console.log('[record-container-topology]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function parseArgs(argv) {
  const out = { runId: null, base: process.env.AIRSIM_URL || 'http://localhost:4300', traffic: 0, file: OUT };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--base') out.base = argv[++i];
    else if (a === '--traffic') out.traffic = Math.max(0, Number(argv[++i]) || 0);
    else if (a === '--out') out.file = resolve(argv[++i]);
    else if (!a.startsWith('--')) out.runId = a;
    else throw new Error(`unknown option ${a}`);
  }
  out.base = out.base.replace(/\/+$/, '');
  return out;
}

const headers = () => (process.env.AIRSIM_TOKEN ? { authorization: `Bearer ${process.env.AIRSIM_TOKEN}` } : {});

async function getJSON(base, path) {
  const res = await fetch(`${base}${path}`, { headers: headers() });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`GET ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function latestRunningRun(base) {
  const list = await getJSON(base, '/api/sim/runs');
  const items = Array.isArray(list?.items) ? list.items : Array.isArray(list) ? list : [];
  const running = items.filter((r) => r?.status === 'running');
  running.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  if (!running.length) throw new Error('no running run found (pass a run id)');
  return running[0].runId;
}

async function main() {
  const { runId: argRun, base, traffic, file } = parseArgs(process.argv.slice(2));
  const runId = argRun || (await latestRunningRun(base));
  const R = `/api/sim/runs/${encodeURIComponent(runId)}`;
  log('base', base, 'run', runId);

  if (traffic > 0) {
    const run = await getJSON(base, R);
    for (const e of Array.isArray(run?.expose) ? run.expose : []) {
      for (let i = 0; i < traffic; i++) {
        const res = await fetch(String(e.url)).catch((err) => ({ status: `error ${err.message}`, text: async () => '' }));
        await res.text();
        log('traffic', e.serviceId, e.url, res.status);
      }
    }
    // Proxies ship events in batches; give the ingest a moment to aggregate them.
    await sleep(6000);
  }

  const responses = {};
  const record = async (key, path) => {
    const body = await getJSON(base, path);
    responses[`GET ${key}`] = { status: 200, body };
    log(200, 'GET', path);
    return body;
  };
  const params = () => new URLSearchParams({ step: '5s', from: new Date(Date.now() - WINDOW_MS).toISOString() });

  const run = await record(R, R);
  if (!run?.topology) throw new Error(`run ${runId} has no topology (status ${run?.status})`);
  await record(`${R}/layout`, `${R}/layout`);
  const ops = params();
  ops.set('groupBy', OPS_GROUP_BY);
  await record(`${R}/metrics?step=5s&groupBy=${OPS_GROUP_BY}`, `${R}/metrics?${ops}`);
  const prs = params();
  prs.set('groupBy', PEERS_GROUP_BY);
  const peers = await record(`${R}/metrics?step=5s&groupBy=${PEERS_GROUP_BY}`, `${R}/metrics?${prs}`);
  await record(`${R}/coverage`, `${R}/coverage`);
  // Container logs exactly as the element dialog requests them (virtual services have no Target container).
  const logs = {};
  for (const t of run.topology.services || []) {
    const sid = String(t.serviceId);
    const S = `${R}/services/${encodeURIComponent(sid)}/logs`;
    const containers = t.virtual ? ['proxy'] : ['target', 'proxy'];
    for (const container of containers) {
      const path = `${S}?container=${container}&tail=30`;
      const body = await record(path, path);
      logs[`${sid}:${container}`] = Array.isArray(body?.items) ? body.items.length : 0;
    }
  }

  const series = Array.isArray(peers?.series) ? peers.series : [];
  if (!series.length) log('warning: no peers metrics in the last 5 minutes (use --traffic N to generate calls)');

  const doc = {
    _recorded: {
      at: new Date().toISOString(),
      by: 'packages/protocol-server/test/client/record-container-topology.mjs',
      base,
      runId,
      runName: run.name,
      services: (run.topology.services || []).map((s) => s.serviceId),
      peersRows: series.length,
      logRows: logs,
    },
    responses,
  };
  writeFileSync(file, `${JSON.stringify(doc, null, 1)}\n`);
  log('wrote', file);
}

main().then(() => process.exit(0), (err) => {
  console.error('[record-container-topology] failed:', err?.stack || err);
  process.exit(1);
});
