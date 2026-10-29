// airsim logs command.
import { parseKeyValues } from '../args.js';

function line(e) {
  const t = e.ts ?? e.time ?? e.timestamp ?? '';
  const time = typeof t === 'number' ? new Date(t).toISOString() : t;
  const lat = e.latencyMs ?? e.latency;
  return [time, e.direction ?? '', e.peer ?? '', e.operation ?? e.operationKey ?? '', e.decision ?? '', e.status ?? '', lat !== undefined ? `${lat}ms` : ''].join('\t');
}

/** Runs "logs <runId> [--service] [--filter k=v] [--follow]". */
export async function run(args, ctx) {
  const id = args.positionals[0];
  if (!id) { ctx.stderr.write('오류: runId 가 필요합니다\n'); return 2; }
  let query;
  try { query = { ...parseKeyValues(args.options.filter) }; } catch (e) { ctx.stderr.write(`오류: ${e.message}\n`); return 2; }
  if (args.options.service) query.service = args.options.service;
  const res = await ctx.api.get(`/api/sim/runs/${id}/events`, query);
  const events = Array.isArray(res) ? res : res?.events || res?.items || [];
  for (const e of events) ctx.stdout.write((args.options.json ? JSON.stringify(e) : line(e)) + '\n');
  if (args.options.follow) {
    for await (const ev of ctx.api.stream(`/api/sim/runs/${id}/stream`, query)) {
      if (ev.event !== 'event.sample') continue;
      const e = ev.json;
      if (e) ctx.stdout.write((args.options.json ? JSON.stringify(e) : line(e)) + '\n');
    }
  }
  return 0;
}
