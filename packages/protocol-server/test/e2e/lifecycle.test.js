import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { E2E, REPO_ROOT, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
let stack;
let tmp;

function runCli(args) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 150000);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

function writeConfig(name, config) {
  const f = join(tmp, name);
  writeFileSync(f, YAML.stringify(config));
  return f;
}

const ps = (args, runId) => stack.docker(['ps', '-a', '--filter', `label=io.aircode.sim.run=${runId}`, ...args]).trim();
const nets = (runId) => stack.docker(['network', 'ls', '-q', '--filter', `label=io.aircode.sim.run=${runId}`]).trim();

async function startRun(config) {
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body.runId;
}

async function stopRun(runId) {
  const r = await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

before(async () => {
  if (!E2E) return;
  tmp = mkdtempSync(join(tmpdir(), 'airsim-e2e-'));
  stack = await startStack();
});

after(async () => {
  if (stack) await stack.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

t('REST subset run: reaches running, isolates targets, leaves nothing after stop', async () => {
  const runId = await startRun(loadGolden('sim-rest'));
  const run = await stack.waitForStatus(runId, ['running']);
  const ids = run.services.map((s) => s.serviceId);
  for (const id of ['store-api', 'store-db', 'store-web']) assert.ok(ids.includes(id), `service ${id}`);

  const target = (svc) => stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
    '--filter', `label=io.aircode.sim.service=${svc}`, '--filter', 'label=io.aircode.sim.role=target']).trim();
  const apiTarget = target('store-api');
  const webTarget = target('store-web');
  assert.ok(apiTarget && webTarget, 'target containers found');

  const insp = JSON.parse(stack.docker(['inspect', apiTarget]))[0];
  const netNames = Object.keys(insp.NetworkSettings.Networks);
  assert.deepEqual(netNames, [`airsim_${runId}_svc_store-api`]);
  assert.deepEqual(Object.values(insp.NetworkSettings.Ports || {}).filter((v) => v && v.length), []);
  const ip = insp.NetworkSettings.Networks[netNames[0]].IPAddress;
  assert.ok(ip);

  let reachable = true;
  try {
    stack.docker(['exec', webTarget, 'wget', '-T', '3', '-q', '-O', '-', `http://${ip}:8080/health`]);
  } catch { reachable = false; }
  assert.equal(reachable, false, 'store-api target must be unreachable from store-web target');

  const stopped = await stopRun(runId);
  assert.equal(stopped.status, 'stopped');
  assert.equal(ps(['-q'], runId), '');
  assert.equal(nets(runId), '');
});

t('missing metadata: preparing fails with metadata-missing and CLI exits 3', async () => {
  const config = loadGolden('sim-rest', { services: { 'store-api': { image: 'aircode/store-api:nolabel' } } });
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  if (r.status === 202) {
    const run = await stack.waitForStatus(r.body.runId, ['failed']);
    assert.equal(run.error?.code, 'metadata-missing');
  } else {
    assert.equal(r.body?.code, 'metadata-missing', JSON.stringify(r.body));
  }
  const file = writeConfig('nolabel.yaml', config);
  const cli = await runCli(['up', file, '--server', stack.adminUrl]);
  assert.equal(cli.code, 3, cli.out);
});

t('failFast start failure: run failed, cleanup done, nothing left, CLI exits 4', async () => {
  const config = loadGolden('sim-rest', {
    // The image has ENTRYPOINT ["node", ...], so `command` alone would only become node's args.
    services: { 'store-api': { entrypoint: ['sh', '-c', 'exit 1'], failFast: true, startupTimeout: '20s' } },
  });
  const runId = await startRun(config);
  const run = await stack.waitForStatus(runId, ['failed'], 150000);
  assert.equal(run.status, 'failed');
  const deadline = Date.now() + 30000;
  let cur = run;
  while (cur.cleanup !== 'done' && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 500));
    cur = (await stack.api(`/api/sim/runs/${runId}`)).body;
  }
  assert.equal(cur.cleanup, 'done');
  assert.equal(ps(['-q'], runId), '');
  assert.equal(nets(runId), '');

  const file = writeConfig('failfast.yaml', config);
  const cli = await runCli(['up', file, '--server', stack.adminUrl]);
  assert.equal(cli.code, 4, cli.out);
});

t('CLI exits 5 when the server is unreachable', async () => {
  const file = writeConfig('unreachable.yaml', loadGolden('sim-rest'));
  const cli = await runCli(['up', file, '--server', 'http://127.0.0.1:1']);
  assert.equal(cli.code, 5, cli.out);
});

t('audit: extra network on a target yields violation, target stopped, run degraded', async () => {
  const runId = await startRun(loadGolden('sim-rest'));
  await stack.waitForStatus(runId, ['running']);
  const apiTarget = stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
    '--filter', 'label=io.aircode.sim.service=store-api', '--filter', 'label=io.aircode.sim.role=target']).trim();
  assert.ok(apiTarget);
  stack.docker(['network', 'connect', `airsim_${runId}_sim`, apiTarget]);

  // All three must hold within 40 s: service violation, run degraded, target stopped.
  const deadline = Date.now() + 40000;
  let run;
  let running;
  while (Date.now() < deadline) {
    run = (await stack.api(`/api/sim/runs/${runId}`)).body;
    running = stack.docker(['inspect', '-f', '{{.State.Running}}', apiTarget]).trim();
    const svc = run.services.find((s) => s.serviceId === 'store-api');
    if (svc?.status === 'violation' && run.status === 'degraded' && running === 'false') break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  const svc = run.services.find((s) => s.serviceId === 'store-api');
  assert.equal(svc.status, 'violation');
  assert.equal(run.status, 'degraded');
  assert.equal(running, 'false');

  await stopRun(runId);
  assert.equal(ps(['-q'], runId), '');
  assert.equal(nets(runId), '');
});
