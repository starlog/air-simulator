// airsim mcp: stdio MCP server (feature task replaces this body).

/** Runs "mcp". */
export async function run(args, ctx) {
  ctx.stderr.write('사용법: mcp\n');
  return 2;
}
