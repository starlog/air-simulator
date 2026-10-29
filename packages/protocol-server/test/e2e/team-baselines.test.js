// Server baselines with variables, image drift and pin (AC-41) and expose ports (AC-40) in team mode.
// Docker + MongoDB; runs only with AIRSIM_E2E=1.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { E2E, REPO_ROOT, GOLDEN_DIR, loadGolden, docker } from './helpers.js';
import { startTeamStack, freePort } from './team-helpers.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
const ADMIN = 'admin@team.test';
const sfx = randomBytes(3).toString('hex');
const BASELINE = `store-v2-${sfx}`;
const TMP_TAG = `aircode/store-web:e2e-${sfx}`; // temporary tag referenced by the baseline
const WEB_IMAGE = 'aircode/store-web:5.0.0-rc.2';
const OTHER_IMAGE = 'aircode/store-api:3.6.0';

let team;
let tmp;
let a; // member A (baseline maintainer)
let b; // member B
let admin;
const homes = {};
const runIds = [];

function runCli(args, home) {
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.AIRSIM_TOKEN;
  delete env.AIRSIM_SERVER;
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: tmp, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let stdout = '';
    p.stdout.on('data', (d) => { out += d; stdout += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 120000);
    p.on('close', (code) => { clearTimeout(timer); resolve({ code, out, stdout }); });
  });
}

function makeHome(name, token) {
  const home = join(tmp, name);
  mkdirSync(join(home, '.airsim'), { recursive: true });
  writeFileSync(join(home, '.airsim', 'config.json'), JSON.stringify({ server: team.stack.adminUrl, token }), { mode: 0o600 });
  return home;
}

const target = (runId, svc) => docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
  '--filter', `label=io.aircode.sim.service=${svc}`, '--filter', 'label=io.aircode.sim.role=target']).trim();

/** Extracts the run id from "Run 생성: <id>". */
function runIdFrom(out) {
  const m = /Run 생성:\s*(\S+)/.exec(out);
  assert.ok(m, `run id in CLI output: ${out}`);
  runIds.push(m[1]);
  return m[1];
}

async function stopRun(api, runId) {
  try {
    await api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
  } catch { /* ignore */ }
}

before(async () => {
  if (!E2E) return;
  tmp = mkdtempSync(join(tmpdir(), 'airsim-e2e-baselines-'));
  docker(['tag', WEB_IMAGE, TMP_TAG]);
  team = await startTeamStack({ admins: [ADMIN], domains: ['team.test'], overrides: { userMaxRuns: 4 } });
  a = await team.login(`bl-a-${sfx}@team.test`);
  b = await team.login(`bl-b-${sfx}@team.test`);
  admin = await team.login(ADMIN);
  homes.a = makeHome('home-a', a.token);
  homes.b = makeHome('home-b', b.token);
});

after(async () => {
  if (team) {
    const api = team.as(admin?.token ?? '');
    for (const id of runIds) await stopRun(api, id);
    await team.stop();
  }
  try { docker(['rmi', TMP_TAG]); } catch { /* already gone */ }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

t('AC-41: baseline revisions, --set/--image overlay, image drift warning, --pin, maintainer-only PUT', async () => {
  const apiA = team.as(a.token);
  // Copy of the golden config with a variable tag on store-api and a temporary (recorded) tag on store-web.
  let text = readFileSync(join(GOLDEN_DIR, 'sim-rest.yaml'), 'utf8');
  assert.ok(text.includes('${STORE_API_IMAGE:-aircode/store-api:3.4.1}'));
  text = text.replace('${STORE_API_IMAGE:-aircode/store-api:3.4.1}', 'aircode/store-api:${STORE_TAG:-3.4.1}');
  assert.ok(text.includes(WEB_IMAGE));
  text = text.replace(WEB_IMAGE, TMP_TAG);
  copyFileSync(join(GOLDEN_DIR, 'compat.yaml'), join(tmp, 'compat.yaml'));
  writeFileSync(join(tmp, 'sim-rest.yaml'), text);

  const p1 = await runCli(['baseline', 'push', BASELINE, 'sim-rest.yaml', '--note', 'first'], homes.a);
  assert.equal(p1.code, 0, p1.out);
  assert.match(p1.out, /리비전 1/);
  const p2 = await runCli(['baseline', 'push', BASELINE, 'sim-rest.yaml', '--note', 'second'], homes.a);
  assert.equal(p2.code, 0, p2.out);
  assert.match(p2.out, /리비전 2/);

  const got = await apiA(`/api/sim/baselines/${BASELINE}`);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(got.body.revision, 2);
  assert.ok(got.body.config.includes('${STORE_TAG:-3.4.1}'), 'variables stay in the stored config');
  const recordedId = got.body.imageIds[TMP_TAG];
  assert.match(recordedId, /^sha256:/);
  assert.equal(recordedId, docker(['image', 'inspect', '-f', '{{.Id}}', TMP_TAG]).trim());

  // Run 1: variables + image override, no drift yet.
  const up1 = await runCli(['up', '--baseline', BASELINE, '--set', 'STORE_TAG=3.4.1-drift',
    '--image', 'store-api=aircode/store-api:3.6.0-dev.2', '--detach'], homes.a);
  assert.equal(up1.code, 0, up1.out);
  assert.ok(!up1.out.includes('baseline-image-drift'), up1.out);
  const run1 = runIdFrom(up1.out);
  const doc1 = await team.waitForStatus(apiA, run1, ['running', 'degraded']);
  assert.deepEqual({ name: doc1.baseline.name, revision: doc1.baseline.revision }, { name: BASELINE, revision: 2 });
  assert.equal(doc1.config.overlay.images['store-api'], 'aircode/store-api:3.6.0-dev.2');
  const api1 = doc1.config.services.find((s) => s.id === 'store-api');
  assert.equal(api1.image, 'aircode/store-api:3.6.0-dev.2');

  // Retag the temporary tag to another image -> drift.
  docker(['tag', OTHER_IMAGE, TMP_TAG]);
  const otherId = docker(['image', 'inspect', '-f', '{{.Id}}', TMP_TAG]).trim();
  assert.notEqual(otherId, recordedId);

  const up2 = await runCli(['up', '--baseline', BASELINE, '--image', 'store-api=aircode/store-api:3.6.0-dev.2', '--detach', '--json'], homes.a);
  assert.equal(up2.code, 0, up2.out);
  const created2 = JSON.parse(up2.stdout);
  runIds.push(created2.runId);
  const drift = (created2.warnings || []).find((w) => w.code === 'baseline-image-drift');
  assert.ok(drift, JSON.stringify(created2.warnings));
  assert.equal(drift.ref, TMP_TAG);
  assert.equal(drift.recordedId, recordedId);
  assert.equal(drift.currentId, otherId);
  await stopRun(apiA, created2.runId);

  // --pin: the recorded image id is used for the target.
  const up3 = await runCli(['up', '--baseline', BASELINE, '--image', 'store-api=aircode/store-api:3.6.0-dev.2', '--pin', '--detach', '--json'], homes.a);
  assert.equal(up3.code, 0, up3.out);
  const created3 = JSON.parse(up3.stdout);
  runIds.push(created3.runId);
  assert.ok((created3.warnings || []).some((w) => w.code === 'baseline-image-drift'), 'pin still reports drift');
  await team.waitForStatus(apiA, created3.runId, ['running', 'degraded']);
  const webTarget = target(created3.runId, 'store-web');
  assert.ok(webTarget, 'store-web target container');
  assert.equal(docker(['inspect', '-f', '{{.Image}}', webTarget]).trim(), recordedId);

  // Member B is not a maintainer: PUT -> 403, CLI exit 6.
  const put = await team.as(b.token)(`/api/sim/baselines/${BASELINE}`, { method: 'PUT', body: { config: got.body.config } });
  assert.equal(put.status, 403, JSON.stringify(put.body));
  assert.equal(put.body.code, 'forbidden');
  const pushB = await runCli(['baseline', 'push', BASELINE, 'sim-rest.yaml'], homes.b);
  assert.equal(pushB.code, 6, pushB.out);
  const after2 = await apiA(`/api/sim/baselines/${BASELINE}`);
  assert.equal(after2.body.revision, 2, 'no new revision from B');

  // Stash for AC-40 (runs 1 and 3 come from the same baseline).
  globalThis.__e2eBaselineRuns = [run1, created3.runId];
});

t('AC-40: automatic expose ports differ between runs; hostPort is admin-only', async () => {
  const apiA = team.as(a.token);
  const [r1, r2] = globalThis.__e2eBaselineRuns || [];
  assert.ok(r1 && r2, 'AC-41 test provides two runs from the same baseline');
  const ports = [];
  for (const id of [r1, r2]) {
    const st = await runCli(['status', id, '--json'], homes.a);
    assert.equal(st.code, 0, st.out);
    const shown = JSON.parse(st.stdout);
    const e = shown.expose.find((x) => x.serviceId === 'store-web');
    assert.ok(e, st.out);
    const m = /:(\d+)(\/|$)/.exec(e.url);
    assert.ok(m, `expose url: ${e.url}`);
    ports.push(Number(m[1]));
  }
  assert.notEqual(ports[0], ports[1], `distinct ports: ${ports}`);
  for (const id of [r1, r2]) await stopRun(apiA, id);

  // hostPort in a member config -> 400 config-invalid; admin is allowed.
  const hostPort = await freePort();
  const withHostPort = () => loadGolden('sim-rest', (c) => {
    c.run = { ...(c.run || {}), allowUnsafe: true };
    c.services.find((s) => s.id === 'store-web').expose = [{ port: 3000, hostPort }];
    return c;
  });
  const bad = await team.as(a.token)('/api/sim/runs', { method: 'POST', body: { config: withHostPort() } });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.equal(bad.body.code, 'config-invalid');
  assert.ok(JSON.stringify(bad.body.errors).includes('hostPort'), JSON.stringify(bad.body.errors));
  assert.ok(JSON.stringify(bad.body.errors).includes('admin-only'), JSON.stringify(bad.body.errors));

  const apiAdmin = team.as(admin.token);
  const ok = await apiAdmin('/api/sim/runs', { method: 'POST', body: { config: withHostPort() } });
  assert.equal(ok.status, 202, JSON.stringify(ok.body));
  runIds.push(ok.body.runId);
  try {
    await team.waitForStatus(apiAdmin, ok.body.runId, ['running', 'degraded']);
    const doc = (await apiAdmin(`/api/sim/runs/${ok.body.runId}`)).body;
    assert.equal(doc.expose.find((x) => x.serviceId === 'store-web').hostPort ?? hostPort, hostPort);
  } finally {
    await stopRun(apiAdmin, ok.body.runId);
  }
});
