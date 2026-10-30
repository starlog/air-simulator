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
const REPLAY_MS = 60000;

/**
 * Creates the hub.
 * @param {{ keepAliveMs?: number, replayMs?: number, now?: () => number }} [opts]
 * @returns {{ publish: (runId: string, type: string, data?: any) => void,
 *   publishGlobal: (type: string, data?: any) => void,
 *   subscribe: (runId: string, res: object, opts?: { lastEventId?: string }) => () => void,
 *   close: () => void, subscriberCount: (runId?: string) => number,
 *   on: (fn: (runId: string, type: string, data: any) => void) => () => void }}
 */
export function createHub(opts = {}) {
  const keepAliveMs = opts.keepAliveMs ?? KEEPALIVE_MS;
  const replayMs = opts.replayMs ?? REPLAY_MS;
  const now = opts.now ?? Date.now;
  /** @type {Map<string, Set<object>>} */
  const subs = new Map();
  /** @type {Map<object, { timer: any, runId: string }>} */
  const meta = new Map();
  /** In-process listeners (M4 §S4): called once per publish/publishGlobal after SSE delivery. */
  /** @type {Set<(runId: string, type: string, data: any) => void>} */
  const listeners = new Set();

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

  // Replay buffers: bucket key (runId or '*') -> { seq, frames: [{ seq, ts, type, data }] }.
  /** @type {Map<string, { seq: number, frames: any[] }>} */
  const buckets = new Map();
  let lastSweep = now();

  function prune(bucket, t) {
    let i = 0;
    while (i < bucket.frames.length && t - bucket.frames[i].ts > replayMs) i++;
    if (i > 0) bucket.frames.splice(0, i);
  }

  function sweep(t) {
    if (t - lastSweep < Math.max(1000, replayMs / 6)) return;
    lastSweep = t;
    for (const [key, bucket] of buckets) {
      prune(bucket, t);
      if (bucket.frames.length === 0 && !subs.has(key)) buckets.delete(key);
    }
  }

  function record(key, type, data) {
    const t = now();
    sweep(t);
    let bucket = buckets.get(key);
    if (!bucket) buckets.set(key, (bucket = { seq: 0, frames: [] }));
    prune(bucket, t);
    const entry = { seq: ++bucket.seq, ts: t, type, data };
    bucket.frames.push(entry);
    return entry;
  }

  function frameFor(key, entry, withId) {
    const text = frame(entry.type, entry.data);
    return withId ? `id: ${key}:${entry.seq}\n${text}` : text;
  }

  // Frame ids are assigned here (the delivery path), once per bucket.
  function deliver(key, type, data) {
    const entry = record(key, type, data);
    const set = subs.get(key);
    if (!set) return;
    const plain = frame(type, data);
    const withId = `id: ${key}:${entry.seq}\n${plain}`;
    for (const res of [...set]) {
      const text = meta.get(res)?.ids ? withId : plain;
      if (!safeWrite(res, text)) unsubscribe(res);
    }
  }

  // Listener errors (sync throws and rejected promises) never break delivery or other listeners.
  function notifyListeners(runId, type, data) {
    if (listeners.size === 0) return;
    for (const fn of [...listeners]) {
      try {
        const out = fn(runId, type, data);
        if (out && typeof out.then === 'function') out.then(undefined, () => {});
      } catch {
        // ignore: a failing listener must not affect the publisher
      }
    }
  }

  function publish(runId, type, data) {
    deliver(runId, type, data);
    if (runId !== '*') deliver('*', type, data);
    notifyListeners(runId, type, data);
  }

  function publishGlobal(type, data) {
    deliver('*', type, data);
    notifyListeners('*', type, data);
  }

  /**
   * Registers an in-process listener called as fn(runId, type, data) after every publish (runId of the run) and
   * publishGlobal (runId '*'). Errors thrown by the listener are caught.
   * @param {(runId: string, type: string, data: any) => void} fn
   * @returns {() => void} unsubscribe
   */
  function on(fn) {
    if (typeof fn !== 'function') throw new TypeError('hub.on expects a function');
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  function replay(runId, res, lastEventId) {
    const m = /^(.*):(\d+)$/.exec(String(lastEventId ?? ''));
    if (!m || m[1] !== runId) return;
    const bucket = buckets.get(runId);
    if (!bucket) return;
    prune(bucket, now());
    const after = Number(m[2]);
    for (const entry of [...bucket.frames]) {
      if (entry.seq <= after) continue;
      if (!safeWrite(res, frameFor(runId, entry, true))) {
        unsubscribe(res);
        return;
      }
    }
  }

  /**
   * Subscribes a response. Passing an options object enables `id:` lines on live frames;
   * `lastEventId` (`<runId>:<seq>`) replays the last 60 s of newer frames first.
   */
  function subscribe(runId, res, subOpts) {
    if (meta.has(res)) return () => unsubscribe(res);
    const timer = setInterval(() => {
      if (!safeWrite(res, ': keep-alive\n\n')) unsubscribe(res);
    }, keepAliveMs);
    timer.unref?.();
    meta.set(res, { timer, runId, ids: subOpts != null });
    let set = subs.get(runId);
    if (!set) subs.set(runId, (set = new Set()));
    set.add(res);
    if (typeof res.on === 'function') res.on('close', () => unsubscribe(res));
    if (subOpts?.lastEventId) replay(runId, res, subOpts.lastEventId);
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

  return { publish, publishGlobal, subscribe, close, subscriberCount, on };
}

export { KEEPALIVE_MS, REPLAY_MS };
