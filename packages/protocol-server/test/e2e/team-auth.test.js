// Team mode acceptance: login/roles/tokens (AC-35), permissions + audit (AC-37), per-user quota (AC-38)
// and local mode (AC-43). Docker + MongoDB; runs only with AIRSIM_E2E=1.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import YAML from 'yaml';
import { E2E, REPO_ROOT, startStack, loadGolden } from './helpers.js';
import { startTeamStack } from './team-helpers.js';
import { loadServerConfig } from '../../server/config.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
const ADMIN = 'admin@team.test';

let team;
let tmp;

/** Runs the CLI with HOME pointing to `home` (so ~/.airsim/config.json comes from there). */
function runCli(args, home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.AIRSIM_TOKEN;
  delete env.AIRSIM_SERVER;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 120000);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out }); });
  });
}

/** Creates a fake HOME whose ~/.airsim/config.json holds { server, token }. */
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

before(async () => {
  if (!E2E) return;
  tmp = mkdtempSync(join(tmpdir(), 'airsim-e2e-team-'));
  team = await startTeamStack({ admins: [ADMIN], domains: ['team.test'], overrides: { userMaxRuns: 2 } });
});

after(async () => {
  if (team) await team.stop();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

t('AC-35: domain login, roles, 401 without credentials, CLI token works until revoked', async () => {
  // No credentials at all.
  const anon = await team.stack.api('/api/sim/runs');
  assert.equal(anon.status, 401, JSON.stringify(anon.body));
  assert.equal(anon.body.code, 'unauthenticated');

  // Allowed domain -> member.
  const alice = await team.login('alice@team.test');
  assert.ok(alice.cookie, 'session cookie issued');
  assert.match(alice.token, /^airsim_pat_[A-Za-z0-9_-]{43}$/);
  assert.equal(alice.user.role, 'member');
  assert.equal(alice.user.email, 'alice@team.test');
  const me = await team.as(alice.token)('/api/sim/me');
  assert.equal(me.status, 200, JSON.stringify(me.body));
  assert.equal(me.body.user.role, 'member');
  assert.equal(me.body.server.authMode, 'google');
  assert.equal((await team.as(alice.token)('/api/sim/runs')).status, 200);

  // Configured admin -> admin.
  const admin = await team.login(ADMIN);
  assert.equal(admin.user.role, 'admin');

  // Other domain refused: no session, redirected to the login page with an error.
  const eve = await team.loginSession('eve@evil.test');
  assert.equal(eve.cookie, null);
  assert.match(eve.location, /domain-not-allowed/);

  // Cookie-authenticated unsafe request without Origin -> csrf.
  const csrf = await team.stack.api('/api/sim/me/tokens', {
    method: 'POST', body: { name: 'x' }, headers: { cookie: `airsim_session=${alice.cookie}` },
  });
  assert.equal(csrf.status, 403);
  assert.equal(csrf.body.code, 'csrf');

  // CLI with ~/.airsim/config.json { server, token }.
  const home = makeHome('home-alice', alice.token);
  const ok = await runCli(['status', '--server', team.stack.adminUrl], home);
  assert.equal(ok.code, 0, ok.out);

  // Revoke the token -> the same command exits 6.
  const del = await team.withCookie(alice.cookie)(`/api/sim/me/tokens/${alice.tokenId}`, { method: 'DELETE' });
  assert.equal(del.status, 204, JSON.stringify(del.body));
  assert.equal((await team.as(alice.token)('/api/sim/runs')).status, 401);
  const denied = await runCli(['status', '--server', team.stack.adminUrl], home);
  assert.equal(denied.code, 6, denied.out);
});

t('AC-37: other users can read but not control a run; admin can; audit records actors', async () => {
  const a = await team.login('owner-a@team.test');
  const b = await team.login('other-b@team.test');
  const admin = await team.login(ADMIN);
  const apiA = team.as(a.token);
  const apiB = team.as(b.token);
  const apiAdmin = team.as(admin.token);

  const runId = await createRun(apiA, loadGolden('sim-rest'));
  let adminStopped = false;
  try {
    const seen = await apiB(`/api/sim/runs/${runId}`);
    assert.equal(seen.status, 200, JSON.stringify(seen.body));
    assert.equal(seen.body.owner?.email, 'owner-a@team.test');

    const stopB = await apiB(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
    assert.equal(stopB.status, 403, JSON.stringify(stopB.body));
    assert.equal(stopB.body.code, 'forbidden');
    const confB = await apiB(`/api/sim/runs/${runId}/conformance`, { method: 'POST', body: {} });
    assert.equal(confB.status, 403, JSON.stringify(confB.body));
    assert.equal(confB.body.code, 'forbidden');

    // Member cannot read the audit log.
    assert.equal((await apiB('/api/sim/admin/audit')).status, 403);

    const stopAdmin = await apiAdmin(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
    assert.equal(stopAdmin.status, 200, JSON.stringify(stopAdmin.body));
    assert.equal(stopAdmin.body.status, 'stopped');
    adminStopped = true;
  } finally {
    if (!adminStopped) await apiAdmin(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});
  }

  const audit = await apiAdmin('/api/sim/admin/audit?limit=200');
  assert.equal(audit.status, 200, JSON.stringify(audit.body));
  const forRun = audit.body.items.filter((e) => e.target?.kind === 'run' && e.target?.id === runId);
  const created = forRun.find((e) => e.action === 'run.create');
  const stopped = forRun.find((e) => e.action === 'run.stop');
  assert.ok(created, `run.create in audit: ${JSON.stringify(forRun)}`);
  assert.ok(stopped, `run.stop in audit: ${JSON.stringify(forRun)}`);
  assert.equal(created.actor.email, 'owner-a@team.test');
  assert.equal(created.actor.userId, a.user.id);
  assert.equal(stopped.actor.email, ADMIN);
  assert.equal(stopped.actor.userId, admin.user.id);
  // The refused stop by B is not recorded as a run.stop.
  assert.equal(forRun.filter((e) => e.action === 'run.stop').length, 1);

  const byAction = await apiAdmin('/api/sim/admin/audit?action=run.stop');
  assert.ok(byAction.body.items.every((e) => e.action === 'run.stop'));
  assert.ok(byAction.body.items.some((e) => e.target?.id === runId));
});

t('AC-38: per-user quota 429, CLI exit 7, failed run with cleanupOnFailure:false counts', async () => {
  const q = await team.login('quota@team.test');
  const api = team.as(q.token);
  const config = loadGolden('sim-rest');

  // Runs are started one after another: concurrent network creation is not what this test is about.
  const r1 = await createRun(api, config);
  let r2;
  try {
    await team.waitForStatus(api, r1, ['running', 'degraded'], 150000);
    r2 = await createRun(api, config);
    await team.waitForStatus(api, r2, ['running', 'degraded'], 150000);
    const third = await api('/api/sim/runs', { method: 'POST', body: { config } });
    assert.equal(third.status, 429, JSON.stringify(third.body));
    assert.equal(third.body.code, 'quota-exceeded');
    assert.equal(third.body.limit, 2);
    assert.equal(third.body.active, 2);

    const file = join(tmp, 'quota.yaml');
    writeFileSync(file, YAML.stringify(config));
    const home = makeHome('home-quota', q.token);
    const cli = await runCli(['up', file, '--detach', '--server', team.stack.adminUrl], home);
    assert.equal(cli.code, 7, cli.out);
  } finally {
    for (const id of [r1, r2].filter(Boolean)) {
      const s = await api(`/api/sim/runs/${id}/stop`, { method: 'POST', body: {} });
      assert.equal(s.status, 200, JSON.stringify(s.body));
    }
  }
  let me = await api('/api/sim/me');
  assert.equal(me.body.quota.activeRuns, 0, JSON.stringify(me.body));

  // A failed run whose resources are kept (cleanupOnFailure: false) keeps occupying the quota.
  const failing = loadGolden('sim-rest', {
    run: { cleanupOnFailure: false },
    services: { 'store-api': { entrypoint: ['sh', '-c', 'exit 1'], failFast: true, startupTimeout: '20s' } },
  });
  const failedId = await createRun(api, failing);
  let extra;
  try {
    const failed = await team.waitForStatus(api, failedId, ['failed'], 150000);
    assert.equal(failed.cleanup, 'skipped');
    me = await api('/api/sim/me');
    assert.equal(me.body.quota.activeRuns, 1, JSON.stringify(me.body));
    assert.equal(me.body.quota.maxRuns, 2);

    extra = await createRun(api, config);
    const over = await api('/api/sim/runs', { method: 'POST', body: { config } });
    assert.equal(over.status, 429, JSON.stringify(over.body));
    assert.equal(over.body.code, 'quota-exceeded');
    assert.equal(over.body.active, 2);
  } finally {
    if (extra) await api(`/api/sim/runs/${extra}/stop`, { method: 'POST', body: {} }).catch(() => {});
    // Remove the kept containers/networks of the failed run (marks cleanup done).
    await team.stack.server.ctx.controller.prune(failedId).catch(() => {});
  }
  me = await api('/api/sim/me');
  assert.equal(me.body.quota.activeRuns, 0, JSON.stringify(me.body));
  assert.equal(
    team.stack.docker(['ps', '-aq', '--filter', `label=io.aircode.sim.run=${failedId}`]).trim(),
    '',
    'failed run resources pruned',
  );
});

t('AC-43: AUTH_MODE=none refuses a non-loopback HOST; local stack serves the local admin', async () => {
  assert.throws(() => loadServerConfig({ AUTH_MODE: 'none', HOST: '0.0.0.0' }), /loopback/);
  const local = await startStack({ authMode: 'none' });
  try {
    const me = await local.api('/api/sim/me');
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.deepEqual(me.body.user, { id: 'local', email: 'local@localhost', name: 'local', role: 'admin' });
    assert.equal(me.body.server.authMode, 'none');
    // No credentials required in local mode.
    assert.equal((await local.api('/api/sim/runs')).status, 200);
  } finally {
    await local.stop();
  }
});
