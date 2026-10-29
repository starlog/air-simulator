// "store-web" stand-in: calls store-api on demand so tests can generate egress traffic through the proxy.
import http from 'node:http';

const PORT = Number(process.env.PORT || 3000);
const UPSTREAM = process.env.STORE_API_URL || 'http://store-api:8080';

const PAGE = '<!doctype html><html><head><meta charset="utf-8"><title>store-web</title></head>'
  + '<body><h1>store-web</h1><p>Use /call?method=GET&amp;path=/v2/categories</p></body></html>';

function json(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok'); }
  if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
  if (url.pathname !== '/call') return json(res, 404, { code: 'not_found' });
  try {
    const method = (url.searchParams.get('method') || 'GET').toUpperCase();
    const path = url.searchParams.get('path') || '/';
    const bodyParam = url.searchParams.get('body');
    const headersParam = url.searchParams.get('headers');
    const headers = headersParam ? JSON.parse(headersParam) : {};
    const init = { method, headers };
    if (bodyParam && method !== 'GET' && method !== 'HEAD') {
      init.body = bodyParam;
      if (!Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    }
    const r = await fetch(`${UPSTREAM}${path}`, init);
    const text = await r.text();
    let body = text;
    try { body = JSON.parse(text); } catch { /* keep raw text */ }
    json(res, 200, { status: r.status, headers: Object.fromEntries(r.headers), body });
  } catch (e) {
    json(res, 502, { error: String(e.message || e) });
  }
});

server.listen(PORT, () => console.log(`web-client listening on ${PORT}`));

// Exit promptly on docker stop (PID 1 gets no default SIGTERM handling).
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
