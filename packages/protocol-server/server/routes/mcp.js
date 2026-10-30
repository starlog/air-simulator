// MCP Streamable HTTP endpoint (docs/m4-contracts.md §S3). Stub until the server-mcp task fills it in.
import { Router } from 'express';
import { HttpError } from '../errors.js';

/**
 * Creates the MCP router. Mounted at /api/sim/mcp behind the auth middleware (req.user is set).
 * POST|GET|DELETE / : stateless Streamable HTTP transport serving the tools of createMcpTools(ctx)
 * (ctx.mcp); 404 when SIM_MCP_ENABLED=false.
 * @param {object} ctx Application context (mcp, config, ...).
 * @returns {import('express').Router}
 */
export function createMcpRouter(ctx) {
  void ctx;
  const router = Router({ mergeParams: true });
  const notImplemented = (req, res, next) => next(new HttpError(501, 'not-implemented', 'MCP endpoint is not implemented yet'));

  router.post('/', notImplemented);
  router.get('/', notImplemented);
  router.delete('/', notImplemented);

  return router;
}
