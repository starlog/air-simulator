// payment-rpc: implements Payment RPC 1.0.0 (payment.charge, payment.status). payment.refund (1.1.0) is not implemented yet.
import http from 'node:http';

const PORT = Number(process.env.PORT || 7000);
const payments = new Map();
let seq = 5000;

function handle(call) {
  const { id, method, params = {} } = call;
  console.log(`${new Date().toISOString()} ${method}`);
  if (method === 'payment.charge') {
    const paymentId = `pay-${++seq}`;
    payments.set(paymentId, { paymentId, orderId: params.orderId, amount: params.amount, status: 'captured' });
    return { jsonrpc: '2.0', id, result: { paymentId, status: 'captured' } };
  }
  if (method === 'payment.status') {
    const p = payments.get(params.paymentId);
    if (!p) return { jsonrpc: '2.0', id, error: { code: 1001, message: 'Payment not found' } };
    return { jsonrpc: '2.0', id, result: { paymentId: p.paymentId, status: p.status } };
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
}

http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://local');
  if (pathname === '/health') { res.writeHead(200).end('ok'); return; }
  if (req.method !== 'POST' || pathname !== '/rpc') { res.writeHead(404).end(); return; }
  let raw = '';
  for await (const c of req) raw += c;
  const body = JSON.parse(raw);
  const out = Array.isArray(body) ? body.map(handle) : handle(body);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(out));
}).listen(PORT, () => console.log(`payment-rpc 1.0.0 listening on :${PORT}`));
