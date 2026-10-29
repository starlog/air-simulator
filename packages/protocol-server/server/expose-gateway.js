// Expose gateway: HTTP/WS reverse proxy for Host <serviceId>--<runId>.<domain> (M3 §S18).
// Off when config.exposeGatewayPort is unset. Requires a platform session (ctx.auth.verifyRequest), then pipes
// HTTP requests and WebSocket upgrades to the run's expose URL.

import http from 'node:http';

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function reply(res, status, code, message) {
  if (res.headersSent) return res.destroy();
  const body = JSON.stringify({ error: { code, message } });
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

function rawReply(socket, status, text) {
  const body = JSON.stringify({ error: { code: text } });
  socket.end(`HTTP/1.1 ${status} ${text}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\nconnection: close\r\n\r\n${body}`);
}

/**
 * Creates the expose gateway (config.exposeGatewayPort, config.exposeDomain).
 * @param {object} ctx Application context (config, store, auth, log).
 * @returns {{ start: () => Promise<void>, stop: () => Promise<void>, url: () => string|null }}
 */
export function createExposeGateway(ctx) {
  let server = null;
  let boundUrl = null;
  const sockets = new Set();

  function parseHost(hostHeader) {
    const host = String(hostHeader || '').split(':')[0].toLowerCase();
    const domain = String(ctx.config?.exposeDomain || '').toLowerCase().replace(/^\./, '');
    if (!domain || !host.endsWith(`.${domain}`)) return null;
    const label = host.slice(0, -(domain.length + 1));
    const i = label.lastIndexOf('--');
    if (i <= 0 || i + 2 >= label.length) return null;
    return { serviceId: label.slice(0, i), runId: label.slice(i + 2) };
  }

  // Resolves { target } or { status, code }.
  async function resolve(req) {
    const parsed = parseHost(req.headers.host);
    if (!parsed) return { status: 404, code: 'not-found' };
    const getter = (name) => {
      const v = req.headers[String(name).toLowerCase()];
      return Array.isArray(v) ? v.join(', ') : v;
    };
    const user = await ctx.auth?.verifyRequest?.({ get: getter, headers: req.headers });
    if (!user) return { status: 401, code: 'unauthorized' };
    let run = null;
    try {
      run = await ctx.store.runs.get(parsed.runId);
    } catch {
      run = null;
    }
    const entry = (run?.expose || []).find((e) => e.serviceId === parsed.serviceId);
    if (!entry?.url) return { status: 404, code: 'not-found' };
    try {
      return { target: new URL(entry.url) };
    } catch {
      return { status: 404, code: 'not-found' };
    }
  }

  async function onRequest(req, res) {
    try {
      const r = await resolve(req);
      if (!r.target) return reply(res, r.status, r.code, r.code);
      const headers = {};
      for (const [k, v] of Object.entries(req.headers)) if (!HOP_BY_HOP.has(k)) headers[k] = v;
      const up = http.request(
        { hostname: r.target.hostname.replace(/^\[|\]$/g, ''), port: r.target.port, method: req.method, path: req.url, headers },
        (ures) => {
          const out = {};
          for (const [k, v] of Object.entries(ures.headers)) if (!HOP_BY_HOP.has(k)) out[k] = v;
          res.writeHead(ures.statusCode, out);
          ures.pipe(res);
        },
      );
      up.on('error', () => reply(res, 502, 'bad-gateway', 'upstream unavailable'));
      res.on('close', () => up.destroy());
      req.pipe(up);
    } catch (err) {
      ctx.log?.warn?.({ err: err.message }, 'expose gateway request failed');
      reply(res, 500, 'internal', 'gateway error');
    }
  }

  async function onUpgrade(req, socket, head) {
    try {
      const r = await resolve(req);
      if (!r.target) return rawReply(socket, r.status, r.code);
      const up = http.request({
        hostname: r.target.hostname.replace(/^\[|\]$/g, ''),
        port: r.target.port,
        method: req.method,
        path: req.url,
        headers: req.headers,
      });
      up.on('upgrade', (ures, usocket, uhead) => {
        let text = `HTTP/1.1 ${ures.statusCode} ${ures.statusMessage}\r\n`;
        for (let i = 0; i < ures.rawHeaders.length; i += 2) text += `${ures.rawHeaders[i]}: ${ures.rawHeaders[i + 1]}\r\n`;
        socket.write(`${text}\r\n`);
        if (uhead?.length) socket.write(uhead);
        usocket.pipe(socket).pipe(usocket);
        usocket.on('error', () => socket.destroy());
        socket.on('error', () => usocket.destroy());
        socket.on('close', () => usocket.destroy());
        usocket.on('close', () => socket.destroy());
      });
      up.on('response', (ures) => {
        rawReply(socket, ures.statusCode, 'upgrade-refused');
        ures.resume();
      });
      up.on('error', () => rawReply(socket, 502, 'bad-gateway'));
      up.end(head?.length ? head : undefined);
    } catch (err) {
      ctx.log?.warn?.({ err: err.message }, 'expose gateway upgrade failed');
      socket.destroy();
    }
  }

  return {
    async start() {
      const port = ctx.config?.exposeGatewayPort;
      if (port === undefined || port === null || server) return;
      server = http.createServer(onRequest);
      server.on('upgrade', onUpgrade);
      server.on('connection', (s) => {
        sockets.add(s);
        s.on('close', () => sockets.delete(s));
      });
      await new Promise((resolveP, reject) => {
        server.once('error', reject);
        server.listen(port, ctx.config?.host || '127.0.0.1', resolveP);
      });
      const addr = server.address();
      const host = addr.address === '::' || addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
      boundUrl = `http://${host}:${addr.port}`;
    },
    async stop() {
      if (!server) return;
      const s = server;
      server = null;
      boundUrl = null;
      for (const sock of sockets) sock.destroy();
      await new Promise((r) => s.close(() => r()));
    },
    url() {
      return boundUrl;
    },
  };
}
