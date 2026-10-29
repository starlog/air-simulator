// Fetch helpers for the /api/sim API and an EventSource helper for run streams.

const BASE = '/api/sim';

/** Error thrown for non-2xx API responses. */
export class ApiError extends Error {
  constructor(status, body) {
    super((body && body.error) || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body && body.code;
    this.errors = body && body.errors;
    this.body = body;
  }
}

function buildUrl(path, query) {
  const url = path.startsWith('/api/') ? path : `${BASE}${path.startsWith('/') ? '' : '/'}${path}`;
  if (!query) return url;
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) v.forEach((item) => params.append(k, String(item)));
    else params.set(k, String(v));
  }
  const qs = params.toString();
  return qs ? `${url}?${qs}` : url;
}

/**
 * Performs a JSON request against the API.
 * @param {string} method
 * @param {string} path Path relative to /api/sim (or absolute /api/...).
 * @param {{ query?: object, body?: unknown, signal?: AbortSignal }} [options]
 * @returns {Promise<any>} Parsed JSON body (null for 204).
 */
export async function request(method, path, { query, body, signal } = {}) {
  const init = { method, headers: { accept: 'application/json' }, signal };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(buildUrl(path, query), init);
  const text = res.status === 204 ? '' : await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text };
    }
  }
  if (res.status === 401 && typeof window !== 'undefined' && !String(window.location.hash).startsWith('#/login')) {
    window.location.hash = '#/login';
  }
  if (!res.ok) throw new ApiError(res.status, data);
  return data;
}

export const apiGet = (path, query, options) => request('GET', path, { ...options, query });
export const apiPost = (path, body, options) => request('POST', path, { ...options, body });
export const apiPut = (path, body, options) => request('PUT', path, { ...options, body });
export const apiDelete = (path, options) => request('DELETE', path, options);

/**
 * Subscribes to a server-sent event stream.
 * @param {string} path Path relative to /api/sim, e.g. `/runs/${runId}/stream`.
 * @param {Record<string, (data: any, event: MessageEvent) => void>} handlers Event name -> handler
 *   ('message' for unnamed events, 'error' for connection errors).
 * @param {object} [query]
 * @returns {() => void} Unsubscribe function.
 */
export function openEventStream(path, handlers = {}, query) {
  const source = new EventSource(buildUrl(path, query));
  for (const [name, handler] of Object.entries(handlers)) {
    if (name === 'error') {
      source.addEventListener('error', (ev) => handler(null, ev));
      continue;
    }
    source.addEventListener(name, (ev) => {
      let data = ev.data;
      try {
        data = JSON.parse(ev.data);
      } catch {
        // keep raw text
      }
      handler(data, ev);
    });
  }
  return () => source.close();
}

// Spec-named helpers.
export const getJSON = (path, query, options) => request('GET', path, { ...options, query });
export const postJSON = (path, body, options) => request('POST', path, { ...options, body });
export const del = (path, options) => request('DELETE', path, options);

/**
 * Opens the run event stream with auto-reconnect (exponential backoff, max 15 s).
 * Handlers: { snapshot, event, status, open, error, ...any named SSE event }.
 * @param {string} runId
 * @param {Record<string, Function>} [handlers]
 * @returns {() => void} close function
 */
export function openStream(runId, handlers = {}) {
  let source = null;
  let closed = false;
  let retry = 1000;
  let timer = null;
  const connect = () => {
    if (closed) return;
    source = new EventSource(buildUrl(`/runs/${encodeURIComponent(runId)}/stream`));
    source.onopen = () => {
      retry = 1000;
      handlers.open?.();
    };
    for (const [name, handler] of Object.entries(handlers)) {
      if (name === 'open' || name === 'error') continue;
      source.addEventListener(name, (ev) => {
        let data = ev.data;
        try {
          data = JSON.parse(ev.data);
        } catch {
          // keep raw
        }
        handler(data, ev);
      });
    }
    source.onerror = (ev) => {
      handlers.error?.(null, ev);
      source.close();
      if (closed) return;
      timer = setTimeout(connect, retry);
      retry = Math.min(retry * 2, 15000);
    };
  };
  connect();
  return () => {
    closed = true;
    clearTimeout(timer);
    source?.close();
  };
}
