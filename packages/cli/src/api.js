// HTTP client for the Protocol Server /api/sim API.
import { readFileSync, createWriteStream } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const DEFAULT_SERVER = 'http://localhost:4300';

export class ApiError extends Error {
  constructor({ status = 0, code = 'error', message = '', details } = {}) {
    super(message || code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function readUserConfig() {
  try {
    const v = JSON.parse(readFileSync(join(homedir(), '.airsim', 'config.json'), 'utf8'));
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/**
 * Creates the API client.
 * @param {{ server?: string, baseUrl?: string, fetch?: typeof fetch, token?: string, env?: object }} [options]
 * @returns {object} { server, get, post, delete, del, stream, download }
 */
export function createApi(options = {}) {
  const env = options.env || process.env;
  const user = readUserConfig();
  const server = String(options.server || options.baseUrl || env.AIRSIM_SERVER || user.server || DEFAULT_SERVER).replace(/\/+$/, '');
  const token = options.token || env.AIRSIM_TOKEN || user.token;
  const doFetch = options.fetch || globalThis.fetch;

  const url = (path, query) => {
    const u = new URL(server + (path.startsWith('/') ? path : '/' + path));
    for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    return u.toString();
  };

  async function request(method, path, { body, rawBody, query, headers = {} } = {}) {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    const init = { method, headers: h };
    if (rawBody !== undefined) {
      init.body = rawBody;
      init.duplex = 'half';
    } else if (body !== undefined) {
      h['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    try {
      return await doFetch(url(path, query), init);
    } catch (e) {
      throw new ApiError({ status: 0, code: 'server-unreachable', message: `Cannot reach ${server}: ${e.cause?.code || e.message}` });
    }
  }

  async function toError(res) {
    let data = null;
    const text = await res.text().catch(() => '');
    try { data = text ? JSON.parse(text) : null; } catch { /* non-JSON body */ }
    const err = data && typeof data.error === 'object' ? data.error : data || {};
    return new ApiError({
      status: res.status,
      code: err.code || `http-${res.status}`,
      message: err.message || (typeof data?.error === 'string' ? data.error : text) || res.statusText,
      details: err.details ?? data?.details,
    });
  }

  async function json(method, path, opts) {
    const res = await request(method, path, opts);
    if (!res.ok) throw await toError(res);
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  return {
    server,
    get: (path, query) => json('GET', path, { query }),
    post: (path, body) => json('POST', path, { body: body ?? {} }),
    put: (path, body) => json('PUT', path, { body: body ?? {} }),
    /** HEAD request: true on 2xx, false on 404, ApiError otherwise. */
    async head(path, query) {
      const res = await request('HEAD', path, { query });
      if (res.ok) return true;
      if (res.status === 404) return false;
      throw await toError(res);
    },
    /** Streams a (Node Readable / async iterable) body, e.g. PUT /images/upload. Returns parsed JSON. */
    async upload(path, stream, { method = 'PUT', query, headers = {} } = {}) {
      const body = typeof stream?.pipe === 'function' ? Readable.toWeb(stream) : stream;
      const res = await request(method, path, { rawBody: body, query, headers });
      if (!res.ok) throw await toError(res);
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    },
    delete: (path, query) => json('DELETE', path, { query }),
    del: (path, query) => json('DELETE', path, { query }),
    /** Async iterator over SSE events: { event, data, id }. */
    async *stream(path, query) {
      const res = await request('GET', path, { query, headers: { accept: 'text/event-stream' } });
      if (!res.ok) throw await toError(res);
      const decoder = new TextDecoder();
      let buf = '';
      const parse = (block) => {
        const ev = { event: 'message', data: '', id: undefined };
        const data = [];
        for (const line of block.split('\n')) {
          if (!line || line.startsWith(':')) continue;
          const i = line.indexOf(':');
          const field = i < 0 ? line : line.slice(0, i);
          const value = i < 0 ? '' : line.slice(i + 1).replace(/^ /, '');
          if (field === 'event') ev.event = value;
          else if (field === 'data') data.push(value);
          else if (field === 'id') ev.id = value;
        }
        if (!data.length && ev.event === 'message') return null;
        ev.data = data.join('\n');
        try { ev.json = JSON.parse(ev.data); } catch { /* keep raw */ }
        return ev;
      };
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true }).replace(/\r\n?/g, '\n');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const ev = parse(buf.slice(0, i));
          buf = buf.slice(i + 2);
          if (ev) yield ev;
        }
      }
      const last = buf.trim() ? parse(buf) : null;
      if (last) yield last;
    },
    async download(path, outFile, query) {
      const res = await request('GET', path, { query });
      if (!res.ok) throw await toError(res);
      await pipeline(Readable.fromWeb(res.body), createWriteStream(outFile));
      return outFile;
    },
  };
}
