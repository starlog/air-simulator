import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const ENABLED = process.env.AIRSIM_DOCKER_TESTS === '1';
const IMAGE = 'aircode/store-api:3.4.1';
const created = [];

const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function start() {
  const id = docker('run', '-d', '--restart', 'on-failure:3', '-p', '127.0.0.1::8080', IMAGE);
  created.push(id);
  return id;
}
function hostPort(id) {
  return docker('port', id, '8080/tcp').split('\n')[0].split(':').pop();
}
const inspect = (id) => JSON.parse(docker('inspect', id))[0];

async function waitFor(fn, ms = 20000) {
  const end = Date.now() + ms;
  for (;;) {
    try { const v = await fn(); if (v) return v; } catch { /* retry */ }
    if (Date.now() > end) throw new Error('timeout');
    await sleep(200);
  }
}
const healthy = (port) => async () => (await fetch(`http://127.0.0.1:${port}/health`)).status === 200;

after(() => {
  for (const id of created) {
    try { docker('rm', '-f', id); } catch { /* ignore */ }
  }
});

test('POST /__crash makes on-failure restart the container', { skip: !ENABLED }, async () => {
  const id = start();
  const port = hostPort(id);
  await waitFor(healthy(port));
  const res = await fetch(`http://127.0.0.1:${port}/__crash`, { method: 'POST' });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { crashing: true, code: 1 });
  await waitFor(() => inspect(id).RestartCount >= 1);
  const port2 = hostPort(id);
  await waitFor(healthy(port2));
});

test('POST /__crash?code=0 leaves the container exited', { skip: !ENABLED }, async () => {
  const id = start();
  const port = hostPort(id);
  await waitFor(healthy(port));
  const res = await fetch(`http://127.0.0.1:${port}/__crash?code=0`, { method: 'POST' });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { crashing: true, code: 0 });
  await waitFor(() => inspect(id).State.Status === 'exited');
  await sleep(3000);
  const st = inspect(id);
  assert.equal(st.State.Status, 'exited');
  assert.equal(st.State.ExitCode, 0);
  assert.equal(st.RestartCount, 0);
});
