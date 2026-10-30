// Contract test: MCP tools over Streamable HTTP (docs/m4-contracts.md §S3). Real admin app on the test Mongo
// (team mode, personal access tokens), fake controller recording createRun/stopRun; the SDK Client talks to the
// in-process server and its answers are compared with the REST answers of the same user.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createStore } from '../server/store/index.js';
import { createAdminApp } from '../server/app.js';
import { createAuth } from '../server/auth/index.js';
import { createSecrets, ENC_PREFIX, MASK } from '../server/secrets/index.js';
import { createMcpTools, MCP_TOOL_NAMES } from '../server/mcp/index.js';
import { HttpError } from '../server/errors.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;

const TOOL_NAMES = ['sim_list_runs', 'sim_get_run', 'sim_start_run', 'sim_stop_run', 'sim_query_events', 'sim_get_coverage', 'sim_preview_plan'];

let client;
let store;
let ctx;
let server;
let base;
let seq = 0;
const calls = [];
const auditLog = [];
const touched = [];

const userDocs = new Map([
  ['u-admin', { _id: 'u-admin', email: 'boss@example.com', name: 'Boss', role: 'admin', quota: { maxRuns: 100 } }],
  ['u-dev', { _id: 'u-dev', email: 'dev@example.com', name: 'Dev', role: 'member', quota: { maxRuns: 10 } }],
  ['u-eve', { _id: 'u-eve', email: 'eve@example.com', name: 'Eve', role: 'member', quota: { maxRuns: 10 } }],
]);
const pat = () => `airsim_pat_${randomBytes(32).toString('base64url')}`;
const TOKENS = { admin: pat(), dev: pat(), eve: pat() };
const tokenOwner = new Map([[TOKENS.admin, 'u-admin'], [TOKENS.dev, 'u-dev'], [TOKENS.eve, 'u-eve']]);

const team = {
  users: {
    async get(id) {
      const d = userDocs.get(id);
      return d ? structuredClone(d) : null;
    },
  },
  tokens: {
    async findActive(token) {
      const userId = tokenOwner.get(token);
      return userId ? { _id: `t-${userId}`, userId } : null;
    },
  },
  audit: {
    async record(entry) {
      auditLog.push(entry);
    },
  },
};

const goodConfig = {
  apiVersion: 'airsim/v1',
  name: 'demo',
  protocols: [{ ref: 'shop', version: '1.2.0' }],
  services: [{
    id: 'api',
    image: 'shop-api:1',
    serves: [{ protocol: 'shop', port: 8080 }],
    env: { REGION: 'kr', API_TOKEN: 'tok-plain-1' },
    secretEnv: { DB_PASSWORD: 'pw-plain-1' },
    files: [{ path: '/etc/app/secret.conf', content: 'token=abc123' }],
  }],
};

const preparedService = {
  serviceId: 'api',
  virtual: false,
  image: 'shop-api:1',
  metadata: { server: { name: 'shop-api', version: '1.0.0' }, sources: { server: 'label' } },
  serves: [{ protocol: 'shop', name: 'shop', type: 'rest', port: 8080, supportedVersion: '1.0.0', supportedResolvedBy: 'declared', targetVersion: '1.2.0' }],
  plan: {
    warnings: [{ code: 'w1', message: 'careful' }],
    protocols: [{
      protocolId: 'shop',
      name: 'shop',
      operations: [
        { key: 'GET /products/{productId}', classification: 'changed', decision: 'simulate', decidedBy: 'classification', causes: [{ summary: 'response changed' }] },
        { key: 'GET /health', classification: 'unchanged', decision: 'bypass', decidedBy: 'classification', causes: [] },
      ],
    }],
  },
};

const controller = {
  async prepare(config, opts) {
    calls.push(['prepare', opts]);
    if (config.name === 'missing-images') throw new HttpError(422, 'images-missing', 'Images not found', { images: ['x'] });
    return { services: [preparedService], protocols: [{ name: 'shop', S: '1.0.0', T: '1.2.0' }], warnings: [{ code: 'g', message: 'global' }] };
  },
  async createRun(config, opts = {}) {
    seq += 1;
    const runId = `r-mcp-${seq}`;
    calls.push(['createRun', runId, config, opts]);
    await store.runs.create({ _id: runId, name: opts.name || config.name, status: 'running', cleanup: null, config, owner: opts.owner ?? null, expose: [] });
    await store.services.upsert(runId, 'api', { status: 'healthy' });
    await store.plans.save({ runId, serviceId: 'api', revision: 1, protocols: preparedService.plan.protocols });
    return { runId };
  },
  async getRun(runId) {
    const run = await store.runs.get(runId);
    if (!run) throw new HttpError(404, 'run-not-found', `Run ${runId} not found`);
    return { ...run, runId, services: await store.services.listByRun(runId) };
  },
  listRuns: (q) => store.runs.list(q),
  async stopRun(runId) {
    calls.push(['stopRun', runId]);
    await store.runs.setStatus(runId, 'stopped', 'stopped');
    return { runId, status: 'stopped', cleanup: 'done' };
  },
};

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  store = createStore(client.db(dbName));
  await store.ensureIndexes();
  ctx = {
    store,
    team,
    controller,
    lifecycle: { touch: (runId) => touched.push(runId), start() {}, stop() {}, tick: async () => {} },
    clientDist: '/nonexistent',
    config: {
      authMode: 'google',
      publicUrl: 'https://sim.test',
      sessionSecret: 'test-secret',
      authAllowedDomains: ['example.com'],
      oidcClientId: 'cid',
      userMaxRuns: 5,
      secretKey: randomBytes(32).toString('hex'),
      mcpEnabled: true,
    },
  };
  ctx.auth = createAuth(ctx);
  ctx.secrets = createSecrets(ctx);
  ctx.mcp = createMcpTools(ctx);
  const app = createAdminApp(ctx);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/sim`;
});

after(async () => {
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

/** REST call with a bearer token. */
async function rest(token, method, path, body) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Connected SDK client for `token` (closed by the caller). */
async function mcpClient(token) {
  const c = new Client({ name: 'mcp-test', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: token ? { authorization: `Bearer ${token}` } : {} },
  });
  await c.connect(transport);
  return c;
}

/** Calls a tool and parses its JSON text content: { isError, data }. */
async function callTool(c, name, args) {
  const r = await c.callTool({ name, arguments: args });
  assert.equal(r.content?.[0]?.type, 'text', JSON.stringify(r));
  return { isError: r.isError === true, data: JSON.parse(r.content[0].text) };
}

async function withClient(token, fn) {
  const c = await mcpClient(token);
  try {
    return await fn(c);
  } finally {
    await c.close();
  }
}

test('createMcpTools exports the 7 documented tools with zod input schemas', () => {
  const tools = createMcpTools(ctx);
  assert.deepEqual(tools.map((t) => t.name), TOOL_NAMES);
  assert.deepEqual([...MCP_TOOL_NAMES], TOOL_NAMES);
  for (const t of tools) {
    assert.equal(typeof t.description, 'string');
    assert.ok(t.description.length > 0);
    assert.equal(typeof t.handler, 'function');
    assert.ok(t.inputSchema && typeof t.inputSchema === 'object');
  }
});

test('tools/list over Streamable HTTP lists the 7 tools with JSON input schemas', async () => {
  await withClient(TOKENS.dev, async (c) => {
    const { tools } = await c.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [...TOOL_NAMES].sort());
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    assert.equal(byName.sim_get_run.inputSchema.type, 'object');
    assert.deepEqual(byName.sim_get_run.inputSchema.required, ['runId']);
    assert.ok(byName.sim_query_events.inputSchema.properties.filter);
    assert.equal(byName.sim_query_events.inputSchema.properties.limit.maximum, 200);
    assert.ok(byName.sim_start_run.inputSchema.properties.config);
    assert.ok(byName.sim_start_run.inputSchema.properties.baseline);
  });
});

test('preview → start → query → coverage → stop flow matches the REST answers', async () => {
  await withClient(TOKENS.dev, async (c) => {
    // Preview: same answer as POST /plans/preview.
    const preview = await callTool(c, 'sim_preview_plan', { config: goodConfig });
    assert.equal(preview.isError, false, JSON.stringify(preview.data));
    const restPreview = await rest(TOKENS.dev, 'POST', '/plans/preview', { config: goodConfig });
    assert.equal(restPreview.status, 200);
    assert.deepEqual(preview.data, restPreview.body);
    assert.equal(preview.data.services[0].operations.length, 2);
    assert.deepEqual(calls.findLast((x) => x[0] === 'prepare')[1], { dryRun: true });

    // Preview errors keep the REST status/code.
    const invalid = await callTool(c, 'sim_preview_plan', { config: { nope: true } });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.data.status, 400);
    assert.equal(invalid.data.code, 'config-invalid');
    assert.ok(Array.isArray(invalid.data.errors) && invalid.data.errors.length > 0);
    const missing = await callTool(c, 'sim_preview_plan', { config: { ...goodConfig, name: 'missing-images' } });
    assert.equal(missing.isError, true);
    assert.equal(missing.data.status, 422);
    assert.equal(missing.data.code, 'images-missing');
    assert.deepEqual(missing.data.images, ['x']);

    // Start: owner recorded, secrets stored encrypted, audit run.create.
    const started = await callTool(c, 'sim_start_run', { config: goodConfig, name: 'mcp run' });
    assert.equal(started.isError, false, JSON.stringify(started.data));
    const { runId } = started.data;
    assert.match(runId, /^r-mcp-/);
    assert.deepEqual(started.data.warnings, []);
    const created = calls.findLast((x) => x[0] === 'createRun');
    assert.equal(created[1], runId);
    assert.equal(created[3].name, 'mcp run');
    assert.deepEqual(created[3].owner, { kind: 'user', id: 'u-dev', email: 'dev@example.com' });
    assert.ok(created[2].services[0].secretEnv.DB_PASSWORD.startsWith(ENC_PREFIX));
    assert.ok(created[2].services[0].env.API_TOKEN.startsWith(ENC_PREFIX));
    assert.equal(created[2].services[0].env.REGION, 'kr');
    const createAudit = auditLog.findLast((e) => e.action === 'run.create');
    assert.deepEqual(createAudit.actor, { userId: 'u-dev', email: 'dev@example.com' });
    assert.deepEqual(createAudit.target, { kind: 'run', id: runId });
    assert.equal(createAudit.detail.via, 'mcp');

    // Start validation: same 400 as POST /runs.
    const noConfig = await callTool(c, 'sim_start_run', {});
    assert.equal(noConfig.isError, true);
    assert.equal(noConfig.data.status, 400);
    assert.equal(noConfig.data.code, 'config-invalid');

    // Events with bodies.
    const t0 = Date.now();
    const ev = (i, extra) => ({
      _id: `e-${runId}-${i}`,
      runId,
      serviceId: 'api',
      ts: new Date(t0 + i * 10),
      kind: 'http',
      direction: 'ingress',
      decision: 'simulate',
      operationKey: 'GET /products/{productId}',
      traceId: `tr-${i}`,
      request: { method: 'GET', path: `/products/${i}`, headers: { authorization: 'Bearer ****abcd' }, body: { q: i } },
      response: { status: 200, headers: {}, body: { id: i, name: `p${i}` } },
      ...extra,
    });
    await store.events.insertBatch([
      ev(1),
      ev(2),
      ev(3, { operationKey: 'GET /health', decision: 'bypass', request: { method: 'GET', path: '/health', headers: {}, body: null }, response: { status: 200, body: 'ok' } }),
      ev(4, { direction: 'egress', serviceId: 'api', traceId: 'tr-x' }),
    ]);
    const q = await callTool(c, 'sim_query_events', { runId, filter: { service: 'api', direction: 'ingress', operation: 'GET /products/{productId}' } });
    assert.equal(q.isError, false, JSON.stringify(q.data));
    assert.deepEqual(q.data.items.map((e) => e._id).sort(), [`e-${runId}-1`, `e-${runId}-2`]);
    for (const e of q.data.items) {
      assert.ok(e.request.body && typeof e.request.body.q === 'number', 'request body included');
      assert.ok(e.response.body && e.response.body.name, 'response body included');
    }
    const byTrace = await callTool(c, 'sim_query_events', { runId, filter: { trace: 'tr-x' } });
    assert.deepEqual(byTrace.data.items.map((e) => e._id), [`e-${runId}-4`]);
    const byDecision = await callTool(c, 'sim_query_events', { runId, filter: { decision: 'bypass', kind: 'http' } });
    assert.deepEqual(byDecision.data.items.map((e) => e._id), [`e-${runId}-3`]);
    const limited = await callTool(c, 'sim_query_events', { runId, limit: 2 });
    assert.equal(limited.data.items.length, 2);
    const tooMany = await c.callTool({ name: 'sim_query_events', arguments: { runId, limit: 201 } });
    assert.equal(tooMany.isError, true);
    const unknownRun = await callTool(c, 'sim_query_events', { runId: 'r-none' });
    assert.equal(unknownRun.isError, true);
    assert.equal(unknownRun.data.status, 404);

    // Coverage: same as GET /runs/:id/coverage; serviceId narrows.
    const cov = await callTool(c, 'sim_get_coverage', { runId });
    const restCov = await rest(TOKENS.dev, 'GET', `/runs/${runId}/coverage`);
    assert.equal(restCov.status, 200);
    assert.deepEqual(cov.data, restCov.body);
    assert.equal(cov.data.items.length, 2);
    const covNone = await callTool(c, 'sim_get_coverage', { runId, serviceId: 'other' });
    assert.deepEqual(covNone.data.items, []);
    const covApi = await callTool(c, 'sim_get_coverage', { runId, serviceId: 'api' });
    assert.equal(covApi.data.items.length, 2);

    // get/list: same as the REST answers of the same user.
    const got = await callTool(c, 'sim_get_run', { runId });
    const restGot = await rest(TOKENS.dev, 'GET', `/runs/${runId}`);
    assert.deepEqual(got.data, restGot.body);
    assert.equal(got.data.services[0].planRevision, 1);
    const listed = await callTool(c, 'sim_list_runs', { status: 'running' });
    const restListed = await rest(TOKENS.dev, 'GET', '/runs?status=running');
    assert.deepEqual(listed.data, restListed.body);
    assert.ok(listed.data.items.some((r) => r.runId === runId));
    const notFound = await callTool(c, 'sim_get_run', { runId: 'r-none' });
    assert.equal(notFound.isError, true);
    assert.equal(notFound.data.code, 'run-not-found');

    // Stop by the owner.
    const stopped = await callTool(c, 'sim_stop_run', { runId });
    assert.equal(stopped.isError, false, JSON.stringify(stopped.data));
    assert.equal(stopped.data.status, 'stopped');
    assert.deepEqual(calls.findLast((x) => x[0] === 'stopRun'), ['stopRun', runId]);
    assert.ok(touched.includes(runId));
    const stopAudit = auditLog.findLast((e) => e.action === 'run.stop');
    assert.deepEqual(stopAudit.target, { kind: 'run', id: runId });
    assert.equal(stopAudit.actor.userId, 'u-dev');
    const after = await callTool(c, 'sim_list_runs', { status: ['stopped'] });
    assert.ok(after.data.items.some((r) => r.runId === runId && r.status === 'stopped'));
  });
});

test('another member cannot stop the run; an admin can', async () => {
  const runId = await withClient(TOKENS.dev, async (c) => (await callTool(c, 'sim_start_run', { config: goodConfig, name: 'perm run' })).data.runId);
  const stopsBefore = calls.filter((x) => x[0] === 'stopRun').length;
  await withClient(TOKENS.eve, async (c) => {
    const r = await callTool(c, 'sim_stop_run', { runId });
    assert.equal(r.isError, true);
    assert.equal(r.data.status, 403);
    assert.equal(r.data.code, 'forbidden');
    const missing = await callTool(c, 'sim_stop_run', { runId: 'r-none' });
    assert.equal(missing.data.status, 404);
    assert.equal(missing.data.code, 'run-not-found');
  });
  assert.equal(calls.filter((x) => x[0] === 'stopRun').length, stopsBefore);
  assert.equal((await store.runs.get(runId)).status, 'running');
  await withClient(TOKENS.admin, async (c) => {
    const r = await callTool(c, 'sim_stop_run', { runId });
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.equal(r.data.status, 'stopped');
  });
});

test('unauthenticated MCP requests answer 401', async () => {
  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } },
  };
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const none = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify(init) });
  assert.equal(none.status, 401);
  assert.equal((await none.json()).code, 'unauthenticated');
  const bad = await fetch(`${base}/mcp`, { method: 'POST', headers: { ...headers, authorization: `Bearer ${pat()}` }, body: JSON.stringify(init) });
  assert.equal(bad.status, 401);
  await bad.body?.cancel().catch(() => {});
  await assert.rejects(mcpClient(null), (err) => /401|unauthenticated/i.test(`${err?.code} ${err?.message}`));
});

test('secrets and file contents are masked for other members, revealed to owner and admin', async () => {
  const runId = await withClient(TOKENS.dev, async (c) => (await callTool(c, 'sim_start_run', { config: goodConfig, name: 'secret run' })).data.runId);

  const asEve = await withClient(TOKENS.eve, (c) => callTool(c, 'sim_get_run', { runId }));
  const restEve = await rest(TOKENS.eve, 'GET', `/runs/${runId}`);
  assert.deepEqual(asEve.data, restEve.body);
  const svc = asEve.data.config.services[0];
  assert.equal(svc.secretEnv.DB_PASSWORD, MASK);
  assert.equal(svc.env.API_TOKEN, MASK);
  assert.equal(svc.env.REGION, 'kr');
  assert.equal(svc.files[0].content, undefined);
  assert.equal(svc.files[0].path, '/etc/app/secret.conf');
  assert.ok(!JSON.stringify(asEve.data).includes('pw-plain-1'));
  assert.ok(!JSON.stringify(asEve.data).includes(ENC_PREFIX));

  const asDev = await withClient(TOKENS.dev, (c) => callTool(c, 'sim_get_run', { runId }));
  assert.equal(asDev.data.config.services[0].secretEnv.DB_PASSWORD, 'pw-plain-1');
  assert.equal(asDev.data.config.services[0].env.API_TOKEN, 'tok-plain-1');
  assert.equal(asDev.data.config.services[0].files[0].content, 'token=abc123');

  const asAdmin = await withClient(TOKENS.admin, (c) => callTool(c, 'sim_get_run', { runId }));
  assert.equal(asAdmin.data.config.services[0].secretEnv.DB_PASSWORD, 'pw-plain-1');

  // Team mode lists only the caller's runs, like GET /runs.
  const eveList = await withClient(TOKENS.eve, (c) => callTool(c, 'sim_list_runs', {}));
  const restEveList = await rest(TOKENS.eve, 'GET', '/runs');
  assert.deepEqual(eveList.data, restEveList.body);
  assert.ok(!eveList.data.items.some((r) => r.runId === runId));
  const devList = await withClient(TOKENS.dev, (c) => callTool(c, 'sim_list_runs', { limit: 50 }));
  const row = devList.data.items.find((r) => r.runId === runId);
  assert.ok(row);
  assert.equal(row.serviceCount, 1);
});

test('GET/DELETE answer 405 (stateless) and SIM_MCP_ENABLED=false answers 404', async () => {
  const headers = { authorization: `Bearer ${TOKENS.dev}`, accept: 'application/json, text/event-stream' };
  for (const method of ['GET', 'DELETE']) {
    const res = await fetch(`${base}/mcp`, { method, headers });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get('allow'), 'POST');
    await res.body?.cancel().catch(() => {});
  }
  ctx.config.mcpEnabled = false;
  try {
    for (const method of ['POST', 'GET', 'DELETE']) {
      const res = await fetch(`${base}/mcp`, {
        method,
        headers: { ...headers, 'content-type': 'application/json' },
        body: method === 'POST' ? JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) : undefined,
      });
      assert.equal(res.status, 404, method);
      assert.equal((await res.json()).code, 'not_found');
    }
  } finally {
    ctx.config.mcpEnabled = true;
  }
});
