// Control channel connection to the Protocol Server (plan updates, conformance jobs).
import { ingestEndpoint } from './config.js';

/**
 * Incremental Server-Sent Events parser (WHATWG event-stream rules: event/data/id fields,
 * ':' comments, CR/LF/CRLF line endings, multi-line data joined with '\n').
 * @param {(msg: { event: string, data: string, id?: string }) => void} onMessage
 * @returns {{ push(text: string): void, end(): void }}
 */
export function createSseParser(onMessage) {
  let buf = '';
  let event = '';
  let data = [];
  let id;
  let pendingCR = false;

  function dispatch() {
    if (data.length) onMessage({ event: event || 'message', data: data.join('\n'), id });
    event = '';
    data = [];
  }

  function line(l) {
    if (l === '') {
      dispatch();
      return;
    }
    if (l.startsWith(':')) return;
    const i = l.indexOf(':');
    const field = i === -1 ? l : l.slice(0, i);
    let value = i === -1 ? '' : l.slice(i + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
    else if (field === 'id') id = value;
    // 'retry' and unknown fields are ignored.
  }

  return {
    push(text) {
      buf += text;
      let start = 0;
      for (let i = 0; i < buf.length; i += 1) {
        const ch = buf[i];
        if (ch === '\n' && pendingCR) {
          // second half of a CRLF already handled at the CR
          pendingCR = false;
          start = i + 1;
          continue;
        }
        pendingCR = false;
        if (ch === '\r' || ch === '\n') {
          line(buf.slice(start, i));
          start = i + 1;
          if (ch === '\r') pendingCR = true;
        }
      }
      buf = buf.slice(start);
    },
    end() {
      // An incomplete trailing event is discarded per the SSE spec.
      buf = '';
      event = '';
      data = [];
    },
  };
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener?.('abort', done);
      resolve();
    }
    signal?.addEventListener?.('abort', done, { once: true });
  });

function errorMessage(err) {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err;
  return err.message || String(err);
}

/**
 * Control channel connection to the Protocol Server (plan updates, conformance jobs).
 *
 * Opens GET /ingest/v1/control (SSE) with the proxy token and keeps it open, reconnecting with
 * exponential backoff. Each `command` event's JSON data `{ type, requestId, ...payload }` is
 * dispatched to handlers[type](payload); the outcome is acknowledged with
 * POST /ingest/v1/control/ack { requestId, ok, result?, error? }. Unknown types are acked with ok false.
 * @param {object} cfg Proxy config ({ ingestUrl, token }).
 * @param {object} handlers Command handlers keyed by type ('plan.updated', 'flush', 'probe.meta',
 *   'conform.run', 'shutdown', ...). Optional onConnect() / onDisconnect(err) callbacks may be given
 *   here or in options.
 * @param {object} [options] { fetch, minBackoffMs = 500, maxBackoffMs = 30000, idleTimeoutMs = 45000,
 *   onConnect, onDisconnect, onError }
 * @returns {object} { connected(), close() }
 */
export function connectControl(cfg, handlers = {}, options = {}) {
  const doFetch = options.fetch || globalThis.fetch;
  const minBackoffMs = options.minBackoffMs ?? 500;
  const maxBackoffMs = options.maxBackoffMs ?? 30000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 45000;
  const onConnect = options.onConnect || handlers.onConnect;
  const onDisconnect = options.onDisconnect || handlers.onDisconnect;
  const onError = options.onError || (() => {});
  const url = ingestEndpoint(cfg, '/control');
  const ackUrl = ingestEndpoint(cfg, '/control/ack');
  const life = new AbortController();
  let isConnected = false;
  let attempt = 0;
  let current = null; // AbortController of the open stream

  const safe = (fn, ...args) => {
    try {
      const r = fn?.(...args);
      if (r && typeof r.catch === 'function') r.catch((err) => onError(err));
    } catch (err) {
      onError(err);
    }
  };

  async function ack(body) {
    for (let i = 0; i < 3 && !life.signal.aborted; i += 1) {
      try {
        const res = await doFetch(ackUrl, {
          method: 'POST',
          headers: { authorization: `Bearer ${cfg.token}`, 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10000),
        });
        await res.arrayBuffer().catch(() => {});
        if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429)) return;
      } catch (err) {
        onError(err);
      }
      await sleep(200 * (i + 1), life.signal);
    }
  }

  async function runCommand(cmd) {
    const { type, requestId } = cmd;
    const handler = typeof type === 'string' && type !== 'onConnect' && type !== 'onDisconnect' ? handlers[type] : undefined;
    let reply;
    if (typeof handler !== 'function') {
      reply = { requestId, ok: false, error: `unknown command: ${type}` };
    } else {
      try {
        const result = await handler(cmd);
        reply = { requestId, ok: true, result: result === undefined ? null : result };
      } catch (err) {
        reply = { requestId, ok: false, error: errorMessage(err) };
      }
    }
    if (requestId !== undefined && requestId !== null) await ack(reply);
  }

  function onMessage(msg) {
    if (msg.event !== 'command' && msg.event !== 'message') return;
    let cmd;
    try {
      cmd = JSON.parse(msg.data);
    } catch (err) {
      onError(new Error(`invalid control message: ${errorMessage(err)}`));
      return;
    }
    if (!cmd || typeof cmd !== 'object') return;
    runCommand(cmd).catch((err) => onError(err));
  }

  async function connectOnce() {
    const ctrl = new AbortController();
    current = ctrl;
    const abortAll = () => ctrl.abort();
    life.signal.addEventListener('abort', abortAll, { once: true });
    let idle = null;
    const armIdle = () => {
      if (idle) clearTimeout(idle);
      idle = setTimeout(() => ctrl.abort(new Error('control channel idle timeout')), idleTimeoutMs);
      idle.unref?.();
    };
    try {
      const res = await doFetch(url, {
        headers: {
          authorization: `Bearer ${cfg.token}`,
          accept: 'text/event-stream',
          'cache-control': 'no-cache',
        },
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) {
        await res.body?.cancel?.().catch(() => {});
        throw new Error(`control channel HTTP ${res.status}`);
      }
      isConnected = true;
      attempt = 0;
      safe(onConnect);
      armIdle();
      const parser = createSseParser(onMessage);
      const decoder = new TextDecoder();
      const reader = res.body.getReader();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        armIdle();
        parser.push(decoder.decode(value, { stream: true }));
      }
      parser.push(decoder.decode());
      parser.end();
      return null;
    } catch (err) {
      return err;
    } finally {
      if (idle) clearTimeout(idle);
      life.signal.removeEventListener('abort', abortAll);
      current = null;
      if (isConnected) {
        isConnected = false;
        safe(onDisconnect);
      }
    }
  }

  (async () => {
    while (!life.signal.aborted) {
      const err = await connectOnce();
      if (life.signal.aborted) break;
      if (err) onError(err);
      attempt += 1;
      const delay = Math.min(maxBackoffMs, minBackoffMs * 2 ** Math.min(attempt - 1, 20));
      await sleep(delay, life.signal);
    }
  })().catch((err) => onError(err));

  return {
    connected: () => isConnected,
    close() {
      life.abort();
      current?.abort();
    },
  };
}
