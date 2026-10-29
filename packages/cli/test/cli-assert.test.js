import { test } from 'node:test';
import assert from 'node:assert/strict';
import { main } from '../bin/airsim.js';

// Response shape mirrors packages/protocol-server/server/routes/assert.js.
const svc = (serviceId, over = {}) => ({
  serviceId, operations: 10, simulate: 3, reject: 1, bypass: 6, simulateRatio: 0.4,
  violations: { request: 0, response: 0 },
  conformance: { reportId: 'rep1', status: 'pass', summary: { passed: 5, failed: 0, inconclusive: 0, skipped: 0 } },
  ...over,
});

async function runCli(argv, response, fail) {
  let out = ''; let err = ''; const calls = [];
  const api = { get: async (path, query) => { calls.push({ path, query }); if (fail) throw fail; return response; } };
  const code = await main(argv, { out: { write: (s) => { out += s; } }, err: { write: (s) => { err += s; } }, api });
  return { code, out, err, calls };
}

test('all thresholds hold -> exit 0 with table', async () => {
  const r = await runCli(['assert', 'run1', '--max-simulate-ratio', '0.5', '--max-violations', '0', '--conformance', 'pass'],
    { runId: 'run1', services: [svc('a'), svc('b')] });
  assert.equal(r.code, 0);
  assert.equal(r.calls[0].path, '/api/sim/runs/run1/assert');
  assert.match(r.out, /^서비스/);
  assert.match(r.out, /a\t10\t3\t1\t6\t0\.400\t0\tpass\tPASS/);
});

test('--service is passed as query', async () => {
  const r = await runCli(['assert', 'run1', '--service', 'a'], { runId: 'run1', services: [svc('a')] });
  assert.equal(r.code, 0);
  assert.deepEqual(r.calls[0].query, { service: 'a' });
});

test('ratio above threshold -> exit 8', async () => {
  const r = await runCli(['assert', 'run1', '--max-simulate-ratio', '0.3'], { runId: 'run1', services: [svc('a')] });
  assert.equal(r.code, 8);
  assert.match(r.err, /simulateRatio/);
});

test('violations summed request+response -> exit 8', async () => {
  const r = await runCli(['assert', 'run1', '--max-violations', '2'],
    { runId: 'run1', services: [svc('a', { violations: { request: 2, response: 1 } })] });
  assert.equal(r.code, 8);
  assert.match(r.out, /FAIL/);
});

test('conformance fail or none -> exit 8', async () => {
  for (const status of ['fail', 'none']) {
    const r = await runCli(['assert', 'run1', '--conformance', 'pass'],
      { runId: 'run1', services: [svc('a'), svc('b', { conformance: { reportId: null, status, summary: null } })] });
    assert.equal(r.code, 8);
    assert.match(r.err, new RegExp(`\\[b\\].*conformance ${status}`));
  }
});

test('no thresholds -> exit 0; empty services -> exit 8', async () => {
  assert.equal((await runCli(['assert', 'run1'], { runId: 'run1', services: [svc('a', { simulateRatio: 1 })] })).code, 0);
  assert.equal((await runCli(['assert', 'run1'], { runId: 'run1', services: [] })).code, 8);
});

test('invalid arguments -> exit 2', async () => {
  assert.equal((await runCli(['assert'], {})).code, 2);
  assert.equal((await runCli(['assert', 'r', '--max-violations', 'x'], {})).code, 2);
  assert.equal((await runCli(['assert', 'r', '--conformance', 'fail'], {})).code, 2);
});

test('API errors map to exit codes (404 -> 1)', async () => {
  const { ApiError } = await import('../src/api.js');
  const r = await runCli(['assert', 'nope'], null, new ApiError({ status: 404, code: 'run-not-found', message: 'Run nope not found' }));
  assert.equal(r.code, 1);
  assert.match(r.err, /run-not-found/);
});

test('--json output', async () => {
  const r = await runCli(['assert', 'run1', '--json', '--max-violations', '0'],
    { runId: 'run1', services: [svc('a', { violations: { request: 1, response: 0 } })] });
  assert.equal(r.code, 8);
  const j = JSON.parse(r.out);
  assert.equal(j.passed, false);
  assert.equal(j.services[0].serviceId, 'a');
});
