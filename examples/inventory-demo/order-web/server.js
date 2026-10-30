// order-web: a small shop page written against Inventory API 1.1.0 (it already uses POST /reservations).
import http from 'node:http';

const PORT = Number(process.env.PORT || 3000);
const INVENTORY_URL = (process.env.INVENTORY_URL || 'http://inventory-api:8080').replace(/\/+$/, '');

async function inventory(method, path, body) {
  const res = await fetch(`${INVENTORY_URL}/api${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch { /* raw */ }
  return { status: res.status, decision: res.headers.get('x-air-decision'), data };
}

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function page(items, result) {
  const rows = (Array.isArray(items.data) ? items.data : []).map((i) => `
    <tr><td>${esc(i.name)}</td><td>${esc(i.stock)}</td>
      <td><form method="post" action="/reserve"><input type="hidden" name="itemId" value="${esc(i.id)}">
        <input name="quantity" type="number" min="1" value="1" style="width:4em"> <button>예약</button></form></td></tr>`).join('');
  const box = result ? `<h2>예약 결과 <small>(HTTP ${result.status}, x-air-decision: ${esc(result.decision ?? '-')})</small></h2>
    <pre>${esc(JSON.stringify(result.data, null, 2))}</pre>` : '';
  return `<!doctype html><meta charset="utf-8"><title>order-web</title>
  <style>body{font-family:system-ui;margin:2em;max-width:720px}td,th{padding:.4em 1em;border-bottom:1px solid #ddd}pre{background:#f4f4f4;padding:1em}</style>
  <h1>주문 화면 (order-web)</h1>
  <p>재고 목록: <code>GET /api/items</code> → HTTP ${items.status}, x-air-decision: ${esc(items.decision ?? '-')}</p>
  <table><tr><th>상품</th><th>재고</th><th></th></tr>${rows}</table>${box}`;
}

async function readForm(req) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return Object.fromEntries(new URLSearchParams(raw));
}

http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://local');
    if (pathname === '/health') { res.writeHead(200).end('ok'); return; }
    if (req.method === 'POST' && pathname === '/reserve') {
      const form = await readForm(req);
      const result = await inventory('POST', '/reservations', { itemId: form.itemId, quantity: Number(form.quantity || 1) });
      const items = await inventory('GET', '/items');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page(items, result));
      return;
    }
    if (pathname === '/') {
      const items = await inventory('GET', '/items');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(page(items));
      return;
    }
    res.writeHead(404).end('not found');
  } catch (err) {
    res.writeHead(502, { 'content-type': 'text/plain' }).end(`inventory-api call failed: ${err.message}`);
  }
}).listen(PORT, () => console.log(`order-web listening on :${PORT}, inventory at ${INVENTORY_URL}`));
