import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../bin/airsim.js';

async function setup(results) {
  const dir = await mkdtemp(join(tmpdir(), 'airsim-scn-'));
  await writeFile(join(dir, 's.yaml'), 'name: t\nsteps:\n  - call: "GET /a"\n  - call: "GET /b"\n    service: other\n');
  const calls = [];
  let polls = 0;
  const api = {
    async post(path, body) { calls.push({ path, body }); return { reportId: 'rep1' }; },
    async get(path) {
      calls.push({ path });
      polls++;
      return polls < 2 ? { _id: 'rep1', kind: 'scenario', status: 'running', results: [] }
        : { _id: 'rep1', kind: 'scenario', status: 'done', finishedAt: 'x', results };
    },
  };
  return { dir, api, calls };
}

async function exec(args, api, cwd) {
  const prev = process.cwd();
  process.chdir(cwd);
  process.env.AIRSIM_POLL_MS = '1';
  let out = '', err = '';
  try {
    const code = await main(args, { api, out: { write: (s) => { out += s; } }, err: { write: (s) => { err += s; } } });
    return { code, out, err };
  } finally { process.chdir(prev); }
}

const step = (n, status, extra = {}) => ({ step: n, operation: `GET /${n}`, service: 'svc', status, traceId: 't', ...extra });

test('scenario run: all passed exits 0 and applies --service default', async () => {
  const { dir, api, calls } = await setup([step(0, 'passed', { httpStatus: 200 }), step(1, 'passed')]);
  try {
    const r = await exec(['scenario', 'run', 'r1', 's.yaml', '--service', 'svc'], api, dir);
    assert.equal(r.code, 0, r.err);
    assert.equal(calls[0].path, '/api/sim/runs/r1/scenarios');
    assert.equal(calls[0].body.scenario.steps[0].service, 'svc');
    assert.equal(calls[0].body.scenario.steps[1].service, 'other');
    assert.equal(calls[1].path, '/api/sim/runs/r1/scenarios/rep1');
    assert.match(r.out, /PASSED #0 GET \/0/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('scenario run: failed step exits 8 and prints reason', async () => {
  const { dir, api } = await setup([step(0, 'passed'), step(1, 'failed', { reason: 'status 500' })]);
  try {
    const r = await exec(['scenario', 'run', 'r1', 's.yaml'], api, dir);
    assert.equal(r.code, 8);
    assert.match(r.out, /FAILED #1.*status 500/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('scenario run: bad usage and missing file exit 2', async () => {
  const { dir, api } = await setup([]);
  try {
    assert.equal((await exec(['scenario', 'run', 'r1'], api, dir)).code, 2);
    assert.equal((await exec(['scenario', 'run', 'r1', 'nope.yaml'], api, dir)).code, 2);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
