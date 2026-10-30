// order-api: implements Order API 1.0.0 (create/list/get). POST /orders/{id}/cancel (1.1.0) is not implemented yet.
// Creating an order charges it through payment-rpc (JSON-RPC), so one console click spans three platforms.
import http from 'node:http';

const PORT = Number(process.env.PORT || 8080);
const PAYMENT_URL = process.env.PAYMENT_URL || 'http://payment-rpc:7000/rpc';
const orders = [];
let seq = 1000;

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function readJson(req) {
  let raw = '';
  for await (const c of req) raw += c;
  return raw ? JSON.parse(raw) : {};
}

async function charge(orderId, amount, traceId) {
  const res = await fetch(PAYMENT_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(traceId ? { 'x-air-trace-id': traceId } : {}) },
    body: JSON.stringify({ jsonrpc: '2.0', id: orderId, method: 'payment.charge', params: { orderId, amount } }),
  });
  const out = await res.json();
  if (out.error) throw new Error(out.error.message);
  return out.result;
}

http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://local');
    if (pathname === '/health') return send(res, 200, { ok: true });
    if (req.method === 'GET' && pathname === '/api/orders') return send(res, 200, orders);
    if (req.method === 'POST' && pathname === '/api/orders') {
      const body = await readJson(req);
      const id = `ord-${++seq}`;
      const payment = await charge(id, body.amount, req.headers['x-air-trace-id']);
      const order = { id, item: body.item, quantity: body.quantity, amount: body.amount, status: 'paid', paymentId: payment.paymentId };
      orders.unshift(order);
      return send(res, 201, order);
    }
    const m = /^\/api\/orders\/([^/]+)$/.exec(pathname);
    if (req.method === 'GET' && m) {
      const order = orders.find((o) => o.id === m[1]);
      return order ? send(res, 200, order) : send(res, 404, { code: 'not_found', message: `order ${m[1]} not found` });
    }
    return send(res, 404, { code: 'not_found', message: `${req.method} ${pathname} is not implemented` });
  } catch (err) {
    return send(res, 502, { code: 'payment_failed', message: err.message });
  }
}).listen(PORT, () => console.log(`order-api 1.0.0 listening on :${PORT}`));
