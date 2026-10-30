// Contract test: the CLI scenario load mode against the real scenarios router (M4 §L/§S2) with a fake ctx.scenarios.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../bin/airsim.js';
import { createApi } from '../src/api.js';
import { createScenariosRouter } from '../../protocol-server/server/routes/scenarios.js';
import { errorMiddleware, HttpError } from '../../protocol-server/server/errors.js';

let server, api, dir, calls, getCount, reportDoc, stopError, runError;

const LOAD = {
  iterations: 40, requests: 80, errors: 0, durationMs: 5000,
  steps: [
    { step: 0, operation: 'GET /a', count: 40, errors: 0, p50: 3, p95: 9.5, p99: 12 },
    { step: 1, operation: 'GET /b', count: 40, errors: 0, p50: 4, p95: 10, p99: 15 },
  ],
  decisions: { bypass: 80 },
};

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'airsim-load-'));
  await writeFile(join(dir, 's.yaml'), 'name: t\nsteps:\n  - call: "GET /a"\n  - call: "GET /b"\n');
  const ctx = {
    store: { runs: { get: async (id) => ({ _id: id, owner: { id: 'u1' } }) } },
    auth: { canControlRun: () => true },
    scenarios: {
      async runScenario(runId, scenario, opts) {
        if (runError) throw runError;
        calls.push({ op: 'run', runId, scenario, load: opts.load });
        return { reportId: 'rep1' };
      },
      async stopScenario(runId, reportId) {
        calls.push({ op: 'stop', runId, reportId });
        if (stopError) throw stopError;
      },
      async getReport(runId, reportId) {
        getCount++;
        if (getCount < 2) {
          return { _id: reportId, runId, kind: 'scenario', mode: 'load', status: 'running', load: null, stopped: false,
            progress: { reportId, elapsedMs: 2000, iterations: 16, requests: 32, errors: 0, rps: 16 } };
        }
        return reportDoc(reportId);
      },
    },
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 'u1', role: 'admin' }; next(); });
  app.use('/api/sim/runs', createScenariosRouter(ctx));
  app.use(errorMiddleware);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  api = createApi({ server: `http://127.0.0.1:${server.address().port}`, env: {}, token: 't' });
});

after(async () => {
  server?.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  await rm(dir, { recursive: true, force: true });
});

const reset = (doc) => {
  calls = []; getCount = 0; stopError = null; runError = null;
  reportDoc = doc || ((id) => ({ _id: id, kind: 'scenario', mode: 'load', status: 'passed', finishedAt: 'x', load: LOAD, stopped: false, results: [] }));
};

async function exec(args) {
  const prev = process.cwd();
  process.chdir(dir);
  process.env.AIRSIM_POLL_MS = '1';
  let out = '', err = '';
  try {
    const code = await main(args, { api, out: { write: (s) => { out += s; } }, err: { write: (s) => { err += s; } } });
    return { code, out, err };
  } finally { process.chdir(prev); }
}

test('scenario run --load posts load settings, prints progress and the per-step table, exit 0', async () => {
  reset();
  const r = await exec(['scenario', 'run', 'r1', 's.yaml', '--load', '--concurrency', '4', '--duration', '5s']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(calls[0].load, { concurrency: 4, duration: '5s' });
  assert.equal(calls[0].scenario.steps.length, 2);
  assert.match(r.out, /진행 2s 반복 16 요청 32 오류 0 rps 16/);
  assert.match(r.out, /GET \/a\s+40\s+0\s+3\s+9\.5\s+12/);
  assert.match(r.out, /GET \/b\s+40\s+0\s+4\s+10\s+15/);
  assert.match(r.out, /결과: 통과/);
});

test('scenario run --load: failed report exits 8; stopped is shown; --json prints the report', async () => {
  reset((id) => ({ _id: id, mode: 'load', status: 'failed', finishedAt: 'x', stopped: true, load: { ...LOAD, errors: 3 }, results: [] }));
  const r = await exec(['scenario', 'run', 'r1', 's.yaml', '--load', '--concurrency', '2', '--duration', '1s']);
  assert.equal(r.code, 8);
  assert.match(r.out, /중지됨/);
  assert.match(r.out, /결과: 실패/);
  reset((id) => ({ _id: id, mode: 'load', status: 'failed', finishedAt: 'x', load: null, reason: 'driver-error', results: [] }));
  const j = await exec(['scenario', 'run', 'r1', 's.yaml', '--load', '--concurrency', '2', '--duration', '1s', '--json']);
  assert.equal(j.code, 8);
  assert.equal(JSON.parse(j.out).reason, 'driver-error');
});

test('scenario run --load: server errors (409 load-running) surface as a CLI error', async () => {
  reset();
  runError = new HttpError(409, 'load-running', 'run r1 already has a running load test', { reportId: 'repX' });
  const r = await exec(['scenario', 'run', 'r1', 's.yaml', '--load', '--concurrency', '4', '--duration', '5s']);
  assert.equal(r.code, 1);
  assert.match(r.err, /load-running/);
});

test('scenario stop posts to the stop route and prints the report id', async () => {
  reset();
  const r = await exec(['scenario', 'stop', 'r1', 'rep1']);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(calls, [{ op: 'stop', runId: 'r1', reportId: 'rep1' }]);
  assert.match(r.out, /rep1/);
});

test('scenario stop: server errors map to the CLI error path (409 scenario-not-running)', async () => {
  reset();
  stopError = new HttpError(409, 'scenario-not-running', 'load test rep1 is not running');
  const r = await exec(['scenario', 'stop', 'r1', 'rep1']);
  assert.equal(r.code, 1);
  assert.match(r.err, /scenario-not-running/);
});

test('usage errors exit 2 without calling the server', async () => {
  reset();
  for (const a of [
    ['scenario', 'run', 'r1', 's.yaml', '--load'],
    ['scenario', 'run', 'r1', 's.yaml', '--load', '--concurrency', '4'],
    ['scenario', 'run', 'r1', 's.yaml', '--load', '--concurrency', '0', '--duration', '5s'],
    ['scenario', 'run', 'r1', 's.yaml', '--load', '--concurrency', 'x', '--duration', '5s'],
    ['scenario', 'run', 'r1', 's.yaml', '--load', '--concurrency', '2', '--duration', 'soon'],
    ['scenario', 'run', 'r1', 's.yaml', '--concurrency', '2'],
    ['scenario', 'stop', 'r1'],
    ['scenario', 'stop'],
  ]) {
    const r = await exec(a);
    assert.equal(r.code, 2, a.join(' '));
  }
  assert.deepEqual(calls, []);
});
