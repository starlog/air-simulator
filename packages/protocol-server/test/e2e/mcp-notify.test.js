// M4 acceptance: MCP tool flow (AC-P2-10) and Slack notifications (AC-P2-11), docs/m4-contracts.md §S3, §S4, §L.
// Docker + MongoDB; runs only with AIRSIM_E2E=1.
//
// AC-P2-10: an SDK Client talks to the stack's /api/sim/mcp over Streamable HTTP and, through `airsim mcp`, over
// stdio: sim_preview_plan -> sim_start_run (sim-rest) -> traffic -> sim_query_events (trace filter) ->
// sim_get_coverage -> sim_stop_run. In google mode another member's sim_stop_run fails with the REST error body.
// AC-P2-11: baselines carry a Slack webhook pointing at an in-process fake Slack server (SIM_NOTIFY_ALLOW_HTTP=true):
// a failing run (missing image), a conformance failure (drift image), a baseline save and a new Designer version each
// produce exactly one message; during a webhook outage the message is retried 3 times (4 attempts) and audited as
// notify.failed while the run keeps working.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { E2E, REPO_ROOT, loadGolden, docker } from './helpers.js';
import { startTeamStack } from './team-helpers.js';
import { loadDesignerFixtures } from '../helpers/designer-fixtures.js';
import { MCP_TOOL_NAMES } from '../../server/mcp/index.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
const ADMIN = 'admin@team.test';
const ALICE = 'alice@team.test';
const BOB = 'bob@team.test';
const SFX = randomBytes(3).toString('hex');
const DRIFT_IMAGE = 'aircode/store-api:3.4.1-drift';
const MISSING_IMAGE = `aircode/store-api:e2e-missing-${SFX}`;
const PRODUCT_OP = 'GET /products/{productId}';
const REVIEWS = 'GET /products/{productId}/reviews';
const POST_REVIEWS = 'POST /products/{productId}/reviews';
const TERMINAL = new Set(['stopped', 'failed']);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Team stacks still running (stopped in after()). */
const stacks = new Set();
let tmpHome;

before(() => {
  if (!E2E) return;
  tmpHome = mkdtempSync(join(tmpdir(), 'airsim-e2e-mcp-'));
});

after(async () => {
  for (const s of stacks) {
    try { await s.stop(); } catch { /* ignore */ }
  }
  stacks.clear();
  if (tmpHome) rmSync(tmpHome, { recursive: true, force: true });
});

async function startTeam(overrides) {
  const team = await startTeamStack({ admins: [ADMIN], domains: ['team.test'], overrides: { userMaxRuns: 4, ...overrides } });
  stacks.add(team);
  return team;
}

async function stopTeam(team) {
  if (!team || !stacks.has(team)) return;
  stacks.delete(team);
  await team.stop();
}

async function poll(fn, timeoutMs, what, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${what}`);
}

/** GET store-web /call through its expose URL (team mode: the run is read with the bearer token). */
async function webCall(api, runId, method, path, headers = {}) {
  const run = (await api(`/api/sim/runs/${runId}`)).body;
  const web = (run.expose || []).find((x) => x.serviceId === 'store-web' && x.port === 3000);
  assert.ok(web?.url, `store-web expose URL: ${JSON.stringify(run.expose)}`);
  const u = new URL('/call', web.url);
  u.searchParams.set('method', method);
  u.searchParams.set('path', path);
  const res = await fetch(u, { headers });
  const body = await res.json();
  return { status: res.status, body };
}

async function stopRunRest(api, runId) {
  try {
    const r = (await api(`/api/sim/runs/${runId}`)).body;
    if (r?.status && !TERMINAL.has(r.status)) await api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} });
  } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------------------------
// MCP clients

/** SDK Client over Streamable HTTP to /api/sim/mcp with a bearer PAT. */
async function httpClient(team, token) {
  const transport = new StreamableHTTPClientTransport(new URL('/api/sim/mcp', team.stack.adminUrl), {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'e2e-mcp-http', version: '0.0.0' });
  await client.connect(transport);
  return { client, stderr: () => '' };
}

/** SDK Client over stdio to `airsim mcp` (the CLI bridge) with the PAT in AIRSIM_TOKEN. */
async function stdioClient(team, token) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI, 'mcp'],
    env: {
      PATH: process.env.PATH,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      AIRSIM_SERVER: team.stack.adminUrl,
      AIRSIM_TOKEN: token,
    },
    stderr: 'pipe',
  });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 'e2e-mcp-stdio', version: '0.0.0' });
  await client.connect(transport);
  return { client, stderr: () => stderr };
}

/** Calls a tool and parses its JSON text content. */
async function tool(client, name, args) {
  const res = await client.callTool({ name, arguments: args });
  assert.ok(Array.isArray(res.content) && res.content[0]?.type === 'text', `${name}: ${JSON.stringify(res)}`);
  return { isError: res.isError === true, body: JSON.parse(res.content[0].text) };
}

/**
 * The AC-P2-10 flow over one transport: preview -> start -> traffic -> query (trace) -> coverage -> stop,
 * with another member's stop refused.
 */
async function mcpFlow(team, label, connect) {
  const alice = await team.login(ALICE, { tokenName: `e2e-mcp-${label}` });
  const bob = await team.login(BOB, { tokenName: `e2e-mcp-${label}` });
  const apiA = team.as(alice.token);
  const a = await connect(team, alice.token);
  const b = await connect(team, bob.token);
  let runId = null;
  try {
    const listed = await a.client.listTools();
    assert.deepEqual(listed.tools.map((x) => x.name).sort(), [...MCP_TOOL_NAMES].sort());

    // sim_preview_plan: the same preview as POST /api/sim/plans/preview.
    const config = loadGolden('sim-rest');
    const preview = await tool(a.client, 'sim_preview_plan', { config });
    assert.equal(preview.isError, false, JSON.stringify(preview.body));
    assert.deepEqual(preview.body.services.map((s) => s.serviceId).sort(), ['store-api', 'store-db', 'store-web']);
    const pv = preview.body.services.find((s) => s.serviceId === 'store-api');
    const serve = pv.serves.find((s) => s.T);
    assert.equal(serve?.S, '1.1.0', JSON.stringify(pv.serves));
    assert.equal(serve.T, '2.0.0');
    assert.ok(pv.operations.some((o) => o.key === PRODUCT_OP), JSON.stringify(pv.operations.map((o) => o.key)));
    const restPreview = await apiA('/api/sim/plans/preview', { method: 'POST', body: { config } });
    assert.equal(restPreview.status, 200, JSON.stringify(restPreview.body));
    assert.deepEqual(preview.body.services.map((s) => s.operations.length), restPreview.body.services.map((s) => s.operations.length));
    // Nothing was started by the preview.
    const none = await tool(a.client, 'sim_list_runs', {});
    assert.deepEqual(none.body.items.filter((r) => !TERMINAL.has(r.status)), []);

    // sim_start_run (sim-rest) -> { runId, warnings }.
    const started = await tool(a.client, 'sim_start_run', { config, name: `mcp-${label}-${SFX}` });
    assert.equal(started.isError, false, JSON.stringify(started.body));
    runId = started.body.runId;
    assert.match(runId, /\S/);
    assert.ok(Array.isArray(started.body.warnings), JSON.stringify(started.body));
    await team.waitForStatus(apiA, runId, ['running']);

    const got = await tool(a.client, 'sim_get_run', { runId });
    assert.equal(got.isError, false, JSON.stringify(got.body));
    assert.equal(got.body.runId, runId);
    assert.equal(got.body.status, 'running');
    assert.equal(got.body.name, `mcp-${label}-${SFX}`);
    assert.equal(got.body.owner?.email, ALICE);
    // sim_list_runs follows the REST owner default: the owner sees the run, another member does not.
    const mine = await tool(a.client, 'sim_list_runs', { status: 'running' });
    assert.ok(mine.body.items.some((r) => r.runId === runId), JSON.stringify(mine.body.items));
    const theirs = await tool(b.client, 'sim_list_runs', {});
    assert.ok(!theirs.body.items.some((r) => r.runId === runId), JSON.stringify(theirs.body.items));

    // Traffic: one call with a known trace id, one with another trace.
    const traceId = randomUUID();
    const c1 = await webCall(apiA, runId, 'GET', '/v2/products/p-1001', { 'x-air-trace-id': traceId });
    assert.equal(c1.status, 200, JSON.stringify(c1.body));
    assert.ok(Number.isInteger(c1.body.status), JSON.stringify(c1.body));
    const c2 = await webCall(apiA, runId, 'GET', '/v2/products/p-1001', { 'x-air-trace-id': randomUUID() });
    assert.equal(c2.status, 200, JSON.stringify(c2.body));

    // sim_query_events with the trace filter: the whole chain of that request and nothing else.
    let traced = [];
    await poll(async () => {
      const q = await tool(a.client, 'sim_query_events', { runId, filter: { trace: traceId }, limit: 200 });
      assert.equal(q.isError, false, JSON.stringify(q.body));
      traced = q.body.items;
      return traced.some((e) => e.serviceId === 'store-api' && e.direction === 'ingress')
        && traced.some((e) => e.serviceId === 'store-web' && e.direction === 'egress')
        && traced.some((e) => e.serviceId === 'store-web' && e.direction === 'ingress');
    }, 30000, `trace ${traceId} events`).catch((err) => {
      throw new Error(`${err.message}: ${JSON.stringify(traced.map((e) => [e.serviceId, e.direction, e.traceId]))}`);
    });
    for (const e of traced) assert.equal(e.traceId, traceId, JSON.stringify(e));
    const apiIn = traced.find((e) => e.serviceId === 'store-api' && e.direction === 'ingress');
    assert.equal(apiIn.operationKey, PRODUCT_OP, JSON.stringify(apiIn));
    assert.match(apiIn.request?.path ?? '', /\/products\/p-1001/);
    const all = await tool(a.client, 'sim_query_events', { runId, limit: 200 });
    assert.ok(all.body.items.length > traced.length, `unfiltered ${all.body.items.length} > traced ${traced.length}`);
    assert.ok(all.body.items.some((e) => e.traceId && e.traceId !== traceId), 'other traces exist');
    const narrow = await tool(a.client, 'sim_query_events', { runId, filter: { trace: traceId, service: 'store-api' }, limit: 1 });
    assert.equal(narrow.body.items.length, 1, JSON.stringify(narrow.body));
    assert.equal(narrow.body.items[0].serviceId, 'store-api');

    // sim_get_coverage for store-api counts the calls.
    let cov;
    await poll(async () => {
      cov = await tool(a.client, 'sim_get_coverage', { runId, serviceId: 'store-api' });
      assert.equal(cov.isError, false, JSON.stringify(cov.body));
      return (cov.body.items.find((i) => i.operationKey === PRODUCT_OP)?.calls ?? 0) >= 2;
    }, 20000, 'coverage calls').catch((err) => {
      throw new Error(`${err.message}: ${JSON.stringify(cov?.body)}`);
    });
    assert.ok(cov.body.items.length > 1);
    assert.ok(cov.body.items.every((i) => i.serviceId === 'store-api'), JSON.stringify(cov.body.items.map((i) => i.serviceId)));

    // Another member's stop fails with the REST error body; the run keeps running.
    const denied = await tool(b.client, 'sim_stop_run', { runId });
    assert.equal(denied.isError, true, JSON.stringify(denied.body));
    assert.equal(denied.body.code, 'forbidden');
    assert.equal(denied.body.status, 403);
    assert.equal((await apiA(`/api/sim/runs/${runId}`)).body.status, 'running');

    // The owner's sim_stop_run stops it.
    const stopped = await tool(a.client, 'sim_stop_run', { runId });
    assert.equal(stopped.isError, false, JSON.stringify(stopped.body));
    await team.waitForStatus(apiA, runId, ['stopped'], 120000);
    const after1 = await tool(a.client, 'sim_get_run', { runId });
    assert.equal(after1.body.status, 'stopped');

    // Unknown runs: REST 404 body as a tool error.
    const missing = await tool(a.client, 'sim_get_run', { runId: `nope-${SFX}` });
    assert.equal(missing.isError, true);
    assert.equal(missing.body.status, 404, JSON.stringify(missing.body));
  } finally {
    await a.client.close().catch(() => {});
    await b.client.close().catch(() => {});
    if (runId) await stopRunRest(apiA, runId);
  }
  return { stderr: a.stderr() + b.stderr() };
}

let mcpTeam = null;

t('AC-P2-10: MCP over Streamable HTTP: preview -> start -> traffic -> query(trace) -> coverage -> stop; others cannot stop', async () => {
  mcpTeam = await startTeam();
  // GET is not served by the stateless endpoint (POST only); unauthenticated requests are refused.
  const unauth = await fetch(`${mcpTeam.stack.adminUrl}/api/sim/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
  assert.equal(unauth.status, 401);
  await mcpFlow(mcpTeam, 'http', httpClient);
});

t('AC-P2-10: the same flow through the `airsim mcp` stdio bridge', async () => {
  assert.ok(mcpTeam, 'team stack of the HTTP test');
  try {
    const { stderr } = await mcpFlow(mcpTeam, 'stdio', stdioClient);
    assert.equal(stderr.includes('오류'), false, stderr);
  } finally {
    const team = mcpTeam;
    mcpTeam = null;
    await stopTeam(team);
  }
});

// ---------------------------------------------------------------------------------------------
// AC-P2-11: Slack notifications

/** In-process fake Slack incoming-webhook server; paths listed in `failing` answer 500. */
async function startFakeSlack() {
  const received = [];
  const failing = new Set();
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch { /* raw */ }
      const failed = failing.has(req.url);
      received.push({ method: req.method, path: req.url, contentType: req.headers['content-type'], body, raw, at: Date.now(), failed });
      if (failed) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('internal_error');
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    received,
    failing,
    url: (name) => `${base}/hooks/${name}`,
    at: (name) => received.filter((m) => m.path === `/hooks/${name}`),
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

const textOf = (m) => m.body?.text ?? '';

/** Asserts the Slack payload shape { text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] }. */
function assertSlackShape(m) {
  assert.equal(m.method, 'POST');
  assert.match(m.contentType ?? '', /application\/json/);
  assert.equal(typeof m.body?.text, 'string', m.raw);
  assert.deepEqual(m.body.blocks, [{ type: 'section', text: { type: 'mrkdwn', text: m.body.text } }]);
}

/** sim-rest with the conformance fixtures of the reviews operations (the drift image fails them). */
function driftConfig() {
  return loadGolden('sim-rest', (config) => {
    config.services.find((s) => s.id === 'store-api').image = DRIFT_IMAGE;
    config.conformance.fixtures.push(
      { operation: REVIEWS, request: { path: '/products/p-1001/reviews' } },
      { operation: POST_REVIEWS, request: { path: '/products/p-1001/reviews', body: { rating: 5, comment: 'ok' } } },
    );
    return config;
  });
}

async function conformance(api, runId) {
  const r = await api(`/api/sim/runs/${runId}/conformance`, { method: 'POST', body: { service: 'store-api' } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const { reportId } = r.body;
  const report = await poll(async () => {
    const rep = await api(`/api/sim/runs/${runId}/conformance/${reportId}`);
    return rep.status === 200 && rep.body.finishedAt ? rep.body : null;
  }, 120000, `conformance report ${reportId}`, 1000);
  return { reportId, report };
}

let notifyTeam = null;
let slack = null;
let alice = null;
let admin = null;
const FAIL_BL = `notify-fail-${SFX}`;
const DRIFT_BL = `notify-drift-${SFX}`;
let driftRunId = null;

async function createBaselineWithWebhook(api, name, config) {
  const created = await api('/api/sim/baselines', { method: 'POST', body: { name, config, note: 'notify e2e' } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const put = await api(`/api/sim/baselines/${name}/notify`, { method: 'PUT', body: { slack: { webhook: slack.url(name) } } });
  assert.equal(put.status, 200, JSON.stringify(put.body));
  assert.deepEqual(put.body, { name, notify: { slack: { webhook: slack.url(name) } } });
  const got = await api(`/api/sim/baselines/${name}`);
  assert.equal(got.status, 200, JSON.stringify(got.body));
  assert.equal(got.body.notify?.slack?.webhook, slack.url(name));
}

t('AC-P2-11: a failing run (missing image) sends exactly one Slack message', async () => {
  try { docker(['image', 'inspect', DRIFT_IMAGE]); } catch {
    throw new Error(`Missing image ${DRIFT_IMAGE}. Run \`bash examples/golden-store/fixtures/build.sh\`.`);
  }
  slack = await startFakeSlack();
  notifyTeam = await startTeam({ notifyAllowHttp: true, designerPollMs: 3000 });
  alice = await notifyTeam.login(ALICE, { tokenName: 'e2e-notify' });
  admin = await notifyTeam.login(ADMIN, { tokenName: 'e2e-notify' });
  const api = notifyTeam.as(alice.token);

  // http webhooks are accepted only because SIM_NOTIFY_ALLOW_HTTP=true; garbage is still refused.
  const config = loadGolden('sim-rest', { services: { 'store-api': { image: MISSING_IMAGE } } });
  await createBaselineWithWebhook(api, FAIL_BL, config);
  const bad = await api(`/api/sim/baselines/${FAIL_BL}/notify`, { method: 'PUT', body: { slack: { webhook: 'not a url' } } });
  assert.equal(bad.status, 400, JSON.stringify(bad.body));
  assert.equal(bad.body.code, 'invalid-request');

  const r = await api('/api/sim/runs', { method: 'POST', body: { baseline: FAIL_BL } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  const runId = r.body.runId;
  const failed = await notifyTeam.waitForStatus(api, runId, ['failed'], 120000);
  assert.equal(failed.error?.code, 'images-missing', JSON.stringify(failed.error));
  assert.deepEqual(failed.baseline && { name: failed.baseline.name, revision: failed.baseline.revision }, { name: FAIL_BL, revision: 1 });

  await poll(() => slack.at(FAIL_BL).length >= 1, 20000, 'run-failed Slack message');
  // Cleanup frames (status repeated with leftovers) must not notify again.
  await sleep(4000);
  const msgs = slack.at(FAIL_BL);
  assert.equal(msgs.length, 1, JSON.stringify(msgs.map(textOf)));
  assertSlackShape(msgs[0]);
  assert.ok(textOf(msgs[0]).includes(runId), textOf(msgs[0]));
  assert.ok(textOf(msgs[0]).includes(`/#/runs/${runId}`), textOf(msgs[0]));
  assert.ok(textOf(msgs[0]).includes(notifyTeam.publicUrl), textOf(msgs[0]));
  assert.match(textOf(msgs[0]), /실패/);
  assert.equal(msgs[0].failed, false);
});

t('AC-P2-11: a conformance failure (drift image) sends exactly one Slack message', async () => {
  assert.ok(notifyTeam && slack, 'notify stack of the previous test');
  const api = notifyTeam.as(alice.token);
  await createBaselineWithWebhook(api, DRIFT_BL, driftConfig());
  const r = await api('/api/sim/runs', { method: 'POST', body: { baseline: DRIFT_BL } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  driftRunId = r.body.runId;
  await notifyTeam.waitForStatus(api, driftRunId, ['running']);
  assert.deepEqual(slack.at(DRIFT_BL), [], 'starting a run does not notify');

  const { reportId, report } = await conformance(api, driftRunId);
  assert.ok(report.summary?.failed > 0, JSON.stringify(report.summary));
  assert.ok(report.results.some((x) => x.status === 'failed' && x.reason === 'schema-violation'), JSON.stringify(report.results));

  await poll(() => slack.at(DRIFT_BL).length >= 1, 20000, 'conformance-failed Slack message');
  await sleep(3000);
  const msgs = slack.at(DRIFT_BL);
  assert.equal(msgs.length, 1, JSON.stringify(msgs.map(textOf)));
  assertSlackShape(msgs[0]);
  assert.ok(textOf(msgs[0]).includes(reportId), textOf(msgs[0]));
  assert.ok(textOf(msgs[0]).includes(`/#/runs/${driftRunId}`), textOf(msgs[0]));
  assert.ok(textOf(msgs[0]).includes(`실패 ${report.summary.failed}건`), textOf(msgs[0]));
});

t('AC-P2-11: a baseline save sends exactly one Slack message', async () => {
  assert.ok(notifyTeam && driftRunId, 'drift run of the previous test');
  const api = notifyTeam.as(alice.token);
  const before1 = slack.at(DRIFT_BL).length;
  const saved = await api(`/api/sim/baselines/${DRIFT_BL}`, { method: 'PUT', body: { config: driftConfig(), note: 'second' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.revision, 2);

  await poll(() => slack.at(DRIFT_BL).length > before1, 20000, 'baseline-changed Slack message');
  await sleep(3000);
  const added = slack.at(DRIFT_BL).slice(before1);
  assert.equal(added.length, 1, JSON.stringify(added.map(textOf)));
  assertSlackShape(added[0]);
  assert.ok(textOf(added[0]).includes(DRIFT_BL), textOf(added[0]));
  assert.ok(textOf(added[0]).includes(`/#/baselines/${DRIFT_BL}`), textOf(added[0]));
  assert.ok(textOf(added[0]).includes('리비전 2'), textOf(added[0]));
  assert.ok(textOf(added[0]).includes(ALICE), textOf(added[0]));
  // The other baseline's webhook got nothing new.
  assert.equal(slack.at(FAIL_BL).length, 1);
});

t('AC-P2-11: a new Designer version sends exactly one Slack message', async () => {
  assert.ok(notifyTeam && driftRunId, 'drift run of the previous tests');
  const api = notifyTeam.as(alice.token);
  const before1 = slack.at(DRIFT_BL).length;
  const run = (await api(`/api/sim/runs/${driftRunId}`)).body;
  const serve = run.services.find((s) => s.serviceId === 'store-api').serves.find((s) => s.protocolId);
  const protocolId = serve.protocolId;
  assert.equal(serve.targetVersion, '2.0.0');

  // Insert Online Store API 2.1.0 into the stack's Designer DB exactly like seedDesignerDb() does.
  const fixture = loadDesignerFixtures().find((f) => f.protocolId === protocolId && f.version === '2.0.0');
  assert.ok(fixture, 'Online Store API 2.0.0 fixture');
  await notifyTeam.stack.server.ctx.designerDb.collection('versions').insertOne({
    _id: randomUUID(), protocolId, version: '2.1.0', name: fixture.name, type: fixture.type,
    description: fixture.description, spec: fixture.spec, notes: '', createdAt: new Date(),
  });

  await poll(() => slack.at(DRIFT_BL).length > before1, 30000, 'protocol-update Slack message');
  // Two more watcher polls (3 s each) must not repeat it.
  await sleep(7000);
  const added = slack.at(DRIFT_BL).slice(before1);
  assert.equal(added.length, 1, JSON.stringify(added.map(textOf)));
  assertSlackShape(added[0]);
  assert.ok(textOf(added[0]).includes(protocolId), textOf(added[0]));
  assert.ok(textOf(added[0]).includes('2.1.0'), textOf(added[0]));
  assert.ok(textOf(added[0]).includes(`/#/runs/${driftRunId}`), textOf(added[0]));
  // Four events, four messages in total; none of them failed.
  assert.equal(slack.received.length, 4, JSON.stringify(slack.received.map((m) => [m.path, textOf(m)])));
  assert.ok(slack.received.every((m) => !m.failed));
});

t('AC-P2-11: a webhook outage is retried 3 times and audited while the run keeps working', async () => {
  assert.ok(notifyTeam && driftRunId, 'drift run of the previous tests');
  const api = notifyTeam.as(alice.token);
  const adminApi = notifyTeam.as(admin.token);
  const noAudit = await adminApi('/api/sim/admin/audit?action=notify.failed&limit=50');
  assert.equal(noAudit.status, 200, JSON.stringify(noAudit.body));
  assert.deepEqual(noAudit.body.items, []);

  slack.failing.add(`/hooks/${DRIFT_BL}`);
  try {
    const before1 = slack.at(DRIFT_BL).length;
    // A second failing conformance report: a new notification (dedupe key includes the report id).
    const { reportId, report } = await conformance(api, driftRunId);
    assert.ok(report.summary?.failed > 0, JSON.stringify(report.summary));

    // While the deliveries are being retried the run keeps serving traffic.
    await poll(() => slack.at(DRIFT_BL).length > before1, 20000, 'first delivery attempt');
    const during = await webCall(api, driftRunId, 'GET', '/v2/products/p-1001');
    assert.equal(during.status, 200, JSON.stringify(during.body));
    assert.ok(Number.isInteger(during.body.status), JSON.stringify(during.body));
    assert.equal((await api(`/api/sim/runs/${driftRunId}`)).body.status, 'running');

    // First attempt + retries after 1 s, 4 s and 16 s, then audit notify.failed.
    const entry = await poll(async () => {
      const a = await adminApi('/api/sim/admin/audit?action=notify.failed&limit=50');
      return (a.body?.items || [])[0] ?? null;
    }, 60000, 'audit notify.failed', 1000);
    const attempts = slack.at(DRIFT_BL).slice(before1);
    assert.equal(attempts.length, 4, JSON.stringify(attempts.map((m) => [m.at, textOf(m)])));
    for (const m of attempts) {
      assert.equal(m.failed, true);
      assertSlackShape(m);
      assert.ok(textOf(m).includes(reportId), textOf(m));
    }
    const gaps = attempts.slice(1).map((m, i) => m.at - attempts[i].at);
    assert.ok(gaps[0] >= 900 && gaps[1] >= 3900 && gaps[2] >= 15900, `retry gaps ${gaps}`);

    assert.equal(entry.action, 'notify.failed');
    assert.deepEqual(entry.target, { kind: 'run', id: driftRunId });
    assert.equal(entry.detail?.kind, 'conformance-failed');
    assert.equal(entry.detail?.attempts, 4);
    assert.equal(entry.detail?.baseline, DRIFT_BL);
    assert.ok(String(entry.detail?.key).includes(reportId), JSON.stringify(entry.detail));
    assert.match(String(entry.detail?.error), /500/);
    assert.ok(!JSON.stringify(entry).includes(slack.url(DRIFT_BL)), 'the webhook URL is not in the audit');
    const all = await adminApi('/api/sim/admin/audit?action=notify.failed&limit=50');
    assert.equal(all.body.items.length, 1, JSON.stringify(all.body.items));

    // No further attempts after the audit; the run still works.
    await sleep(2000);
    assert.equal(slack.at(DRIFT_BL).length, before1 + 4);
    const afterCall = await webCall(api, driftRunId, 'GET', '/v2/products/p-1001');
    assert.equal(afterCall.status, 200, JSON.stringify(afterCall.body));
    const run = (await api(`/api/sim/runs/${driftRunId}`)).body;
    assert.equal(run.status, 'running');
    const events = await api(`/api/sim/runs/${driftRunId}/events?service=store-api&limit=50`);
    assert.ok((events.body.items || []).length > 0, 'traffic recorded');
  } finally {
    slack.failing.clear();
    await stopRunRest(api, driftRunId);
    await notifyTeam.waitForStatus(api, driftRunId, ['stopped', 'failed'], 60000).catch(() => {});
    const team = notifyTeam;
    notifyTeam = null;
    await stopTeam(team);
    await slack.close();
  }
});
