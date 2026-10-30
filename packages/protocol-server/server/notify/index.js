// Slack notifications (docs/m4-contracts.md §S4).
// Hub frames are mapped to notification kinds; each kind posts one Slack message to the webhook stored on the run's
// baseline (or on the changed baseline). Messages are deduplicated for 24 h and retried 1 s / 4 s / 16 s; a final
// failure is audited as `notify.failed`. Delivery never blocks or fails the publisher (runs are unaffected).

/** Notification kinds. */
export const NOTIFY_KINDS = ['run-failed', 'conformance-failed', 'baseline-changed', 'protocol-update'];
/** Delays between attempts: 3 retries after the first attempt. */
export const RETRY_DELAYS_MS = [1000, 4000, 16000];
/** How long a dedupe key suppresses repeated messages. */
export const DEDUPE_MS = 24 * 60 * 60 * 1000;
/** Timeout of one webhook POST. */
export const SEND_TIMEOUT_MS = 10000;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Slack mrkdwn escaping of user-provided text (&, <, >). */
function esc(v) {
  return String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Is the webhook URL acceptable? https always; http only when allowHttp.
 * @param {unknown} url
 * @param {boolean} allowHttp
 * @returns {boolean}
 */
export function isValidWebhookUrl(url, allowHttp) {
  if (typeof url !== 'string' || !url) return false;
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'https:') return true;
  return !!allowHttp && u.protocol === 'http:';
}

/**
 * Builds the Slack payload `{ text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] }`.
 * @param {string} text
 */
export function slackPayload(text) {
  return { text, blocks: [{ type: 'section', text: { type: 'mrkdwn', text } }] };
}

/**
 * Creates the notifier. start() subscribes to ctx.hub.on and maps hub frames to notification kinds
 * (`run-failed`, `conformance-failed`, `baseline-changed`, `protocol-update`); stop() unsubscribes.
 * @param {object} ctx Application context (hub, store, team, secrets, auth, config, log).
 * @param {{ fetch?: typeof fetch, sleep?: (ms: number) => Promise<void>, now?: () => number,
 *   retryDelaysMs?: number[], dedupeMs?: number, timeoutMs?: number }} [opts] Test hooks (injectable timers).
 * @returns {{ start: () => void, stop: () => void,
 *   notify: (kind: string, data: object) => Promise<{ status: string, key?: string }>,
 *   idle: () => Promise<void> }}
 *   notify resolves with status 'sent' | 'failed' | 'duplicate' | 'no-webhook' | 'ignored' | 'stopped'.
 */
export function createNotifier(ctx, opts = {}) {
  const log = ctx?.log;
  const doFetch = opts.fetch ?? ((...a) => fetch(...a));
  const now = opts.now ?? Date.now;
  const delays = opts.retryDelaysMs ?? RETRY_DELAYS_MS;
  const dedupeMs = opts.dedupeMs ?? DEDUPE_MS;
  const timeoutMs = opts.timeoutMs ?? SEND_TIMEOUT_MS;

  /** @type {Map<string, number>} dedupe key -> expiry (ms) */
  const seen = new Map();
  /** Pending default-sleep timers (cancelled on stop). */
  const timers = new Set();
  /** In-flight deliveries (for idle()). */
  const inflight = new Set();
  let off = null;
  let stopped = false;

  const sleep = opts.sleep ?? ((ms) => new Promise((resolve) => {
    const t = setTimeout(() => {
      timers.delete(entry);
      resolve();
    }, ms);
    t.unref?.();
    const entry = { t, resolve };
    timers.add(entry);
  }));

  function publicUrl() {
    return String(ctx?.config?.publicUrl || '').replace(/\/+$/, '');
  }

  function sweep(t) {
    for (const [k, exp] of seen) if (exp <= t) seen.delete(k);
  }

  async function loadRun(runId) {
    if (!runId || runId === '*' || typeof ctx?.store?.runs?.get !== 'function') return null;
    try {
      return await ctx.store.runs.get(runId);
    } catch (err) {
      log?.warn?.({ err: err.message, runId }, 'notify: loading run failed');
      return null;
    }
  }

  /** Decrypted webhook of a baseline, or null. */
  async function webhookOf(baselineName) {
    if (!baselineName || typeof ctx?.team?.baselines?.get !== 'function') return null;
    let doc;
    try {
      doc = await ctx.team.baselines.get(baselineName);
    } catch (err) {
      log?.warn?.({ err: err.message, baseline: baselineName }, 'notify: loading baseline failed');
      return null;
    }
    const stored = doc?.notify?.slack?.webhook;
    if (typeof stored !== 'string' || !stored) return null;
    let url;
    try {
      url = typeof ctx?.secrets?.decrypt === 'function' ? ctx.secrets.decrypt(stored) : stored;
    } catch (err) {
      log?.warn?.({ err: err.message, baseline: baselineName }, 'notify: webhook cannot be decrypted');
      return null;
    }
    if (!isValidWebhookUrl(url, ctx?.config?.notifyAllowHttp === true)) {
      log?.warn?.({ baseline: baselineName }, 'notify: webhook URL is not allowed (https only)');
      return null;
    }
    return url;
  }

  function runLabel(run, runId) {
    const name = run?.name ? `*${esc(run.name)}* ` : '';
    return `${name}(\`${esc(runId)}\`)`;
  }

  function runLink(runId) {
    return `<${publicUrl()}/#/runs/${encodeURIComponent(runId)}|Run 열기>`;
  }

  /**
   * Resolves { key, baseline, text } for a kind, or null when the data does not describe a notification.
   */
  async function describe(kind, data) {
    const d = isObj(data) ? data : {};
    if (kind === 'baseline-changed') {
      const name = d.name ?? d.baseline;
      if (typeof name !== 'string' || !name) return null;
      const revision = d.revision ?? null;
      const actor = d.actor ? ` · 변경자 ${esc(d.actor)}` : '';
      const text = [
        `:memo: 베이스라인 *${esc(name)}* 이(가) 변경되었습니다 (리비전 ${esc(revision ?? '-')}${actor}).`,
        `<${publicUrl()}/#/baselines/${encodeURIComponent(name)}|베이스라인 열기>`,
      ].join('\n');
      return { key: `${kind}:${name}:${revision ?? ''}`, baseline: name, target: { kind: 'baseline', id: name }, text };
    }

    const runId = d.runId;
    if (typeof runId !== 'string' || !runId || runId === '*') return null;
    const run = d.run ?? (await loadRun(runId));
    const baseline = d.baseline ?? run?.baseline?.name ?? null;
    const target = { kind: 'run', id: runId };
    const label = runLabel(run, runId);

    if (kind === 'run-failed') {
      const reason = d.reason ? `\n사유: ${esc(d.reason)}` : '';
      const text = `:x: Run ${label} 이(가) 실패했습니다.${reason}\n${runLink(runId)}`;
      return { key: `${kind}:${runId}:failed`, baseline, target, text };
    }
    if (kind === 'conformance-failed') {
      const s = isObj(d.summary) ? d.summary : {};
      const counts = `실패 ${Number(s.failed) || 0}건, 통과 ${Number(s.passed) || 0}건`;
      const text = `:warning: Run ${label} 의 적합성 검사가 실패했습니다 (${counts}, 보고서 \`${esc(d.reportId)}\`).\n${runLink(runId)}`;
      return { key: `${kind}:${runId}:${d.reportId ?? ''}`, baseline, target, text };
    }
    if (kind === 'protocol-update') {
      const svc = d.serviceId ? ` 서비스 \`${esc(d.serviceId)}\`` : '';
      const text = `:bell: Run ${label}${svc} 의 프로토콜 \`${esc(d.protocolId)}\` 에 새 버전이 있습니다 (${esc(d.current ?? '-')} → ${esc(d.available)}).\n${runLink(runId)}`;
      return { key: `${kind}:${runId}:${d.protocolId ?? ''}@${d.available ?? ''}`, baseline, target, text };
    }
    return null;
  }

  async function audit(action, target, detail) {
    try {
      if (typeof ctx?.auth?.audit === 'function') {
        await ctx.auth.audit(null, action, target, detail);
      } else if (typeof ctx?.team?.audit?.record === 'function') {
        await ctx.team.audit.record({ actor: { userId: null, email: null }, action, target, detail, ip: null });
      }
    } catch (err) {
      log?.warn?.({ err: err.message, action }, 'notify: audit failed');
    }
  }

  async function postOnce(url, payload) {
    const res = await doFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Drain the body so the connection can be reused.
    try {
      await res.text?.();
    } catch {
      // ignore
    }
    if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
  }

  /** First attempt plus one retry per delay; returns true when delivered. */
  async function deliver(url, payload) {
    let lastErr = null;
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (attempt > 0) {
        await sleep(delays[attempt - 1]);
        if (stopped) return { ok: false, stopped: true, attempts: attempt, error: lastErr };
      }
      try {
        await postOnce(url, payload);
        return { ok: true, attempts: attempt + 1 };
      } catch (err) {
        lastErr = err?.message ?? String(err);
      }
    }
    return { ok: false, attempts: delays.length + 1, error: lastErr };
  }

  /**
   * Sends one notification of the given kind (deduplicated, retried 1 s / 4 s / 16 s, audit notify.failed).
   * @param {string} kind
   * @param {object} data Kind data: runId (+ reason | reportId, summary | serviceId, protocolId, current, available)
   *   or { name, revision, actor } for baseline-changed. `baseline` overrides the run's baseline name.
   */
  async function notify(kind, data) {
    if (!NOTIFY_KINDS.includes(kind)) return { status: 'ignored' };
    const info = await describe(kind, data);
    if (!info) return { status: 'ignored' };
    const t = now();
    sweep(t);
    if (seen.has(info.key)) return { status: 'duplicate', key: info.key };
    const url = await webhookOf(info.baseline);
    if (!url) return { status: 'no-webhook', key: info.key };
    // Re-check after the lookups: a concurrent frame may have claimed the key meanwhile.
    if (seen.has(info.key)) return { status: 'duplicate', key: info.key };
    seen.set(info.key, t + dedupeMs);
    const out = await deliver(url, slackPayload(info.text));
    if (out.ok) return { status: 'sent', key: info.key };
    if (out.stopped) return { status: 'stopped', key: info.key };
    log?.warn?.({ kind, key: info.key, err: out.error }, 'notify: webhook delivery failed');
    await audit('notify.failed', info.target, {
      kind,
      key: info.key,
      baseline: info.baseline,
      attempts: out.attempts,
      error: out.error,
    });
    return { status: 'failed', key: info.key };
  }

  /** Maps a hub frame to a kind (or null). */
  function kindOf(runId, type, data) {
    if (!isObj(data)) return null;
    if (type === 'run.status') {
      // Cleanup frames repeat the final status with leftovers: only the transition notifies.
      if (data.status !== 'failed' || Object.hasOwn(data, 'leftovers')) return null;
      return ['run-failed', { runId: data.runId ?? runId, reason: data.reason ?? null }];
    }
    if (type === 'conformance.finished') {
      if (!(Number(data.summary?.failed) > 0)) return null;
      return ['conformance-failed', { runId: data.runId ?? runId, reportId: data.reportId, summary: data.summary }];
    }
    if (type === 'baseline.changed') {
      return ['baseline-changed', { name: data.name, revision: data.revision, actor: data.actor ?? null }];
    }
    if (type === 'alert' && data.kind === 'target-update') {
      return ['protocol-update', { ...data, runId: data.runId ?? runId }];
    }
    return null;
  }

  function track(p) {
    inflight.add(p);
    p.finally(() => inflight.delete(p)).catch(() => {});
    return p;
  }

  function onFrame(runId, type, data) {
    if (stopped) return;
    const mapped = kindOf(runId, type, data);
    if (!mapped) return;
    // Fire and forget: the publisher (and the run) never waits for or sees a notification failure.
    track(notify(mapped[0], mapped[1]).catch((err) => {
      log?.warn?.({ err: err?.message, type }, 'notify: handling hub frame failed');
    }));
  }

  /** Starts listening for hub frames. */
  function start() {
    stopped = false;
    if (off || typeof ctx?.hub?.on !== 'function') return;
    off = ctx.hub.on(onFrame);
  }

  /** Stops listening and cancels pending retries. */
  function stop() {
    stopped = true;
    if (off) {
      off();
      off = null;
    }
    for (const entry of [...timers]) {
      clearTimeout(entry.t);
      timers.delete(entry);
      entry.resolve();
    }
  }

  /** Resolves once every in-flight delivery started from hub frames has finished. */
  async function idle() {
    while (inflight.size) await Promise.allSettled([...inflight]);
  }

  return { start, stop, notify, idle };
}
