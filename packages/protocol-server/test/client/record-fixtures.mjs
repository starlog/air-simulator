#!/usr/bin/env node
// Records real Protocol Server API responses for the client render tests.
//
// Usage (manual; needs Docker, the proxy image and the golden fixture images, plus the test MongoDB):
//   node scripts/test-mongo.mjs
//   AIRSIM_E2E=1 node packages/protocol-server/test/client/record-fixtures.mjs
//
// Boots a real team-mode stack (test/e2e/helpers.js startStack() through team-helpers.js startTeamStack()
// with the fake OIDC provider, so users are real { id, email } documents), starts the golden sim-rest run,
// generates traffic through store-web /call, pushes a temporary image tag through the image upload API
// (the CLI `airsim image push`), saves the baseline 'store-v2' twice, waits for heartbeats and writes the
// JSON bodies of the GET responses the GUI uses to test/client/fixtures/<name>.json as
//   { "_recorded": { "at", "request" }, "body": <response JSON> }.
// Values (run ids, timestamps, image ids) are kept as recorded. Any non-2xx response aborts the recording.
// Everything it created is cleaned up (run stopped, temporary tag deleted, stack stopped).
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';
import { E2E, GOLDEN_DIR, REPO_ROOT, docker, loadGolden } from '../e2e/helpers.js';
import { startTeamStack } from '../e2e/team-helpers.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(here, 'fixtures');
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
const ADMIN = 'admin@team.test';
const OWNER = 'alice@team.test';
const BASELINE = 'store-v2';
const SRC_IMAGE = 'aircode/store-api:3.6.0-dev.2';
const OLD_IMAGE = 'aircode/store-api:3.4.1';
const sfx = randomBytes(3).toString('hex');
const TMP_TAG = `aircode/store-api:rec-${sfx}`;
const HEARTBEAT_WAIT_MS = 12000;
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[record]', ...a);

if (!E2E) {
  console.error('record-fixtures: set AIRSIM_E2E=1 (needs Docker, aircode/air-proxy:0.1.0 and the golden images).');
  process.exit(2);
}

/** Runs the CLI with HOME pointing to `home` (token in ~/.airsim/config.json). */
function runCli(args, home, cwd) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, DOCKER_CONFIG: process.env.DOCKER_CONFIG || join(homedir(), '.docker') };
  delete env.AIRSIM_TOKEN;
  delete env.AIRSIM_SERVER;
  return new Promise((done) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { out += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 300000);
    p.on('close', (code) => { clearTimeout(timer); done({ code, out }); });
  });
}

/** Throws unless the response is 2xx. */
function ok2xx(label, r) {
  if (r.status < 200 || r.status > 299) {
    throw new Error(`${label}: HTTP ${r.status} ${typeof r.body === 'string' ? r.body : JSON.stringify(r.body)}`);
  }
  return r;
}

/** Baseline YAML: the golden sim-rest text (variables kept) with compat.yaml inlined (no local refs). */
function baselineText(revisionNote) {
  const raw = YAML.parse(readFileSync(join(GOLDEN_DIR, 'sim-rest.yaml'), 'utf8'));
  if (typeof raw.compatFile === 'string') {
    raw.compat = YAML.parse(readFileSync(resolve(GOLDEN_DIR, raw.compatFile), 'utf8'));
    delete raw.compatFile;
  }
  return `# ${revisionNote}\n${YAML.stringify(raw)}`;
}

const tmp = mkdtempSync(join(tmpdir(), 'airsim-record-fixtures-'));
let team = null;
let api = null;
let runId = null;
let tagged = false;
let pushed = false;
let exitCode = 0;

try {
  log('starting team stack');
  team = await startTeamStack({ admins: [ADMIN], domains: ['team.test'] });
  const owner = await team.login(OWNER, { name: 'Alice', tokenName: 'record-fixtures' });
  if (!owner.token) throw new Error('login failed');
  api = team.as(owner.token);
  const home = join(tmp, 'home');
  mkdirSync(join(home, '.airsim'), { recursive: true });
  writeFileSync(join(home, '.airsim', 'config.json'), JSON.stringify({ server: team.stack.adminUrl, token: owner.token }), { mode: 0o600 });

  // 1. The golden sim-rest run.
  const goldenConfig = loadGolden('sim-rest');
  const created = ok2xx('POST /runs', await api('/api/sim/runs', { method: 'POST', body: { config: goldenConfig } }));
  runId = created.body.runId;
  log('run', runId);
  await team.waitForStatus(api, runId, ['running', 'degraded'], 180000);

  // 2. Traffic through store-web /call.
  const runDoc = ok2xx('GET /runs/:id', await api(`/api/sim/runs/${enc(runId)}`)).body;
  const web = (runDoc.expose || []).find((e) => e.serviceId === 'store-web' && e.port === 3000);
  if (!web) throw new Error('no store-web expose entry');
  const traffic = [
    ['GET', '/v2/categories'],
    ['GET', '/v2/products/p1'],
    ['POST', '/v2/orders/o1/payments', { amount: 10 }],
    ['DELETE', '/v2/products/p1'],
  ];
  for (const [method, path, body] of traffic) {
    const u = new URL('/call', web.url);
    u.searchParams.set('method', method);
    u.searchParams.set('path', path);
    if (body !== undefined) u.searchParams.set('body', JSON.stringify(body));
    const res = await fetch(u);
    log('call', method, path, '->', res.status, (await res.text()).slice(0, 120));
  }

  // 3. Temporary tag pushed through the upload API (CLI). It first points to 3.4.1 and is then moved to
  //    3.6.0-dev.2 so the registry records a tag history entry.
  docker(['tag', OLD_IMAGE, TMP_TAG]);
  tagged = true;
  let r = await runCli(['image', 'push', TMP_TAG], home, tmp);
  if (r.code !== 0) throw new Error(`image push (1): ${r.out}`);
  pushed = true;
  docker(['tag', SRC_IMAGE, TMP_TAG]);
  r = await runCli(['image', 'push', TMP_TAG], home, tmp);
  if (r.code !== 0) throw new Error(`image push (2): ${r.out}`);
  log('pushed', TMP_TAG);

  // 4. Baseline 'store-v2' saved twice.
  ok2xx('POST /baselines', await api('/api/sim/baselines', {
    method: 'POST',
    body: { name: BASELINE, description: 'Online Store API 2.0.0 golden run', config: baselineText('revision 1'), note: 'first' },
  }));
  ok2xx('PUT /baselines/store-v2', await api(`/api/sim/baselines/${enc(BASELINE)}`, {
    method: 'PUT',
    body: { config: baselineText('revision 2'), note: 'second' },
  }));

  // 5. Heartbeats and metric flushes.
  log(`waiting ${HEARTBEAT_WAIT_MS / 1000}s for heartbeats`);
  await sleep(HEARTBEAT_WAIT_MS);

  // 6. Recorded responses.
  const ops = 'serviceId,operationKey,decision,statusClass,direction';
  const gets = [
    ['me', '/api/sim/me'],
    ['runs', '/api/sim/runs'],
    ['run', `/api/sim/runs/${enc(runId)}`],
    ['run-metrics-service', `/api/sim/runs/${enc(runId)}/metrics?step=5s&groupBy=serviceId`],
    ['run-metrics-ops', `/api/sim/runs/${enc(runId)}/metrics?step=5s&groupBy=${ops}`],
    ['run-metrics-peers', `/api/sim/runs/${enc(runId)}/metrics?step=5s&groupBy=serviceId,peer,direction`],
    ['run-coverage', `/api/sim/runs/${enc(runId)}/coverage`],
    ['service-plan', `/api/sim/runs/${enc(runId)}/services/store-api/plan`],
    ['events-open', `/api/sim/runs/${enc(runId)}/events?phase=open`],
    ['images', '/api/sim/images'],
    ['image-detail', `/api/sim/images/${enc(TMP_TAG)}`],
    ['baselines', '/api/sim/baselines'],
    ['baseline', `/api/sim/baselines/${enc(BASELINE)}`],
    ['baseline-rev1', `/api/sim/baselines/${enc(BASELINE)}@1`],
  ];
  const files = {};
  for (const [name, path] of gets) {
    const res = ok2xx(`GET ${path}`, await api(path));
    files[name] = { _recorded: { at: new Date().toISOString(), request: `GET ${path}` }, body: res.body };
  }
  // The POST /runs response of the golden run (used by forms that start runs).
  files.run._recorded.create = { request: 'POST /api/sim/runs', status: created.status, body: created.body };

  const preview = ok2xx('POST /plans/preview', await api('/api/sim/plans/preview', { method: 'POST', body: { config: goldenConfig } }));
  files['plan-preview'] = {
    _recorded: { at: new Date().toISOString(), request: 'POST /api/sim/plans/preview', requestBody: 'examples/golden-store/sim-rest.yaml (compat inlined)' },
    body: preview.body,
  };

  mkdirSync(OUT_DIR, { recursive: true });
  for (const [name, doc] of Object.entries(files)) {
    writeFileSync(join(OUT_DIR, `${name}.json`), `${JSON.stringify(doc, null, 2)}\n`);
    log('wrote', `fixtures/${name}.json`);
  }
} catch (err) {
  console.error('[record] failed:', err?.stack || err);
  exitCode = 1;
} finally {
  if (api && runId) {
    try { await api(`/api/sim/runs/${enc(runId)}/stop`, { method: 'POST', body: {} }); } catch { /* ignore */ }
  }
  if (api && pushed) {
    try { await api(`/api/sim/images/${enc(TMP_TAG)}`, { method: 'DELETE' }); } catch { /* ignore */ }
  }
  if (tagged) {
    try { docker(['image', 'rm', TMP_TAG]); } catch { /* already gone */ }
  }
  if (team) {
    try { await team.stop(); } catch (e) { console.error('[record] stack stop:', e?.message || e); }
  }
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(exitCode);
