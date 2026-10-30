// MCP tools (docs/m4-contracts.md §S3). Stub until the server-mcp task fills it in.

/**
 * @typedef {object} McpTool
 * @property {string} name Tool name (sim_list_runs, sim_get_run, sim_start_run, sim_stop_run, sim_query_events,
 *   sim_get_coverage, sim_preview_plan).
 * @property {string} description
 * @property {object} inputSchema zod schema (raw shape or object) of the tool arguments.
 * @property {(args: object, extra: { user: object }) => Promise<any>} handler Result is returned as JSON text content.
 */

/**
 * Creates the MCP tool list used by the /api/sim/mcp Streamable HTTP endpoint.
 * @param {object} ctx Application context (controller, store, query, secrets, auth, ...).
 * @returns {McpTool[]}
 */
export function createMcpTools(ctx) {
  void ctx;
  return [];
}
