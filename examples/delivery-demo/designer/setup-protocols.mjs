// Creates the three protocols of the delivery demo in Protocol Designer (default http://127.0.0.1:4000) and releases
// 1.0.0 and 1.1.0 of each. Re-running skips versions that already exist.
//   node examples/delivery-demo/designer/setup-protocols.mjs [designerUrl]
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

const field = (name, schema, required = true) => ({ id: id(), name, required, schema });
const ref = (name) => ({ type: 'ref', ref: name });
const str = (example) => ({ type: 'string', example });
const int = (example) => ({ type: 'integer', example });
const model = (name, description, properties) => ({ id: id(), name, description, schema: { type: 'object', properties } });
const server = (url, description) => ({ id: id(), url, description });

// ─── REST: Order API ─────────────────────────────────────────────────────────
const json = (status, description, schema) => ({ id: id(), status, description, contentType: 'application/json', schema });
const endpoint = (method, path, summary, operationId, extra) => ({
  id: id(), method, path, summary, operationId, description: '', tags: ['Orders'], auth: false,
  parameters: [], requestBody: null, responses: [], ...extra,
});
const orderIdParam = () => ({ id: id(), name: 'orderId', in: 'path', required: true, description: '', schema: { type: 'string' } });
const body = (name) => ({ contentType: 'application/json', required: true, description: '', schema: ref(name) });

const Order = model('Order', 'A customer order', [
  field('id', str('ord-1001')),
  field('item', str('Coffee beans')),
  field('quantity', int(2)),
  field('amount', int(12000)),
  field('status', { type: 'string', enum: ['paid', 'canceled'], example: 'paid' }),
  field('paymentId', str('pay-5001')),
]);
const OrderInput = model('OrderInput', 'New order', [field('item', str('Coffee beans')), field('quantity', int(2)), field('amount', int(12000))]);
const ApiError = model('Error', 'Error body', [field('code', str('not_found')), field('message', str('order not found'))]);
const CancelInput = model('CancelInput', 'Why the order is canceled', [field('reason', str('customer request'))]);
const Cancellation = model('Cancellation', 'Result of a cancellation', [
  field('orderId', str('ord-1001')),
  field('status', { type: 'string', enum: ['canceled'], example: 'canceled' }),
  field('refundId', str('rf-0001')),
]);

const orderSpec10 = {
  servers: [server('http://order-api:8080/api', 'Order service')],
  auth: { type: 'none' },
  models: [Order, OrderInput, ApiError],
  endpoints: [
    endpoint('POST', '/orders', 'Create and pay an order', 'createOrder', { requestBody: body('OrderInput'), responses: [json('201', 'Created', ref('Order')), json('502', 'Payment failed', ref('Error'))] }),
    endpoint('GET', '/orders', 'List orders', 'listOrders', { responses: [json('200', 'Orders, newest first', { type: 'array', items: ref('Order') })] }),
    endpoint('GET', '/orders/{orderId}', 'Get one order', 'getOrder', { parameters: [orderIdParam()], responses: [json('200', 'The order', ref('Order')), json('404', 'Unknown order', ref('Error'))] }),
  ],
};
const orderSpec11 = {
  ...orderSpec10,
  models: [...orderSpec10.models, CancelInput, Cancellation],
  endpoints: [...orderSpec10.endpoints, endpoint('POST', '/orders/{orderId}/cancel', 'Cancel an order', 'cancelOrder', { parameters: [orderIdParam()], requestBody: body('CancelInput'), responses: [json('200', 'Canceled', ref('Cancellation')), json('404', 'Unknown order', ref('Error'))] })],
};

// ─── JSON-RPC: Payment RPC ───────────────────────────────────────────────────
const param = (name, schema, required = true) => ({ id: id(), name, required, description: '', schema });
const method = (name, summary, params, resultName, resultModel, errors = []) => ({
  id: id(), name, summary, description: '', notification: false, params,
  result: { name: resultName, description: '', schema: ref(resultModel) },
  errors: errors.map(([code, message]) => ({ id: id(), code, message, description: '' })),
});
const Payment = model('Payment', 'A captured payment', [field('paymentId', str('pay-5001')), field('status', { type: 'string', enum: ['captured', 'refunded'], example: 'captured' })]);
const Refund = model('Refund', 'A refund', [field('refundId', str('rf-0001')), field('paymentId', str('pay-5001')), field('amount', int(12000)), field('status', { type: 'string', enum: ['refunded'], example: 'refunded' })]);

const paymentSpec10 = {
  servers: [server('http://payment-rpc:7000/rpc', 'Payment service')],
  paramStructure: 'by-name',
  models: [Payment],
  methods: [
    method('payment.charge', 'Charge an order', [param('orderId', str('ord-1001')), param('amount', int(12000))], 'payment', 'Payment'),
    method('payment.status', 'Status of a payment', [param('paymentId', str('pay-5001'))], 'payment', 'Payment', [[1001, 'Payment not found']]),
  ],
};
const paymentSpec11 = {
  ...paymentSpec10,
  models: [...paymentSpec10.models, Refund],
  methods: [...paymentSpec10.methods, method('payment.refund', 'Refund a payment', [param('paymentId', str('pay-5001')), param('amount', int(12000))], 'refund', 'Refund', [[1001, 'Payment not found']])],
};

// ─── WebSocket: Delivery Tracker ─────────────────────────────────────────────
const message = (name, direction, summary, properties, reply = '') => ({
  id: id(), name, direction, summary, description: '', reply, payload: { type: 'object', properties },
});
const statusField = () => field('status', { type: 'string', enum: ['assigned', 'picked_up', 'in_transit', 'nearby', 'delivered'], example: 'in_transit' });
const channel = (messages) => ({
  id: id(), address: '/deliveries/{deliveryId}', description: 'Live state of one delivery', messages,
});
const trackerMsgs10 = [
  message('watch', 'client', 'Start watching the delivery', [field('deliveryId', str('d-100'))], 'snapshot'),
  message('snapshot', 'server', 'Current state', [field('deliveryId', str('d-100')), statusField(), field('courier', str('kim'))]),
  message('statusChanged', 'server', 'The delivery status changed', [field('deliveryId', str('d-100')), statusField()]),
];
const etaUpdated = message('etaUpdated', 'server', 'New arrival estimate', [field('deliveryId', str('d-100')), field('etaMinutes', int(12))]);
const trackerSpec10 = { servers: [server('ws://tracker-gw:9000/ws', 'Tracker gateway')], models: [], channels: [channel(trackerMsgs10)] };
const trackerSpec11 = { ...trackerSpec10, channels: [{ ...trackerSpec10.channels[0], messages: [...trackerMsgs10, etaUpdated] }] };

// ─── Create + release ────────────────────────────────────────────────────────
const PROTOCOLS = [
  { name: 'Order API', type: 'rest', description: 'Orders of the delivery demo', v10: orderSpec10, v11: orderSpec11, notes: 'Adds POST /orders/{orderId}/cancel' },
  { name: 'Payment RPC', type: 'jsonrpc', description: 'Payments of the delivery demo', v10: paymentSpec10, v11: paymentSpec11, notes: 'Adds payment.refund' },
  { name: 'Delivery Tracker', type: 'websocket', description: 'Live delivery updates', v10: trackerSpec10, v11: trackerSpec11, notes: 'Adds the etaUpdated push' },
];

const listed = await api('GET', '/protocols');
const existing = Array.isArray(listed) ? listed : listed.items || [];
for (const p of PROTOCOLS) {
  let proto = existing.find((x) => x.name === p.name);
  if (!proto) {
    proto = await api('POST', '/protocols', { name: p.name, type: p.type, version: '1.0.0', description: p.description, template: false });
    console.log(`created ${p.name}`);
  }
  const released = new Set((await api('GET', `/protocols/${proto._id}/versions`)).map((v) => v.version));
  for (const [version, spec, notes] of [['1.0.0', p.v10, 'First release'], ['1.1.0', p.v11, p.notes]]) {
    if (released.has(version)) { console.log(`${p.name} ${version} already released`); continue; }
    const cur = await api('GET', `/protocols/${proto._id}`);
    const saved = await api('PUT', `/protocols/${proto._id}`, { name: p.name, type: p.type, version, description: cur.description, spec, revision: cur.revision });
    await api('POST', `/protocols/${proto._id}/versions`, { version, notes, revision: saved.revision });
    console.log(`released ${p.name} ${version}`);
  }
}
