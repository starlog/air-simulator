// Creates the nine protocols of the market demo in Protocol Designer (default http://127.0.0.1:4000) and releases
// 1.0.0 and 1.1.0 of each. Re-running skips versions that already exist.
//   node examples/market-demo/designer/setup-protocols.mjs [designerUrl]
import { randomUUID as id } from 'node:crypto';

const BASE = (process.argv[2] || process.env.DESIGNER_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');

async function api(method, path, body) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return text ? JSON.parse(text) : null;
}

// ─── Schema helpers ──────────────────────────────────────────────────────────
const S = (example) => ({ type: 'string', example });
const I = (example) => ({ type: 'integer', example });
const E = (values) => ({ type: 'string', enum: values, example: values[0] });
const ref = (name) => ({ type: 'ref', ref: name });
const list = (name) => ({ type: 'array', items: ref(name) });
const fields = (o) => Object.entries(o).map(([name, schema]) => ({ id: id(), name, required: true, schema }));
const model = (name, props) => ({ id: id(), name, description: '', schema: { type: 'object', properties: fields(props) } });
const server = (url) => [{ id: id(), url, description: 'Demo' }];

// ─── REST helpers ────────────────────────────────────────────────────────────
const res = (status, schema) => ({ id: id(), status, description: status, contentType: 'application/json', schema });
function ep(method, path, op, summary, { body, out, status = '200', errors = [] } = {}) {
  const parameters = [...path.matchAll(/\{(\w+)\}/g)].map((m) => ({ id: id(), name: m[1], in: 'path', required: true, description: '', schema: { type: 'string' } }));
  return {
    id: id(), method, path, operationId: op, summary, description: '', tags: ['Market'], auth: false, parameters,
    requestBody: body ? { contentType: 'application/json', required: true, description: '', schema: ref(body) } : null,
    responses: [res(status, out), ...errors.map((s) => res(s, ref('Error')))],
  };
}
const rest = (url, models, endpoints) => ({ servers: server(url), auth: { type: 'none' }, models, endpoints });
const ApiError = () => model('Error', { code: S('not_found'), message: S('not found') });

// ─── JSON-RPC helpers ────────────────────────────────────────────────────────
const params = (o) => Object.entries(o).map(([name, schema]) => ({ id: id(), name, required: true, description: '', schema }));
const rm = (name, summary, p, result) => ({
  id: id(), name, summary, description: '', notification: false, params: params(p),
  result: { name: 'result', description: '', schema: ref(result) }, errors: [],
});
const rpc = (url, models, methods) => ({ servers: server(url), paramStructure: 'by-name', models, methods });

// ─── WebSocket helpers ───────────────────────────────────────────────────────
const msg = (name, direction, summary, props, reply = '') => ({
  id: id(), name, direction, summary, description: '', reply, payload: { type: 'object', properties: fields(props) },
});
const ws = (url, address, messages) => ({ servers: server(url), models: [], channels: [{ id: id(), address, description: '', messages }] });

// ─── Protocols ───────────────────────────────────────────────────────────────
const Product = () => model('Product', { id: S('p-100'), name: S('Bibimbap'), price: I(12000), stock: I(40) });
const Checkout = () => model('Checkout', { orderId: S('ord-1001'), status: E(['confirmed']), amount: I(12000), paymentId: S('pay-5001'), dispatchId: S('dsp-3001') });
const CheckoutInput = () => model('CheckoutInput', { productId: S('p-100'), quantity: I(1), customerId: S('cus-7') });
const CancelInput = () => model('CancelInput', { orderId: S('ord-1001'), reason: S('customer request') });
const Cancellation = () => model('Cancellation', { orderId: S('ord-1001'), status: E(['canceled']), reason: S('customer request') });
const RefundInput = () => model('RefundInput', { paymentId: S('pay-5001'), amount: I(12000) });
const Refund = () => model('Refund', { refundId: S('rf-0001'), paymentId: S('pay-5001'), amount: I(12000), status: E(['refunded']) });
const Eta = () => model('Eta', { dispatchId: S('dsp-3001'), minutes: I(25) });
const Forecast = () => model('Forecast', { productId: S('p-100'), nextWeekDemand: I(320) });
const Recommendation = () => model('Recommendation', { productId: S('p-200'), reason: S('popular today') });
const Review = () => model('Review', { productId: S('p-100'), stars: I(5), comment: S('delicious') });
const Order = () => model('Order', { id: S('ord-1001'), productId: S('p-100'), quantity: I(1), amount: I(12000), status: E(['confirmed', 'canceled']), paymentId: S('pay-5001'), dispatchId: S('dsp-3001') });
const OrderInput = () => model('OrderInput', { productId: S('p-100'), quantity: I(1), amount: I(12000), customerId: S('cus-7') });
const Dispatch = () => model('Dispatch', { id: S('dsp-3001'), orderId: S('ord-1001'), courierId: S('courier-9'), status: E(['assigned']) });
const DispatchInput = () => model('DispatchInput', { orderId: S('ord-1001') });
const Payment = () => model('Payment', { paymentId: S('pay-5001'), status: E(['captured', 'refunded']) });
const RpcRefund = () => model('RpcRefund', { refundId: S('rf-0001'), paymentId: S('pay-5001'), amount: I(12000), status: E(['refunded']) });
const Entry = () => model('Entry', { entryId: S('led-9001'), account: S('merchant'), amount: I(12000) });
const Balance = () => model('Balance', { account: S('merchant'), balance: I(120000) });
const Stock = () => model('Stock', { productId: S('p-100'), available: I(40) });
const Reservation = () => model('Reservation', { reservationId: S('rsv-1'), productId: S('p-100'), quantity: I(1) });
const RpcForecast = () => model('RpcForecast', { productId: S('p-100'), nextWeekDemand: I(320) });

const gwM = () => [Product(), Checkout(), CheckoutInput(), CancelInput(), Cancellation(), RefundInput(), Refund(), Eta(), Forecast(), ApiError()];
const gwE = () => [
  ep('GET', '/products', 'listProducts', 'List products', { out: list('Product') }),
  ep('POST', '/checkout', 'checkout', 'Place and pay an order', { body: 'CheckoutInput', out: ref('Checkout'), status: '201', errors: ['502'] }),
  ep('POST', '/cancellations', 'cancelOrder', 'Cancel an order', { body: 'CancelInput', out: ref('Cancellation') }),
  ep('POST', '/refunds', 'refund', 'Refund a payment', { body: 'RefundInput', out: ref('Refund') }),
  ep('GET', '/deliveries/{dispatchId}/eta', 'deliveryEta', 'Arrival estimate', { out: ref('Eta') }),
  ep('GET', '/products/{productId}/forecast', 'productForecast', 'Demand forecast', { out: ref('Forecast') }),
];
const catM = () => [Product(), ApiError()];
const catE = () => [
  ep('GET', '/products', 'listProducts', 'List products', { out: list('Product') }),
  ep('GET', '/products/{productId}', 'getProduct', 'Get a product', { out: ref('Product'), errors: ['404'] }),
];
const ordM = () => [Order(), OrderInput(), ApiError()];
const ordE = () => [
  ep('POST', '/orders', 'createOrder', 'Create and pay an order', { body: 'OrderInput', out: ref('Order'), status: '201', errors: ['502'] }),
  ep('GET', '/orders', 'listOrders', 'List orders', { out: list('Order') }),
  ep('GET', '/orders/{orderId}', 'getOrder', 'Get an order', { out: ref('Order'), errors: ['404'] }),
];
const dspM = () => [Dispatch(), DispatchInput(), ApiError()];
const dspE = () => [
  ep('POST', '/dispatches', 'createDispatch', 'Assign a courier', { body: 'DispatchInput', out: ref('Dispatch'), status: '201', errors: ['502'] }),
  ep('GET', '/dispatches/{dispatchId}', 'getDispatch', 'Get a dispatch', { out: ref('Dispatch'), errors: ['404'] }),
];
const payM = () => [Payment()];
const payR = () => [
  rm('payment.charge', 'Charge an order', { orderId: S('ord-1001'), amount: I(12000) }, 'Payment'),
  rm('payment.status', 'Status of a payment', { paymentId: S('pay-5001') }, 'Payment'),
];
const ledM = () => [Entry()];
const ledR = () => [rm('ledger.post', 'Post an entry', { account: S('merchant'), amount: I(12000) }, 'Entry')];
const invM = () => [Stock(), Reservation()];
const invR = () => [
  rm('inventory.stock', 'Available stock', { productId: S('p-100') }, 'Stock'),
  rm('inventory.reserve', 'Reserve stock', { productId: S('p-100'), quantity: I(1) }, 'Reservation'),
];
const cour = () => [
  msg('assign', 'client', 'Assign an order to a courier', { orderId: S('ord-1001') }, 'assigned'),
  msg('assigned', 'server', 'A courier took the order', { orderId: S('ord-1001'), courierId: S('courier-9') }),
  msg('locationChanged', 'server', 'Courier position', { courierId: S('courier-9'), lat: I(37), lng: I(127) }),
];
const note = () => [
  msg('subscribe', 'client', 'Subscribe to the topic', { clientId: S('portal') }, 'subscribed'),
  msg('subscribed', 'server', 'Subscription confirmed', { clientId: S('portal'), topic: S('orders') }),
  msg('publish', 'client', 'Publish a message to the topic', { title: S('order confirmed'), orderId: S('ord-1001') }),
  msg('notification', 'server', 'A message of the topic', { title: S('order confirmed'), orderId: S('ord-1001') }),
];

const PROTOCOLS = [
  { name: 'Gateway API', type: 'rest', v10: () => rest('http://gateway:8080/api', gwM(), gwE()),
    v11: () => rest('http://gateway:8080/api', [...gwM(), Recommendation()], [...gwE(), ep('GET', '/recommendations', 'recommendations', 'Recommended products', { out: list('Recommendation') })]), notes: 'Adds GET /recommendations' },
  { name: 'Catalog API', type: 'rest', v10: () => rest('http://catalog:8081/api', catM(), catE()),
    v11: () => rest('http://catalog:8081/api', [...catM(), Review(), Forecast()], [...catE(), ep('GET', '/products/{productId}/reviews', 'listReviews', 'Reviews of a product', { out: list('Review') }), ep('GET', '/products/{productId}/forecast', 'productForecast', 'Demand forecast', { out: ref('Forecast') })]), notes: 'Adds reviews and forecast (implemented)' },
  { name: 'Market Order API', type: 'rest', v10: () => rest('http://orders:8082/api', ordM(), ordE()),
    v11: () => rest('http://orders:8082/api', [...ordM(), CancelInput(), Cancellation()], [...ordE(), ep('POST', '/orders/{orderId}/cancel', 'cancelOrder', 'Cancel an order', { body: 'CancelInput', out: ref('Cancellation') })]), notes: 'Adds POST /orders/{orderId}/cancel' },
  { name: 'Dispatch API', type: 'rest', v10: () => rest('http://dispatch:8083/api', dspM(), dspE()),
    v11: () => rest('http://dispatch:8083/api', [...dspM(), Eta()], [...dspE(), ep('GET', '/dispatches/{dispatchId}/eta', 'dispatchEta', 'Arrival estimate', { out: ref('Eta') })]), notes: 'Adds GET /dispatches/{dispatchId}/eta' },
  { name: 'Market Payment RPC', type: 'jsonrpc', v10: () => rpc('http://payment:7001/rpc', payM(), payR()),
    v11: () => rpc('http://payment:7001/rpc', [...payM(), RpcRefund()], [...payR(), rm('payment.refund', 'Refund a payment', { paymentId: S('pay-5001'), amount: I(12000) }, 'RpcRefund')]), notes: 'Adds payment.refund' },
  { name: 'Ledger RPC', type: 'jsonrpc', v10: () => rpc('http://ledger:7002/rpc', ledM(), ledR()),
    v11: () => rpc('http://ledger:7002/rpc', [...ledM(), Balance()], [...ledR(), rm('ledger.balance', 'Balance of an account', { account: S('merchant') }, 'Balance')]), notes: 'Adds ledger.balance (implemented)' },
  { name: 'Inventory RPC', type: 'jsonrpc', v10: () => rpc('http://inventory:7003/rpc', invM(), invR()),
    v11: () => rpc('http://inventory:7003/rpc', [...invM(), RpcForecast()], [...invR(), rm('inventory.forecast', 'Demand forecast', { productId: S('p-100') }, 'RpcForecast')]), notes: 'Adds inventory.forecast' },
  { name: 'Courier Realtime', type: 'websocket', v10: () => ws('ws://courier-gw:9001/ws', '/fleets/{fleetId}', cour()),
    v11: () => ws('ws://courier-gw:9001/ws', '/fleets/{fleetId}', [...cour(), msg('etaUpdated', 'server', 'New arrival estimate', { courierId: S('courier-9'), minutes: I(12) })]), notes: 'Adds the etaUpdated push' },
  { name: 'Notification Hub', type: 'websocket', v10: () => ws('ws://notify-gw:9002/ws', '/topics/{topic}', note()),
    v11: () => ws('ws://notify-gw:9002/ws', '/topics/{topic}', [...note(), msg('promoPublished', 'server', 'A promotion', { title: S('10% off today'), code: S('SAVE10') })]), notes: 'Adds the promoPublished push' },
];

const listed = await api('GET', '/protocols');
const existing = Array.isArray(listed) ? listed : listed.items || [];
for (const p of PROTOCOLS) {
  let proto = existing.find((x) => x.name === p.name);
  if (!proto) {
    proto = await api('POST', '/protocols', { name: p.name, type: p.type, version: '1.0.0', description: 'Market demo', template: false });
    console.log(`created ${p.name}`);
  }
  const released = new Set((await api('GET', `/protocols/${proto._id}/versions`)).map((v) => v.version));
  for (const [version, make, notes] of [['1.0.0', p.v10, 'First release'], ['1.1.0', p.v11, p.notes]]) {
    if (released.has(version)) { console.log(`${p.name} ${version} already released`); continue; }
    const cur = await api('GET', `/protocols/${proto._id}`);
    const saved = await api('PUT', `/protocols/${proto._id}`, { name: p.name, type: p.type, version, description: cur.description, spec: make(), revision: cur.revision });
    await api('POST', `/protocols/${proto._id}/versions`, { version, notes, revision: saved.revision });
    console.log(`released ${p.name} ${version}`);
  }
}
