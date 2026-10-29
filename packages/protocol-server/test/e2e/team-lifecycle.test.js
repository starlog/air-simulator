// Team mode lifecycle acceptance: TTL warning/expiry/extend and idle stop (AC-39), retained resource pruning,
// files injection (AC-42) and pinned image restart (AC-44). Docker + MongoDB; runs only with AIRSIM_E2E=1.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { E2E, REPO_ROOT, docker, loadGolden } from './helpers.js';
import { startTeamStack } from './team-helpers.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
const ADMIN = 'admin@team.test';
const suffix = randomBytes(3).toString('hex');

let team;
let tmp;
const tempTags = [];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Runs the CLI with HOME pointing to `home` (so ~/.airsim/config.json comes from there). */
function runCli(args, home, cwd = REPO_ROOT) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.AIRSIM_TOKEN;
  delete env.AIRSIM_SERVER;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 120000);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

function makeHome(name, token) {
  const home = join(tmp, name);
  mkdirSync(join(home, '.airsim'), { recursive: true });
  writeFileSync(join(home, '.airsim', 'config.json'), JSON.stringify({ server: team.stack.adminUrl, token }), { mode: 0o600 });
  return home;
}

async function createRun(api, config) {
  const r = await api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  return r.body.runId;
}

async function stopRun(api, runId) {
  await api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});
}

/** Subscribes to the run's SSE stream and collects parsed events. */
function watchStream(token, runId) {
  const ac = new AbortController();
  const events = [];
  (async () => {
    try {
      const res = await fetch(`${team.stack.adminUrl}/api/sim/runs/${runId}/stream`, {
        headers: { authorization: `Bearer ${token}` }, signal: ac.signal,
      });
      const decoder = new TextDecoder();
      let buf = '';
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          let json = null;
          try { json = JSON.parse(data); } catch { /* keepalive or raw */ }
          if (ev) events.push({ event: ev, data: json });
        }
      }
    } catch { /* aborted */ }
  })();
  return { events, close: () => ac.abort() };
}

async function waitFor(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${what}`);
    await sleep(500);
  }
}

const labelled = (runId) => docker(['ps', '-aq', '--filter', `label=io.aircode.sim.run=${runId}`]).trim();
const target = (runId, svc) => docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
  '--filter', `label=io.aircode.sim.service=${svc}`, '--filter', 'label=io.aircode.sim.role=target']).trim();

before(async () => {
  if (!E2E) return;
  tmp = mkdtempSync(join(tmpdir(), 'airsim-e2e-lifecycle-'));
  team = await startTeamStack({
    admins: [ADMIN],
    domains: ['team.test'],
    overrides: { lifecycleTickMs: 1000, ttlWarningMs: 20000, retainTtlMs: 15000, userMaxRuns: 10 },
  });
});

after(async () => {
  if (team) await team.stop();
  for (const tag of tempTags) {
    try { docker(['rmi', tag]); } catch { /* ignore */ }
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

t('AC-39: ttl-warning alert, ttl-expired stop, extend keeps a run alive', async () => {
  const owner = await team.login(`ttl-${suffix}@team.test`);
  const api = team.as(owner.token);
  const home = makeHome('home-ttl', owner.token);
  const run = { ttl: '40s' };
  const idA = await createRun(api, loadGolden('sim-rest', { run }));
  const watch = watchStream(owner.token, idA);
  let idB = null;
  try {
    const a = await team.waitForStatus(api, idA, ['running'], 90000);
    idB = await createRun(api, loadGolden('sim-rest', { run }));
    const ext = await runCli(['extend', idB, '--ttl', '2m', '--json'], home);
    assert.equal(ext.code, 0, ext.out);

    const extendedAt = new Date(JSON.parse(ext.out.slice(ext.out.indexOf('{'))).expiresAt).getTime();
    assert.ok(extendedAt > Date.now() + 60000, 'extended run has a later expiresAt');

    // Warning alert arrives on the stream, then the run is stopped with reason ttl-expired.
    await waitFor(() => watch.events.find((e) => e.event === 'alert' && e.data?.kind === 'ttl-warning'), 60000, 'ttl-warning alert');
    const stopped = await team.waitForStatus(api, idA, ['stopped'], 90000);
    const entry = (stopped.statusHistory || []).find((h) => h.status === 'stopped');
    assert.equal(entry?.reason, 'ttl-expired', JSON.stringify(stopped.statusHistory));
    assert.ok(new Date(a.expiresAt).getTime() < extendedAt);

    // The extended run outlives the original deadline.
    const b = await team.waitForStatus(api, idB, ['running', 'degraded'], 90000);
    assert.ok(new Date(b.expiresAt).getTime() > Date.now());
    assert.ok(new Date(b.expiresAt).getTime() > new Date(a.expiresAt ?? 0).getTime());
  } finally {
    watch.close();
    await stopRun(api, idA);
    if (idB) await stopRun(api, idB);
  }
});

t('AC-39: idleTimeout without traffic stops the run with reason idle', async () => {
  const owner = await team.login(`idle-${suffix}@team.test`);
  const api = team.as(owner.token);
  const id = await createRun(api, loadGolden('sim-rest', { run: { idleTimeout: '30s' } }));
  try {
    await team.waitForStatus(api, id, ['running'], 90000);
    const stopped = await team.waitForStatus(api, id, ['stopped'], 120000);
    const entry = (stopped.statusHistory || []).find((h) => h.status === 'stopped');
    assert.equal(entry?.reason, 'idle', JSON.stringify(stopped.statusHistory));
  } finally {
    await stopRun(api, id);
  }
});

t('retained resources of a failed run (cleanupOnFailure: false) are pruned after retainTtlMs', async () => {
  const owner = await team.login(`retain-${suffix}@team.test`);
  const api = team.as(owner.token);
  const config = loadGolden('sim-rest', {
    run: { cleanupOnFailure: false },
    services: { 'store-api': { entrypoint: ['sh', '-c', 'exit 1'], failFast: true, startupTimeout: '20s' } },
  });
  const id = await createRun(api, config);
  try {
    const failed = await team.waitForStatus(api, id, ['failed'], 150000);
    assert.equal(failed.status, 'failed');
    assert.ok(labelled(id), 'resources are retained right after the failure');
    await waitFor(async () => {
      const r = (await api(`/api/sim/runs/${id}`)).body;
      return labelled(id) === '' && r.cleanup === 'done';
    }, 90000, 'retained containers to be pruned');
    assert.equal(docker(['network', 'ls', '-q', '--filter', `label=io.aircode.sim.run=${id}`]).trim(), '');
  } finally {
    await stopRun(api, id);
  }
});

t('AC-42: member volumes rejected; files[].from is inlined by the CLI and hidden from other members', async () => {
  const owner = await team.login(`files-${suffix}@team.test`);
  const other = await team.login(`files-other-${suffix}@team.test`);
  const api = team.as(owner.token);
  const apiOther = team.as(other.token);

  const bad = await api('/api/sim/runs', {
    method: 'POST',
    body: { config: loadGolden('sim-rest', { services: { 'store-web': { volumes: ['/tmp:/data'] } } }) },
  });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.equal(bad.body.code, 'config-invalid');

  const secret = `secret-${suffix}`;
  const dir = join(tmp, 'files-cfg');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ token: secret }));
  const config = loadGolden('sim-rest', { services: { 'store-web': { files: [{ path: '/app/config.json', from: './config.json' }] } } });
  const cfgFile = join(dir, 'sim.yaml');
  writeFileSync(cfgFile, YAML.stringify(config));

  const home = makeHome('home-files', owner.token);
  const up = await runCli(['up', cfgFile, '--detach', '--json'], home, dir);
  assert.equal(up.code, 0, up.out);
  const created = JSON.parse(up.out.slice(up.out.indexOf('{')));
  const id = created.runId ?? created.id;
  assert.ok(id, up.out);
  try {
    await team.waitForStatus(api, id, ['running'], 120000);
    const web = target(id, 'store-web');
    assert.ok(web, 'store-web target found');
    assert.match(docker(['exec', web, 'cat', '/app/config.json']), new RegExp(secret));

    const mine = await api(`/api/sim/runs/${id}`);
    assert.ok(JSON.stringify(mine.body).includes(secret), 'owner sees the file content');
    const theirs = await apiOther(`/api/sim/runs/${id}`);
    assert.equal(theirs.status, 200, JSON.stringify(theirs.body));
    assert.ok(!JSON.stringify(theirs.body).includes(secret), 'other member does not see the file content');
  } finally {
    await stopRun(api, id);
  }
});

t('AC-44: restart keeps the pinned image id after the tag moves', async () => {
  const admin = await team.login(ADMIN);
  const api = team.as(admin.token);
  const tmpTag = `aircode/store-api:3.6.0-dev.2-e2e${suffix}`;
  docker(['tag', 'aircode/store-api:3.6.0-dev.2', tmpTag]);
  tempTags.push(tmpTag);
  const originalId = docker(['image', 'inspect', '--format', '{{.Id}}', tmpTag]).trim();
  const releaseId = docker(['image', 'inspect', '--format', '{{.Id}}', 'aircode/store-api:3.6.0']).trim();
  assert.notEqual(originalId, releaseId, 'fixture images differ');

  const id = await createRun(api, loadGolden('sim-rest', { services: { 'store-api': { image: tmpTag } } }));
  try {
    await team.waitForStatus(api, id, ['running'], 120000);
    const before = target(id, 'store-api');
    assert.equal(docker(['inspect', '--format', '{{.Image}}', before]).trim(), originalId);

    // Retag the temporary tag onto another image, then restart the service.
    docker(['tag', 'aircode/store-api:3.6.0', tmpTag]);
    const r = await api(`/api/sim/runs/${id}/services/store-api/restart`, { method: 'POST', body: {} });
    assert.ok(r.status >= 200 && r.status < 300, JSON.stringify(r.body));
    const after = await waitFor(() => {
      const c = target(id, 'store-api');
      return c && c !== before ? c : null;
    }, 90000, 'restarted target container');
    assert.equal(docker(['inspect', '--format', '{{.Image}}', after]).trim(), originalId);
  } finally {
    await stopRun(api, id);
  }
});
