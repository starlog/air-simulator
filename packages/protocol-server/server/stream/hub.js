// In-process pub/sub hub feeding the SSE stream.

export const EVENT_TYPES = [
  'snapshot',
  'run.status',
  'service.status',
  'metrics.tick',
  'event.sample',
  'plan.updated',
  'layout.updated',
  'alert',
];

const KEEPALIVE_MS = 15000;

/**
 * Creates the hub.
 * @param {{ keepAliveMs?: number }} [opts]
 * @returns {{ publish: (runId: string, type: string, data?: any) => void,
 *   publishGlobal: (type: string, data?: any) => void,
 *   subscribe: (runId: string, res: object) => () => void,
 *   close: () => void, subscriberCount: (runId?: string) => number }}
 */
export function createHub(opts = {}) {
  const keepAliveMs = opts.keepAliveMs ?? KEEPALIVE_MS;
  /** @type {Map<string, Set<object>>} */
  const subs = new Map();
  /** @type {Map<object, { timer: any, runId: string }>} */
  const meta = new Map();

  function frame(type, data) {
    return `event: ${type}\ndata: ${JSON.stringify(data ?? null)}\n\n`;
  }

  function safeWrite(res, text) {
    try {
      res.write(text);
      return true;
    } catch {
      return false;
    }
  }

  function unsubscribe(res) {
    const m = meta.get(res);
    if (!m) return;
    meta.delete(res);
    clearInterval(m.timer);
    const set = subs.get(m.runId);
    if (set) {
      set.delete(res);
      if (set.size === 0) subs.delete(m.runId);
    }
  }

  function deliver(runId, text) {
    const set = subs.get(runId);
    if (!set) return;
    for (const res of [...set]) {
      if (!safeWrite(res, text)) unsubscribe(res);
    }
  }

  function publish(runId, type, data) {
    const text = frame(type, data);
    deliver(runId, text);
    if (runId !== '*') deliver('*', text);
  }

  function publishGlobal(type, data) {
    deliver('*', frame(type, data));
  }

  function subscribe(runId, res) {
    if (meta.has(res)) return () => unsubscribe(res);
    const timer = setInterval(() => {
      if (!safeWrite(res, ': keep-alive\n\n')) unsubscribe(res);
    }, keepAliveMs);
    timer.unref?.();
    meta.set(res, { timer, runId });
    let set = subs.get(runId);
    if (!set) subs.set(runId, (set = new Set()));
    set.add(res);
    if (typeof res.on === 'function') res.on('close', () => unsubscribe(res));
    return () => unsubscribe(res);
  }

  function close() {
    for (const res of [...meta.keys()]) {
      unsubscribe(res);
      try {
        res.end?.();
      } catch {
        // ignore
      }
    }
  }

  function subscriberCount(runId) {
    if (runId === undefined) return meta.size;
    return subs.get(runId)?.size ?? 0;
  }

  return { publish, publishGlobal, subscribe, close, subscriberCount };
}

export { KEEPALIVE_MS };
