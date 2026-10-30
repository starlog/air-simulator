// Creates "Inventory API" in Protocol Designer (REST API, default http://127.0.0.1:4000) and releases
// 1.0.0 (items) and 1.1.0 (+ POST /reservations). Re-running is a no-op when both versions exist.
//   node examples/inventory-demo/designer/setup-protocol.mjs [designerUrl]
import { randomUUID as id } from 'node:crypto';

const BASE = (process.argv[2] || process.env.DESIGNER_URL || 'http://127.0.0.1:4000').replace(/\/+$/, '');
const NAME = 'Inventory API';

async function api(method, path, body) {
  const res = await fetch(`${BASE}/api${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
  return data;
}

const field = (name, schema, required = true) => ({ id: id(), name, required, schema });
const ref = (name) => ({ type: 'ref', ref: name });
const json = (status, description, schema) => ({ id: id(), status, description, contentType: 'application/json', schema });

const models = {
  Item: {
    id: id(), name: 'Item', description: 'A product with its stock level',
    schema: { type: 'object', properties: [
      field('id', { type: 'string', example: 'pen' }),
      field('name', { type: 'string', example: 'Ballpoint pen' }),
      field('stock', { type: 'integer', example: 120 }),
    ] },
  },
  Error: {
    id: id(), name: 'Error', description: 'Error body',
    schema: { type: 'object', properties: [
      field('code', { type: 'string', example: 'not_found' }),
      field('message', { type: 'string', example: 'item pen not found' }),
    ] },
  },
  ReservationRequest: {
    id: id(), name: 'ReservationRequest', description: 'Hold some stock for an order',
    schema: { type: 'object', properties: [
      field('itemId', { type: 'string', example: 'pen' }),
      field('quantity', { type: 'integer', example: 1 }),
    ] },
  },
  Reservation: {
    id: id(), name: 'Reservation', description: 'Stock held for an order',
    schema: { type: 'object', properties: [
      field('id', { type: 'string', example: 'rsv-0001' }),
      field('itemId', { type: 'string', example: 'pen' }),
      field('quantity', { type: 'integer', example: 1 }),
      field('status', { type: 'string', enum: ['held', 'rejected'], example: 'held' }),
    ] },
  },
};

const endpoint = (method, path, summary, operationId, extra) => ({
  id: id(), method, path, summary, operationId, description: '', tags: ['Inventory'], auth: false,
  parameters: [], requestBody: null, responses: [], ...extra,
});

const listItems = endpoint('GET', '/items', 'List items with their stock', 'listItems', {
  responses: [json('200', 'All items', { type: 'array', items: ref('Item') })],
});
const getItem = endpoint('GET', '/items/{itemId}', 'Get one item', 'getItem', {
  parameters: [{ id: id(), name: 'itemId', in: 'path', required: true, description: '', schema: { type: 'string' } }],
  responses: [json('200', 'The item', ref('Item')), json('404', 'Unknown item', ref('Error'))],
});
const reserve = endpoint('POST', '/reservations', 'Reserve stock for an order', 'createReservation', {
  requestBody: { contentType: 'application/json', required: true, description: '', schema: ref('ReservationRequest') },
  responses: [json('201', 'Reserved', ref('Reservation')), json('409', 'Not enough stock', ref('Error'))],
});

const servers = [{ id: id(), url: 'http://inventory-api:8080/api', description: 'Inventory service' }];
const spec10 = { servers, auth: { type: 'none' }, models: [models.Item, models.Error], endpoints: [listItems, getItem] };
const spec11 = { ...spec10, models: [...spec10.models, models.ReservationRequest, models.Reservation], endpoints: [listItems, getItem, reserve] };

const list = await api('GET', '/protocols');
let proto = (Array.isArray(list) ? list : list.items || []).find((p) => p.name === NAME);
if (!proto) {
  proto = await api('POST', '/protocols', { name: NAME, type: 'rest', version: '1.0.0', description: 'Stock and reservations of the demo shop', template: false });
  console.log(`created ${NAME} (${proto._id})`);
}
proto = await api('GET', `/protocols/${proto._id}`);
const released = new Set((await api('GET', `/protocols/${proto._id}/versions`)).map((v) => v.version));

async function release(version, spec, notes) {
  if (released.has(version)) { console.log(`${version} already released`); return; }
  const cur = await api('GET', `/protocols/${proto._id}`);
  const saved = await api('PUT', `/protocols/${proto._id}`, { name: NAME, type: 'rest', version, description: cur.description, spec, revision: cur.revision });
  await api('POST', `/protocols/${proto._id}/versions`, { version, notes, revision: saved.revision });
  console.log(`released ${NAME} ${version}`);
}

await release('1.0.0', spec10, 'Items: list and get');
await release('1.1.0', spec11, 'Adds POST /reservations');
console.log(`${BASE}/  (Protocol Designer)`);
