// airsim mcp: stdio MCP server bridging tools/list and tools/call to the Protocol Server's /api/sim/mcp
// (docs/m4-contracts.md §L). SDK Server + StdioServerTransport on stdin/stdout, SDK Client +
// StreamableHTTPClientTransport (bearer CLI token) towards the server. stdout carries MCP frames only:
// every diagnostic goes to stderr.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_SERVER } from '../api.js';

/** Path of the MCP endpoint on the Protocol Server. */
export const MCP_PATH = '/api/sim/mcp';
/** Timeout of one forwarded tools/call (sim_start_run may prepare images for a while). */
export const CALL_TIMEOUT_MS = 10 * 60 * 1000;

const CLI_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

function readUserConfig() {
  try {
    const v = JSON.parse(readFileSync(join(homedir(), '.airsim', 'config.json'), 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * Resolves the bearer token like createApi (src/api.js): --token, AIRSIM_TOKEN, then ~/.airsim/config.json.
 * @param {object} args Parsed CLI arguments.
 * @param {object} env Environment.
 * @returns {string | undefined}
 */
export function resolveToken(args, env = process.env) {
  return args?.options?.token || env?.AIRSIM_TOKEN || readUserConfig().token || undefined;
}

const describe = (err) => {
  const cause = err?.cause?.code || err?.cause?.message;
  return `${err?.message || err}${cause ? ` (${cause})` : ''}`;
};

/** Converts an upstream failure into a JSON-RPC error for the stdio client. */
const toMcpError = (err) => {
  if (err instanceof McpError) return err;
  return new McpError(ErrorCode.InternalError, `airsim server request failed: ${describe(err)}`);
};

/**
 * Runs "mcp": serves MCP on stdio until stdin closes.
 * @param {object} args Parsed CLI arguments.
 * @param {object} ctx CLI context ({ api, stdout, stderr, env, stdin? }).
 * @returns {Promise<number>} 0 after a clean shutdown, 1 when the server is unreachable at start, 6 on 401/403.
 */
export async function run(args, ctx) {
  const stderr = ctx.stderr || process.stderr;
  const stdout = ctx.stdout || process.stdout;
  const stdin = ctx.stdin || process.stdin;
  if (args.positionals?.length) {
    stderr.write('사용법: airsim mcp [--server <url>] [--token <pat>]\n');
    return 2;
  }
  const server = String(ctx.api?.server || DEFAULT_SERVER).replace(/\/+$/, '');
  const token = resolveToken(args, ctx.env || process.env);

  let endpoint;
  try {
    endpoint = new URL(server + MCP_PATH);
  } catch {
    stderr.write(`오류: 잘못된 서버 URL: ${server}\n`);
    return 2;
  }

  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const upstream = new Client({ name: 'airsim-cli', version: CLI_VERSION }, { capabilities: {} });
  upstream.onerror = (err) => stderr.write(`airsim mcp: 서버 통신 오류: ${describe(err)}\n`);
  const httpTransport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers } });

  try {
    await upstream.connect(httpTransport);
  } catch (err) {
    const status = err?.code;
    if (status === 401 || status === 403) {
      stderr.write(`오류 [${status === 401 ? 'unauthenticated' : 'forbidden'}]: ${server} MCP 인증 실패: ${describe(err)}\n`);
      await upstream.close().catch(() => {});
      return 6;
    }
    stderr.write(`오류 [server-unreachable]: ${server} 에 연결할 수 없습니다: ${describe(err)}\n`);
    await upstream.close().catch(() => {});
    return 1;
  }

  const remote = upstream.getServerVersion();
  const bridge = new Server(
    { name: 'airsim', version: CLI_VERSION },
    {
      capabilities: { tools: {} },
      instructions: upstream.getInstructions?.() || `Air Simulator MCP bridge to ${server}${remote?.name ? ` (${remote.name} ${remote.version || ''})`.trimEnd() : ''}`,
    },
  );
  bridge.onerror = (err) => stderr.write(`airsim mcp: stdio 오류: ${describe(err)}\n`);

  bridge.setRequestHandler(ListToolsRequestSchema, async (request, extra) => {
    try {
      return await upstream.listTools(request.params, { signal: extra?.signal });
    } catch (err) {
      stderr.write(`airsim mcp: tools/list 실패: ${describe(err)}\n`);
      throw toMcpError(err);
    }
  });
  bridge.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    try {
      return await upstream.callTool(request.params, undefined, {
        signal: extra?.signal,
        timeout: CALL_TIMEOUT_MS,
        resetTimeoutOnProgress: true,
      });
    } catch (err) {
      stderr.write(`airsim mcp: tools/call ${request.params?.name} 실패: ${describe(err)}\n`);
      throw toMcpError(err);
    }
  });

  const stdioTransport = new StdioServerTransport(stdin, stdout);
  const closed = new Promise((resolve) => {
    bridge.onclose = resolve;
  });
  // StdioServerTransport does not watch for end of input: close the bridge when stdin ends.
  const onEnd = () => {
    bridge.close().catch(() => {});
  };
  stdin.once('end', onEnd);
  stdin.once('close', onEnd);
  await bridge.connect(stdioTransport);

  await closed;
  stdin.off('end', onEnd);
  stdin.off('close', onEnd);
  await upstream.close().catch(() => {});
  return 0;
}
