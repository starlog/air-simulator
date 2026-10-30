// MCP tools (docs/m4-contracts.md §S3). Every tool calls the same services, with the same validation,
// permission checks, audit records and secret masking as the matching REST route (routes/runs.js,
// routes/events.js, routes/metrics.js, routes/plans.js).
import { z } from 'zod';
import { HttpError } from '../errors.js';
import { createQuery } from '../query/index.js';
import { requireValidConfig } from '../routes/configs.js';
import { previewService } from '../routes/plans.js';
import { redactConfigFiles } from '../routes/runs.js';
import { createRunService } from '../runs/service.js';
import { serviceTokenIdOf } from '../auth/service-tokens.js';

/** Upper bound of sim_query_events `limit`. */
export const MCP_EVENTS_MAX_LIMIT = 200;
/** Default sim_query_events `limit`. */
export const MCP_EVENTS_DEFAULT_LIMIT = 50;

/** Names of the tools, in registration order. */
export const MCP_TOOL_NAMES = Object.freeze([
  'sim_list_runs',
  'sim_get_run',
  'sim_start_run',
  'sim_stop_run',
  'sim_query_events',
  'sim_get_coverage',
  'sim_preview_plan',
]);

/**
 * @typedef {object} McpTool
 * @property {string} name Tool name (sim_list_runs, sim_get_run, sim_start_run, sim_stop_run, sim_query_events,
 *   sim_get_coverage, sim_preview_plan).
 * @property {string} description
 * @property {object} inputSchema zod schema (raw shape or object) of the tool arguments.
 * @property {(args: object, extra: { user: object, req?: object }) => Promise<any>} handler Result is returned as
 *   JSON text content. Errors are HttpError instances with the REST status/code.
 */

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const configObject = z.record(z.string(), z.any());

/**
 * Creates the MCP tool list used by the /api/sim/mcp Streamable HTTP endpoint.
 * @param {object} ctx Application context (controller, store, query, secrets, auth, ...).
 * @returns {McpTool[]}
 */
export function createMcpTools(ctx) {
  let ownQuery = null;
  const query = () => ctx.query || (ownQuery ??= createQuery(ctx));
  const isGoogle = () => ctx.config?.authMode === 'google';

  // Create/stop share the REST route's service (validation, quota, capacity, secrets, audit).
  const runs = createRunService(ctx);
  const { canControl } = runs;
  /** REST audit options of a tool call; records carry detail.via = 'mcp'. */
  const callOpts = (extra) => ({ user: extra?.user, req: extra?.req, via: 'mcp' });
  const visibleConfig = (user, run) => (run?.config && !canControl(user, run) ? redactConfigFiles(run.config) : run?.config);
  const maskRun = async (user, run) => (run ? ((await ctx.secrets?.maskRun?.(run, user)) ?? run) : run);
  const publicRun = (r) => {
    if (!r) return r;
    const { _id, ...rest } = r;
    return { runId: _id, ...rest };
  };
  const listRun = (user, r) => {
    const out = publicRun(r);
    if (!out) return out;
    const services = r.config?.services;
    if (out.config !== undefined) out.config = visibleConfig(user, r);
    return {
      ...out,
      owner: r.owner ?? null,
      expiresAt: r.expiresAt ?? null,
      serviceCount: Array.isArray(services) ? services.length : null,
      targetVersions: (r.protocols || []).map((p) => `${p.name}@${p.targetVersion}`),
    };
  };
  /** Same 404 as routes/events.js and routes/metrics.js. */
  const requireRun = async (runId) => {
    const run = await ctx.store.runs.get(runId);
    if (!run) throw new HttpError(404, 'not_found', `run not found: ${runId}`);
    return run;
  };

  /** GET /api/sim/runs */
  async function listRuns(args, extra) {
    const user = extra?.user;
    const status = Array.isArray(args?.status) ? args.status : args?.status ? String(args.status).split(',') : [];
    const statuses = status.map((s) => String(s).trim()).filter(Boolean);
    let owner;
    if (isGoogle()) owner = serviceTokenIdOf(user) ?? user?.id;
    const { items, nextCursor } = await ctx.controller.listRuns({
      status: statuses.length === 0 ? undefined : statuses.length === 1 ? statuses[0] : statuses,
      ...(owner !== undefined ? { owner } : {}),
      limit: args?.limit ? Number(args.limit) : undefined,
    });
    const rows = await Promise.all((items || []).map((r) => maskRun(user, listRun(user, r))));
    return { items: rows, nextCursor: nextCursor ?? null };
  }

  /** GET /api/sim/runs/:runId */
  async function getRun(args, extra) {
    const user = extra?.user;
    const run = await ctx.controller.getRun(args.runId);
    const services = [];
    for (const s of run.services || []) {
      const plan = await ctx.store.plans.latest(run._id ?? run.runId, s.serviceId);
      services.push({ ...s, planRevision: plan?.revision ?? null, plan: plan ? { revision: plan.revision, savedAt: plan.savedAt } : null });
    }
    const { _id, ...rest } = run;
    const out = { ...rest, runId: run.runId ?? _id, services, expose: run.expose || [], owner: run.owner ?? null, expiresAt: run.expiresAt ?? null };
    if (out.config !== undefined) out.config = visibleConfig(user, run);
    return maskRun(user, out);
  }

  /** POST /api/sim/runs (config object or baseline reference only). */
  async function startRun(args, extra) {
    const body = {
      config: isPlainObject(args?.config) ? args.config : undefined,
      ...(args?.baseline !== undefined ? { baseline: args.baseline } : {}),
      ...(args?.name !== undefined ? { name: args.name } : {}),
    };
    return runs.createRun(body, callOpts(extra));
  }

  /** POST /api/sim/runs/:runId/stop */
  async function stopRun(args, extra) {
    return runs.stopRun(args?.runId, callOpts(extra));
  }

  /** GET /api/sim/runs/:runId/events, with inline bodies. */
  async function queryEvents(args) {
    await requireRun(args.runId);
    const f = isPlainObject(args.filter) ? args.filter : {};
    const params = {};
    for (const k of ['service', 'direction', 'decision', 'kind', 'trace']) {
      if (f[k] !== undefined && f[k] !== null && f[k] !== '') params[k] = String(f[k]);
    }
    if (f.operation !== undefined && f.operation !== null && f.operation !== '') params.op = String(f.operation);
    const requested = Number(args.limit);
    const limit = Number.isInteger(requested) && requested > 0 ? Math.min(requested, MCP_EVENTS_MAX_LIMIT) : MCP_EVENTS_DEFAULT_LIMIT;
    const items = [];
    for await (const e of query().iterateEvents(args.runId, params, limit)) {
      items.push(e);
      if (items.length >= limit) break;
    }
    return { items };
  }

  /** GET /api/sim/runs/:runId/coverage, optionally narrowed to one service. */
  async function getCoverage(args) {
    await requireRun(args.runId);
    const out = await query().coverage(args.runId);
    if (args.serviceId) return { ...out, items: (out.items || []).filter((i) => i.serviceId === args.serviceId) };
    return out;
  }

  /** POST /api/sim/plans/preview */
  async function previewPlan(args) {
    const config = requireValidConfig({ config: args?.config });
    const prep = await ctx.controller.prepare(config, { dryRun: true });
    const globalWarnings = (prep.warnings || []).filter((w) => !w.serviceId);
    const services = (prep.services || []).map((s) => {
      const out = previewService(s);
      const extraWarnings = (prep.warnings || []).filter((w) => w.serviceId === s.serviceId);
      out.warnings = extraWarnings.length ? extraWarnings : out.warnings;
      return out;
    });
    return { services, protocols: prep.protocols || [], warnings: globalWarnings };
  }

  const runId = z.string().min(1).describe('Run id');
  return [
    {
      name: 'sim_list_runs',
      description: 'List simulation runs (same rows as GET /api/sim/runs; in team mode only your own runs).',
      inputSchema: {
        status: z.union([z.string(), z.array(z.string())]).optional()
          .describe('Status filter, e.g. "running" or ["running","degraded"]'),
        limit: z.number().int().min(1).max(500).optional().describe('Maximum rows'),
      },
      handler: listRuns,
    },
    {
      name: 'sim_get_run',
      description: 'Get one run with its services, plan revisions and exposed ports (GET /api/sim/runs/:runId).',
      inputSchema: { runId },
      handler: getRun,
    },
    {
      name: 'sim_start_run',
      description: 'Start a run from a simulation config object or a baseline ("name" or "name@revision"). Returns { runId, warnings }.',
      inputSchema: {
        config: configObject.optional().describe('Simulation config (airsim/v1) as an object'),
        baseline: z.string().optional().describe('Baseline reference "name" or "name@revision"'),
        name: z.string().optional().describe('Run name'),
      },
      handler: startRun,
    },
    {
      name: 'sim_stop_run',
      description: 'Stop a run (owner, service-token maintainer or admin only).',
      inputSchema: { runId },
      handler: stopRun,
    },
    {
      name: 'sim_query_events',
      description: `Query traffic events of a run, newest first, with request/response bodies (limit <= ${MCP_EVENTS_MAX_LIMIT}).`,
      inputSchema: {
        runId,
        filter: z.object({
          service: z.string().optional(),
          direction: z.string().optional().describe('ingress | egress'),
          decision: z.string().optional().describe('simulate | bypass | ...'),
          kind: z.string().optional().describe('Event kind or comma list (http, jsonrpc, ws-message, tcp, ...)'),
          trace: z.string().optional().describe('Trace id'),
          operation: z.string().optional().describe('Operation key, e.g. "GET /products/{productId}"'),
        }).optional(),
        limit: z.number().int().min(1).max(MCP_EVENTS_MAX_LIMIT).optional(),
      },
      handler: queryEvents,
    },
    {
      name: 'sim_get_coverage',
      description: 'Operation coverage of a run: calls, error rate, p95 and violations per operation (GET /api/sim/runs/:runId/coverage).',
      inputSchema: {
        runId,
        serviceId: z.string().optional().describe('Only operations of this service'),
      },
      handler: getCoverage,
    },
    {
      name: 'sim_preview_plan',
      description: 'Compile a simulation config without starting it and return the plan preview (POST /api/sim/plans/preview).',
      inputSchema: {
        config: z.union([configObject, z.string()]).describe('Simulation config object (or YAML text)'),
      },
      handler: previewPlan,
    },
  ];
}
