// Contract test: `airsim mcp` stdio bridge (docs/m4-contracts.md §L). The real /api/sim/mcp router
// (packages/protocol-server/server/routes/mcp.js, imported by relative path) is mounted in an in-process express app
// with a fake ctx (bearer token auth, fake tools with the real tool names); the CLI is spawned as a child process and
// driven by an SDK Client over StdioClientTransport.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import express from 'express';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createMcpRouter } from '../../protocol-server/server/routes/mcp.js';
import { HttpError, errorMiddleware } from '../../protocol-server/server/errors.js';
import { MCP_TOOL_NAMES } from '../../protocol-server/server/mcp/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const BIN = join(here, '..', 'bin', 'airsim.js');
const TOKEN = 'airsim_pat_cli_mcp_test_token';
const USER = { id: 'u-dev', email: 'dev@example.com', role: 'member' };

let httpServer;
let base;
let home;
const authHeaders = [];
const toolCalls = [];

/** Fake tools: same names as the real server, zod input schemas, REST-shaped HttpError failures. */
const fakeTools = MCP_TOOL_NAMES.map((name) => ({
  name,
  description: `fake ${name}`,
  inputSchema: name === 'sim_get_run' ? { runId: z.string() } : { limit: z.number().int().optional() },
  async handler(args, { user }) {
    toolCalls.push({ name, args, user });
    if (name === 'sim_get_run') {
      if (args.runId !== 'r-1') throw new HttpError(404, 'run-not-found', `Run ${args.runId} not found`);
      return { runId: 'r-1', status: 'running', owner: { id: user.id } };
    }
    if (name === 'sim_list_runs') return { items: [{ runId: 'r-1', status: 'running' }], limit: args.limit ?? null };
    return { ok: true };
  },
}));

const ctx = {
  config: { authMode: 'local', mcpEnabled: true },
  mcp: fakeTools,
  log: { error() {}, warn() {}, info() {} },
};

before(async () => {
  home = mkdtempSync(join(tmpdir(), 'airsim-cli-mcp-'));
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    authHeaders.push(req.headers.authorization ?? null);
    if (req.headers.authorization === `Bearer ${TOKEN}`) req.user = USER;
    else return next(new HttpError(401, 'unauthenticated', 'authentication required'));
    next();
  });
  app.use('/api/sim/mcp', createMcpRouter(ctx));
  app.use(errorMiddleware);
  httpServer = createServer(app);
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${httpServer.address().port}`;
});

after(async () => {
  await new Promise((resolve) => httpServer.close(resolve));
  httpServer.closeAllConnections?.();
  rmSync(home, { recursive: true, force: true });
});

const childEnv = (extra = {}) => ({
  PATH: process.env.PATH,
  HOME: home,
  USERPROFILE: home,
  AIRSIM_SERVER: base,
  AIRSIM_TOKEN: TOKEN,
  ...extra,
});

/** Spawns `node bin/airsim.js mcp`, writes `input` lines, ends stdin and collects the outcome. */
function runRaw(env, input = [], { endAfterMs = 0, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, 'mcp'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`airsim mcp did not exit; stdout=${stdout} stderr=${stderr}`));
    }, timeoutMs);
    child.on('error', reject);
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    for (const msg of input) child.stdin.write(JSON.stringify(msg) + '\n');
    if (endAfterMs >= 0) setTimeout(() => child.stdin.end(), endAfterMs);
  });
}

async function connectClient(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, 'mcp'], env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr += d; });
  const errors = [];
  const client = new Client({ name: 'cli-mcp-test', version: '0.0.0' });
  client.onerror = (e) => errors.push(e);
  await client.connect(transport);
  return { client, errors, stderr: () => stderr };
}

test('tools/list and tools/call round trip through the stdio bridge with the CLI token', async () => {
  authHeaders.length = 0;
  toolCalls.length = 0;
  const { client, errors, stderr } = await connectClient(childEnv());
  try {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map((t) => t.name), [...MCP_TOOL_NAMES]);
    const getRun = listed.tools.find((t) => t.name === 'sim_get_run');
    assert.equal(getRun.description, 'fake sim_get_run');
    assert.equal(getRun.inputSchema.type, 'object');
    assert.deepEqual(getRun.inputSchema.required, ['runId']);
    assert.equal(getRun.inputSchema.properties.runId.type, 'string');

    const res = await client.callTool({ name: 'sim_get_run', arguments: { runId: 'r-1' } });
    assert.ok(!res.isError);
    assert.equal(res.content[0].type, 'text');
    assert.deepEqual(JSON.parse(res.content[0].text), { runId: 'r-1', status: 'running', owner: { id: 'u-dev' } });

    const list = await client.callTool({ name: 'sim_list_runs', arguments: { limit: 3 } });
    assert.deepEqual(JSON.parse(list.content[0].text), { items: [{ runId: 'r-1', status: 'running' }], limit: 3 });

    // Tool errors come back as isError with the REST error body.
    const missing = await client.callTool({ name: 'sim_get_run', arguments: { runId: 'nope' } });
    assert.equal(missing.isError, true);
    assert.deepEqual(JSON.parse(missing.content[0].text), { error: 'Run nope not found', code: 'run-not-found', status: 404 });

    // The handlers ran on the server as the token's user, and every HTTP request carried the CLI token.
    assert.deepEqual(toolCalls.map((c) => [c.name, c.user]), [['sim_get_run', USER], ['sim_list_runs', USER], ['sim_get_run', USER]]);
    assert.deepEqual(toolCalls[1].args, { limit: 3 });
    assert.ok(authHeaders.length >= 4);
    assert.ok(authHeaders.every((h) => h === `Bearer ${TOKEN}`), JSON.stringify(authHeaders));
    assert.deepEqual(errors, [], 'stdout carried only MCP frames');
  } finally {
    await client.close();
  }
  assert.equal(stderr().includes('오류'), false, stderr());
});

test('the token comes from --token and ~/.airsim/config.json too (same sources as createApi)', async () => {
  authHeaders.length = 0;
  const { writeFileSync, mkdirSync } = await import('node:fs');
  // ~/.airsim/config.json (AIRSIM_TOKEN unset)
  mkdirSync(join(home, '.airsim'), { recursive: true });
  writeFileSync(join(home, '.airsim', 'config.json'), JSON.stringify({ token: TOKEN }));
  try {
    const env = childEnv();
    delete env.AIRSIM_TOKEN;
    const { client } = await connectClient(env);
    try {
      const listed = await client.listTools();
      assert.equal(listed.tools.length, MCP_TOOL_NAMES.length);
    } finally {
      await client.close();
    }
    assert.ok(authHeaders.length > 0 && authHeaders.every((h) => h === `Bearer ${TOKEN}`), JSON.stringify(authHeaders));
  } finally {
    rmSync(join(home, '.airsim'), { recursive: true, force: true });
  }

  // --token wins over AIRSIM_TOKEN
  authHeaders.length = 0;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN, 'mcp', '--token', TOKEN],
    env: childEnv({ AIRSIM_TOKEN: 'wrong-token' }),
    stderr: 'pipe',
  });
  const client = new Client({ name: 'cli-mcp-test', version: '0.0.0' });
  await client.connect(transport);
  try {
    await client.listTools();
  } finally {
    await client.close();
  }
  assert.ok(authHeaders.length > 0 && authHeaders.every((h) => h === `Bearer ${TOKEN}`), JSON.stringify(authHeaders));
});

test('stdout carries only JSON-RPC frames and the bridge exits 0 when stdin ends', async () => {
  const input = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'sim_list_runs', arguments: {} } },
  ];
  const { code, stdout, stderr } = await runRaw(childEnv(), input, { endAfterMs: 1500 });
  assert.equal(code, 0, stderr);
  const lines = stdout.split('\n').filter(Boolean);
  const frames = lines.map((l) => JSON.parse(l));
  assert.ok(frames.every((f) => f.jsonrpc === '2.0'));
  const byId = new Map(frames.filter((f) => f.id !== undefined).map((f) => [f.id, f]));
  assert.equal(byId.get(1).result.capabilities.tools !== undefined, true);
  assert.equal(byId.get(2).result.tools.length, MCP_TOOL_NAMES.length);
  assert.deepEqual(JSON.parse(byId.get(3).result.content[0].text).items, [{ runId: 'r-1', status: 'running' }]);
});

test('unreachable server at start: error on stderr, nothing on stdout, exit 1', async () => {
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const deadPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const { code, stdout, stderr } = await runRaw(childEnv({ AIRSIM_SERVER: `http://127.0.0.1:${deadPort}` }), [], { endAfterMs: -1 });
  assert.equal(code, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /server-unreachable/);
  assert.match(stderr, new RegExp(`127\\.0\\.0\\.1:${deadPort}`));
});

test('rejected token at start: auth error on stderr, nothing on stdout, exit 6', async () => {
  const { code, stdout, stderr } = await runRaw(childEnv({ AIRSIM_TOKEN: 'wrong-token' }), [], { endAfterMs: -1 });
  assert.equal(code, 6);
  assert.equal(stdout, '');
  assert.match(stderr, /unauthenticated/);
});
