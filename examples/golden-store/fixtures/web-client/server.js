// "store-web" stand-in: calls store-api on demand so tests can generate egress traffic through the proxy.
import http from 'node:http';
import http2 from 'node:http2';

const PORT = Number(process.env.PORT || 3000);
const UPSTREAM = process.env.STORE_API_URL || 'http://store-api:8080';

const PAGE = '<!doctype html><html><head><meta charset="utf-8"><title>store-web</title></head>'
  + '<body><h1>store-web</h1><p>Use /call?method=GET&amp;path=/v2/categories</p></body></html>';

function json(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function h2Call(base, method, path, headers, payload) {
  return new Promise((resolve, reject) => {
    const client = http2.connect(base);
    client.on('error', reject);
    const h = { ...headers, ':method': method, ':path': path };
    const stream = client.request(h);
    let status = 0;
    let respHeaders = {};
    const chunks = [];
    stream.on('response', (rh) => {
      status = Number(rh[':status']);
      respHeaders = Object.fromEntries(Object.entries(rh).filter(([k]) => !k.startsWith(':')));
    });
    stream.on('data', (c) => chunks.push(c));
    stream.on('error', (e) => { client.close(); reject(e); });
    stream.on('end', () => {
      client.close();
      resolve({ status, headers: respHeaders, text: Buffer.concat(chunks).toString('utf8') });
    });
    if (payload) stream.write(payload);
    stream.end();
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
  if (url.pathname === '/blob') {
    // Deterministic payload: byte i = i mod 251.
    const n = Math.max(0, Math.min(Number.parseInt(url.searchParams.get('bytes') ?? '0', 10) || 0, 256 * 1024 * 1024));
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(n) });
    const CHUNK = 64 * 1024;
    let sent = 0;
    const pump = () => {
      while (sent < n) {
        const len = Math.min(CHUNK, n - sent);
        const buf = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) buf[i] = (sent + i) % 251;
        sent += len;
        if (!res.write(buf)) return res.once('drain', pump);
      }
      res.end();
    };
    return pump();
  }
  if (url.pathname !== '/call') return json(res, 404, { code: 'not_found' });
  try {
    const method = (url.searchParams.get('method') || 'GET').toUpperCase();
    const path = url.searchParams.get('path') || '/';
    const bodyParam = url.searchParams.get('body');
    const headersParam = url.searchParams.get('headers');
    const headers = headersParam ? JSON.parse(headersParam) : {};
    // Trace propagation: forward the inbound x-air-trace-id to the upstream call.
    const inboundTrace = req.headers['x-air-trace-id'];
    if (inboundTrace && !Object.keys(headers).some((h) => h.toLowerCase() === 'x-air-trace-id')) {
      headers['x-air-trace-id'] = String(inboundTrace);
    }
    const init = { method, headers };
    if (bodyParam && method !== 'GET' && method !== 'HEAD') {
      init.body = bodyParam;
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    }
    // base overrides STORE_API_URL (e.g. https://store-api:8443); TLS verification stays on and
    // Node honours NODE_EXTRA_CA_CERTS. http2=1 uses h2c prior knowledge (no TLS upgrade).
    const base = url.searchParams.get('base') || UPSTREAM;
    let status;
    let respHeaders;
    let text;
    if (url.searchParams.get('http2') === '1') {
      ({ status, headers: respHeaders, text } = await h2Call(base, method, path, headers, init.body));
    } else {
      const r = await fetch(`${base}${path}`, init);
      text = await r.text();
      status = r.status;
      respHeaders = Object.fromEntries(r.headers);
    }
    let body = text;
    try { body = JSON.parse(text); } catch { /* keep raw text */ }
    json(res, 200, { status, headers: respHeaders, body });
  } catch (e) {
    json(res, 502, { error: String(e.message || e) });
  }
});

server.listen(PORT, () => console.log(`web-client listening on ${PORT}`));

// Exit promptly on docker stop (PID 1 gets no default SIGTERM handling).
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
