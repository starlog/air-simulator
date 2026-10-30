// MCP Streamable HTTP endpoint (docs/m4-contracts.md §S3): stateless, one McpServer + transport per request,
// the authenticated req.user is handed to every tool handler.
import fs from 'node:fs';
import { Router } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { HttpError } from '../errors.js';
import { createMcpTools } from '../mcp/index.js';

const SERVER_NAME = 'air-simulator';
const SERVER_VERSION = (() => {
  try {
    return JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/**
 * Converts a tool handler error into the REST error body ({ error, code, status, ...details }).
 * @param {any} err
 * @returns {object}
 */
export function toolErrorBody(err) {
  if (err instanceof HttpError) {
    return { error: err.message, code: err.code, status: err.status, ...(err.details || {}) };
  }
  return { error: 'Internal Server Error', code: 'internal_error', status: 500 };
}

/**
 * Builds a fresh McpServer exposing the given tools for one request of `user`.
 * @param {Array<{ name: string, description: string, inputSchema: object, handler: Function }>} tools
 * @param {{ user: object, req?: object, log?: object }} extra
 * @returns {McpServer}
 */
export function buildMcpServer(tools, { user, req, log } = {}) {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION }, { capabilities: { tools: {} } });
  for (const tool of tools) {
    server.registerTool(tool.name, { description: tool.description, inputSchema: tool.inputSchema }, async (args) => {
      try {
        const result = await tool.handler(args ?? {}, { user, req });
        return { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] };
      } catch (err) {
        if (!(err instanceof HttpError)) log?.error?.({ err, tool: tool.name }, 'mcp tool failed');
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(toolErrorBody(err)) }] };
      }
    });
  }
  return server;
}

/**
 * Creates the MCP router. Mounted at /api/sim/mcp behind the auth middleware (req.user is set).
 * POST / : stateless Streamable HTTP transport serving the tools of createMcpTools(ctx) (ctx.mcp).
 * GET / and DELETE / : 405 (stateless: no standalone SSE stream and no session to terminate).
 * Every method answers 404 when SIM_MCP_ENABLED=false; local mode only serves loopback clients.
 * @param {object} ctx Application context (mcp, config, auth, log, ...).
 * @returns {import('express').Router}
 */
export function createMcpRouter(ctx) {
  const router = Router({ mergeParams: true });
  let ownTools = null;
  const tools = () => (Array.isArray(ctx.mcp) ? ctx.mcp : (ownTools ??= createMcpTools(ctx)));
  const isLocal = () => (typeof ctx.auth?.isLocal === 'function' ? ctx.auth.isLocal() : ctx.config?.authMode !== 'google');

  const gate = (req, res, next) => {
    if (ctx.config?.mcpEnabled === false) {
      return next(new HttpError(404, 'not_found', 'MCP endpoint is disabled (SIM_MCP_ENABLED=false)'));
    }
    if (!req.user) return next(new HttpError(401, 'unauthenticated', 'authentication required'));
    if (isLocal() && !LOOPBACK.has(req.socket?.remoteAddress)) {
      return next(new HttpError(403, 'forbidden', 'the MCP endpoint only serves loopback clients in local mode'));
    }
    next();
  };

  router.post('/', gate, async (req, res, next) => {
    let server;
    let transport;
    try {
      server = buildMcpServer(tools(), { user: req.user, req, log: req.log ?? ctx.log });
      transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        transport.close().catch(() => {});
        server.close().catch(() => {});
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (res.headersSent) {
        (req.log ?? ctx.log)?.error?.({ err }, 'mcp request failed');
        return;
      }
      next(err);
    }
  });

  const methodNotAllowed = (req, res) => {
    res.status(405).set('Allow', 'POST').json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed: the MCP endpoint is stateless (POST only)' },
      id: null,
    });
  };
  router.get('/', gate, methodNotAllowed);
  router.delete('/', gate, methodNotAllowed);

  return router;
}
