// airsim swap <runId> <svc> --image <ref> | --virtual: live Target swap (M3 §S6, FR-1.12b).
import { ApiError } from '../api.js';

const FINAL = new Set(['done', 'failed', 'rolled-back']);
const POLL_MS = 1000;

const last = (v) => (Array.isArray(v) ? v[v.length - 1] : v);

/**
 * Watches one run for swap progress. The SSE stream is opened before the swap request is sent so no frame is
 * missed; polling the run doc's swaps[] is the fallback (stream failure, or the swap finished before connecting).
 * @returns {{ setSwapId: (id: string) => void, result: Promise<{status: string, error?: any}>, stop: () => void }}
 */
function watchSwap(api, runId, onProgress, pollMs) {
  const base = `/api/sim/runs/${encodeURIComponent(runId)}`;
  let swapId = null;
  let stopped = false;
  let resolve;
  const result = new Promise((r) => { resolve = r; });
  const frames = [];
  const seen = new Set();

  const consider = (f) => {
    if (stopped || !swapId || f.swapId !== swapId || !f.status || seen.has(f.status)) return;
    seen.add(f.status);
    onProgress(f.status);
    if (FINAL.has(f.status)) {
      stopped = true;
      resolve({ status: f.status, error: f.error });
    }
  };
  const drain = () => { for (const f of frames.splice(0)) consider(f); };

  const it = api.stream(`${base}/stream`);
  (async () => {
    try {
      for await (const ev of it) {
        if (stopped) break;
        if (ev.event === 'swap' && ev.json) { frames.push(ev.json); drain(); }
      }
    } catch {
      // the poller covers stream failures
    }
  })();
  const timer = setInterval(async () => {
    if (stopped || !swapId) return;
    try {
      const run = await api.get(base);
      const entry = (run?.swaps || []).find((s) => s.swapId === swapId);
      if (entry) consider({ swapId, status: entry.status, error: entry.error });
    } catch {
      // transient; retry on the next tick
    }
  }, pollMs);

  return {
    setSwapId(id) { swapId = id; drain(); },
    result,
    stop() {
      stopped = true;
      clearInterval(timer);
      it.return?.()?.catch?.(() => {});
    },
  };
}

export async function run(args, ctx) {
  const [runId, serviceId] = args.positionals;
  const image = last(args.options.image);
  const virtualOpt = args.options.virtual;
  const virtual = virtualOpt !== undefined && virtualOpt !== false;
  if (!runId || !serviceId || (!image && !virtual) || (image && virtual)) {
    ctx.err.write('사용법: airsim swap <runId> <svc> --image <ref> | --virtual\n');
    return 2;
  }
  const body = virtual ? { virtual: true } : { image };
  const json = Boolean(args.options.json);
  const say = (s) => { if (!json) ctx.out.write(s + '\n'); };
  const target = virtual ? '가상(simulate)' : image;

  const watch = watchSwap(
    ctx.api, runId,
    (status) => say(`교체 ${status === 'running' ? '진행 중' : status}: ${serviceId} -> ${target}`),
    ctx.swapPollMs ?? POLL_MS,
  );
  try {
    // Let the stream connect before the swap starts (a missed frame is still recovered by polling).
    await new Promise((r) => setTimeout(r, 50));
    const res = await ctx.api.post(`/api/sim/runs/${encodeURIComponent(runId)}/services/${encodeURIComponent(serviceId)}/swap`, body);
    if (!res?.swapId) throw new ApiError({ code: 'swap-failed', message: 'swapId missing in response' });
    say(`교체 요청됨: ${res.swapId}`);
    watch.setSwapId(res.swapId);
    const result = await watch.result;
    if (json) ctx.out.write(JSON.stringify({ swapId: res.swapId, serviceId, ...result }) + '\n');
    if (result.status === 'done') {
      say(`교체 완료: ${serviceId}`);
      return 0;
    }
    const why = result.error ? ` - ${typeof result.error === 'string' ? result.error : result.error.message || JSON.stringify(result.error)}` : '';
    ctx.err.write(`교체 ${result.status === 'rolled-back' ? '실패 (이전 상태로 복구됨)' : '실패'}: ${serviceId}${why}\n`);
    return 4;
  } finally {
    watch.stop();
  }
}
