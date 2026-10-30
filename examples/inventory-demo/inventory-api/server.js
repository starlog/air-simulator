// inventory-api: implements Inventory API 1.0.0 only (GET /api/items, GET /api/items/{itemId}).
// POST /api/reservations (added in 1.1.0) is not implemented yet: AIR Simulator simulates it.
import http from 'node:http';

const PORT = Number(process.env.PORT || 8080);
const ITEMS = [
  { id: 'pen', name: 'Ballpoint pen', stock: 120 },
  { id: 'notebook', name: 'A5 notebook', stock: 35 },
  { id: 'mug', name: 'Coffee mug', stock: 0 },
];

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://local');
  console.log(`${new Date().toISOString()} ${req.method} ${pathname}`);
  if (pathname === '/health') return send(res, 200, { ok: true });
  if (req.method === 'GET' && pathname === '/api/items') return send(res, 200, ITEMS);
  const m = /^\/api\/items\/([^/]+)$/.exec(pathname);
  if (req.method === 'GET' && m) {
    const item = ITEMS.find((i) => i.id === decodeURIComponent(m[1]));
    return item ? send(res, 200, item) : send(res, 404, { code: 'not_found', message: `item ${m[1]} not found` });
  }
  return send(res, 404, { code: 'not_found', message: `${req.method} ${pathname} is not implemented` });
}).listen(PORT, () => console.log(`inventory-api 1.0.0 listening on :${PORT}`));
