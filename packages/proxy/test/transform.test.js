import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sampleValue } from 'protocol-designer/wire';
import { transformValue, transformMessage, fillFailed, parsePath, joinPath } from '../src/transform.js';

const FIXTURES = fileURLToPath(new URL('../../protocol-server/test/fixtures/designer/', import.meta.url));
const spec = (file) => JSON.parse(readFileSync(FIXTURES + file, 'utf8')).spec;

const fleetS = spec('fleet-dispatch-realtime-api@1.0.0.json');
const fleetT = spec('fleet-dispatch-realtime-api@2.0.0.json');
const storeS = spec('online-store-api@1.1.0.json');
const storeT = spec('online-store-api@2.0.0.json');

const message = (s, address, name) => s.channels.find((c) => c.address === address).messages.find((m) => m.name === name);
const model = (s, name) => s.models.find((m) => m.name === name).schema;
const entry = (r, path) => r.transform.find((e) => e.path === path);

const obj = (...props) => ({ type: 'object', properties: props.map(([name, schema, required = false]) => ({ name, required, schema })) });

describe('transformValue: real fixtures', () => {
  test('locationUpdate T payload -> S payload: headingDeg removed, accuracyM 12.7 -> 13 coerced', () => {
    const t = message(fleetT, '/driver', 'locationUpdate');
    const s = message(fleetS, '/driver', 'locationUpdate');
    // Sanity: the fixtures carry the change the test relies on.
    assert.equal(model(fleetS, 'GeoPoint').properties.find((p) => p.name === 'accuracyM').schema.type, 'integer');
    assert.equal(model(fleetT, 'GeoPoint').properties.find((p) => p.name === 'accuracyM').schema.type, 'number');

    const payload = {
      position: { lat: 37.4979, lng: 127.0276, accuracyM: 12.7 },
      headingDeg: 270,
      speedKmh: 42.5,
      batteryPct: 81,
      ts: '2026-10-28T09:30:00Z',
    };
    const before = JSON.stringify(payload);
    const r = transformMessage(payload, t, s, { models: fleetS.models });
    assert.equal(r.failed, false);
    assert.deepEqual(r.value, {
      position: { lat: 37.4979, lng: 127.0276, accuracyM: 13 },
      speedKmh: 42.5,
      ts: '2026-10-28T09:30:00Z',
    });
    assert.deepEqual(entry(r, 'headingDeg'), { path: 'headingDeg', action: 'removed', from: 270 });
    assert.deepEqual(entry(r, 'batteryPct'), { path: 'batteryPct', action: 'removed', from: 81 });
    assert.deepEqual(entry(r, 'position.accuracyM'), { path: 'position.accuracyM', action: 'coerced', from: 12.7, to: 13 });
    assert.equal(entry(r, 'position.lat').action, 'copied');
    assert.equal(entry(r, 'speedKmh').action, 'copied');
    assert.equal(entry(r, 'ts').action, 'copied');
    assert.equal(JSON.stringify(payload), before, 'input is not mutated');
  });

  test('locationUpdate S payload -> T payload: required headingDeg filled from the T sample, integer -> number copied', () => {
    const t = message(fleetT, '/driver', 'locationUpdate');
    const s = message(fleetS, '/driver', 'locationUpdate');
    const r = transformMessage({ position: { lat: 1.5, lng: 2.5, accuracyM: 12 }, ts: '2026-10-28T09:30:00Z' }, s, t, { models: fleetT.models });
    assert.equal(r.failed, false);
    const headingNode = t.payload.properties.find((p) => p.name === 'headingDeg').schema;
    const expected = sampleValue(headingNode, fleetT.models, 'headingDeg');
    assert.equal(r.value.headingDeg, expected);
    assert.deepEqual(entry(r, 'headingDeg'), { path: 'headingDeg', action: 'filled', to: expected });
    // Optional T fields missing in the source are not filled.
    assert.equal('batteryPct' in r.value, false);
    assert.equal(r.value.position.accuracyM, 12);
    // A fully copied object collapses into one entry at its path.
    assert.deepEqual(entry(r, 'position'), { path: 'position', action: 'copied' });
    assert.equal(entry(r, 'position.accuracyM'), undefined);
  });

  test('Product.price number (1.1.0) -> Money object (2.0.0): amount from the number, other fields from the sample', () => {
    const product = {
      id: 'prd_1', sku: 'SKU-1', name: 'Shoe', price: 129.9, currency: 'USD', categoryId: 'cat', stock: 3, createdAt: '2026-10-28T09:30:00Z',
    };
    const r = transformValue(product, model(storeT, 'Product'), { models: storeT.models });
    assert.equal(r.failed, false);
    const moneySample = sampleValue({ type: 'ref', ref: 'Money' }, storeT.models, 'price');
    assert.deepEqual(r.value.price, { ...moneySample, amount: '129.9' });
    assert.deepEqual(entry(r, 'price'), { path: 'price', action: 'coerced', from: 129.9, to: r.value.price });
    assert.equal(entry(r, 'currency').action, 'removed');
    assert.equal(entry(r, 'status').action, 'filled');
    assert.equal(r.value.status, 'active');
  });

  test('Product.price Money object (2.0.0) -> number (1.1.0): the numeric amount becomes the price', () => {
    const product = {
      id: 'prd_1', sku: 'SKU-1', name: 'Shoe', price: { amount: '129.90', currency: 'USD' }, categoryId: 'cat', stock: 3,
      status: 'active', createdAt: '2026-10-28T09:30:00Z',
    };
    const r = transformValue(product, model(storeS, 'Product'), { models: storeS.models });
    assert.equal(r.failed, false);
    assert.equal(r.value.price, 129.9);
    assert.deepEqual(entry(r, 'price'), { path: 'price', action: 'coerced', from: { amount: '129.90', currency: 'USD' }, to: 129.9 });
    assert.equal(entry(r, 'status').action, 'removed');
    assert.equal(entry(r, 'currency').action, 'filled');
    assert.equal(r.value.currency, 'USD');
  });

  test('array items get indexed paths (items[0].price)', () => {
    const list = { type: 'object', properties: [{ name: 'items', required: true, schema: { type: 'array', items: { type: 'ref', ref: 'Product' } } }] };
    const p = (price) => ({ id: 'p', sku: 's', name: 'n', price, currency: 'USD', categoryId: 'c', stock: 1, createdAt: 'x' });
    const r = transformValue({ items: [p(10), p(20.5)] }, list, { models: storeT.models });
    assert.equal(entry(r, 'items[0].price').action, 'coerced');
    assert.equal(entry(r, 'items[1].price').to.amount, '20.5');
    assert.equal(entry(r, 'items[1].currency').action, 'removed');
  });
});

describe('transformValue: scalar rules', () => {
  test('number -> integer rounds half away from zero', () => {
    const cases = [[12.7, 13], [2.5, 3], [-2.5, -3], [-0.4, 0], [7, 7]];
    for (const [from, to] of cases) {
      const r = transformValue(from, { type: 'integer' });
      assert.ok(Object.is(r.value, to), `${from} -> ${r.value}`);
    }
    assert.deepEqual(transformValue(2.5, { type: 'integer' }).transform, [{ path: '', action: 'coerced', from: 2.5, to: 3 }]);
    assert.deepEqual(transformValue(7, { type: 'integer' }).transform, [{ path: '', action: 'copied' }]);
  });

  test('integer -> number is copied', () => {
    const r = transformValue({ n: 5 }, obj(['n', { type: 'number' }]));
    assert.deepEqual(r.value, { n: 5 });
    assert.deepEqual(r.transform, [{ path: 'n', action: 'copied' }]);
  });

  test('string -> number/integer/boolean parses or fails', () => {
    const schema = obj(['a', { type: 'number' }], ['b', { type: 'integer' }], ['c', { type: 'boolean' }], ['d', { type: 'number' }], ['e', { type: 'boolean' }]);
    const r = transformValue({ a: '3.25', b: '41.5', c: 'true', d: 'abc', e: 'yes' }, schema);
    assert.deepEqual(r.value, { a: 3.25, b: 42, c: true, d: 'abc', e: 'yes' });
    assert.deepEqual(entry(r, 'a'), { path: 'a', action: 'coerced', from: '3.25', to: 3.25 });
    assert.deepEqual(entry(r, 'b'), { path: 'b', action: 'coerced', from: '41.5', to: 42 });
    assert.deepEqual(entry(r, 'c'), { path: 'c', action: 'coerced', from: 'true', to: true });
    assert.deepEqual(entry(r, 'd'), { path: 'd', action: 'failed', from: 'abc' });
    assert.deepEqual(entry(r, 'e'), { path: 'e', action: 'failed', from: 'yes' });
    assert.equal(r.failed, true);
    assert.equal(transformValue('', { type: 'number' }).failed, true);
  });

  test('number/integer/boolean -> string is coerced', () => {
    const schema = obj(['a', { type: 'string' }], ['b', { type: 'string' }]);
    const r = transformValue({ a: 12, b: false }, schema);
    assert.deepEqual(r.value, { a: '12', b: 'false' });
    assert.deepEqual(entry(r, 'a'), { path: 'a', action: 'coerced', from: 12, to: '12' });
    assert.equal(entry(r, 'b').action, 'coerced');
  });

  test('boolean -> number is a structural mismatch', () => {
    assert.deepEqual(transformValue(true, { type: 'number' }).transform, [{ path: '', action: 'failed', from: true }]);
  });

  test('null: copied when nullable (also through refs), failed otherwise', () => {
    assert.equal(transformValue(null, { type: 'number', nullable: true }).failed, false);
    assert.equal(transformValue(null, { type: 'ref', ref: 'Money', nullable: true }, { models: storeT.models }).failed, false);
    assert.equal(transformValue(null, { type: 'string' }).failed, true);
  });

  test('missing or untyped target schema keeps the value', () => {
    assert.deepEqual(transformValue({ a: [1] }, null), { value: { a: [1] }, transform: [{ path: '', action: 'copied' }], failed: false });
    assert.deepEqual(transformValue('x', { type: 'any' }).value, 'x');
  });
});

describe('transformValue: object <-> primitive', () => {
  const money = obj(['amount', { type: 'number' }, true], ['currency', { type: 'string', example: 'EUR' }, true]);
  const valueObj = obj(['value', { type: 'integer' }, true], ['unit', { type: 'string' }, true]);

  test('object with a single numeric value field -> integer (rounded)', () => {
    const r = transformValue({ value: 9.5, unit: 'm' }, { type: 'integer' });
    assert.deepEqual(r.transform, [{ path: '', action: 'coerced', from: { value: 9.5, unit: 'm' }, to: 10 }]);
  });

  test('object without amount/value, with both, or with a non-numeric one fails', () => {
    assert.equal(transformValue({ total: 5 }, { type: 'number' }).failed, true);
    assert.equal(transformValue({ amount: 5, value: 6 }, { type: 'number' }).failed, true);
    assert.equal(transformValue({ amount: 'n/a' }, { type: 'number' }).failed, true);
    assert.equal(transformValue({ amount: 5 }, { type: 'boolean' }).failed, true);
  });

  test('primitive -> object fills the other fields from the sample', () => {
    const r = transformValue({ total: '19.99' }, obj(['total', money, true]));
    assert.deepEqual(r.value, { total: { amount: 19.99, currency: 'EUR' } });
    assert.equal(entry(r, 'total').action, 'coerced');
    const v = transformValue(3.4, valueObj, { samplePath: 'distance' });
    assert.deepEqual(v.value, { value: 3, unit: 'unit' });
  });

  test('primitive -> object without an amount/value field, or with an unparsable value, fails', () => {
    assert.equal(transformValue(5, obj(['total', { type: 'number' }])).failed, true);
    assert.equal(transformValue('abc', money).failed, true);
    assert.equal(transformValue(true, money).failed, true);
  });
});

describe('transformValue: enums', () => {
  const status = obj(['status', { type: 'string', enum: ['active', 'archived'] }, true]);

  test('value in the target enum is copied', () => {
    assert.deepEqual(transformValue({ status: 'archived' }, status).transform, [{ path: 'status', action: 'copied' }]);
  });

  test('value outside the enum falls back to the first target value with a warning', () => {
    const r = transformValue({ status: 'draft' }, status);
    assert.deepEqual(r.value, { status: 'active' });
    assert.deepEqual(r.transform, [{ path: 'status', action: 'coerced', from: 'draft', to: 'active', warning: 'enum-fallback' }]);
    assert.equal(r.failed, false);
  });

  test('enumMap mapping wins over the fallback (exact path and array paths)', () => {
    const r = transformValue({ status: 'draft' }, status, { enumMap: { status: { draft: 'archived' } } });
    assert.deepEqual(r.transform, [{ path: 'status', action: 'coerced', from: 'draft', to: 'archived' }]);

    const list = obj(['trips', { type: 'array', items: obj(['status', { type: 'string', enum: ['searching', 'driver_arrived'] }]) }]);
    const value = { trips: [{ status: 'waiting' }, { status: 'searching' }] };
    for (const key of ['trips[0].status', 'trips[].status', 'trips.status']) {
      const m = transformValue(value, list, { enumMap: { [key]: { waiting: 'driver_arrived' } } });
      assert.deepEqual(m.value, { trips: [{ status: 'driver_arrived' }, { status: 'searching' }] }, key);
    }
  });

  test('real fixture: Trip.status waiting (1.0.0) -> 2.0.0 enum falls back to searching', () => {
    const trip = model(fleetT, 'Trip');
    const statusNode = trip.properties.find((p) => p.name === 'status').schema;
    const r = transformValue('waiting', statusNode);
    assert.deepEqual(r.transform, [{ path: '', action: 'coerced', from: 'waiting', to: 'searching', warning: 'enum-fallback' }]);
  });

  test('integer enums stored as text compare as numbers', () => {
    const level = { type: 'integer', enum: ['1', '2', '3'] };
    assert.deepEqual(transformValue(2, level).transform, [{ path: '', action: 'copied' }]);
    assert.deepEqual(transformValue('2', level).value, 2);
    assert.deepEqual(transformValue(9, level).value, 1);
    assert.equal(transformValue(9, level, { enumMap: { '': { 9: '3' } } }).value, 3);
  });
});

describe('transformValue: structure', () => {
  test('array <-> scalar and array <-> object fail', () => {
    const tags = obj(['tags', { type: 'array', items: { type: 'string' } }], ['name', { type: 'string' }], ['meta', obj(['a', { type: 'string' }])]);
    const r = transformValue({ tags: 'a', name: ['x'], meta: [1] }, tags);
    assert.deepEqual(entry(r, 'tags'), { path: 'tags', action: 'failed', from: 'a' });
    assert.deepEqual(entry(r, 'name'), { path: 'name', action: 'failed', from: ['x'] });
    assert.deepEqual(entry(r, 'meta'), { path: 'meta', action: 'failed', from: [1] });
    assert.equal(r.failed, true);
    assert.equal(transformValue({ a: 1 }, { type: 'array', items: { type: 'string' } }).failed, true);
  });

  test('array items are transformed one by one; unchanged arrays collapse to one entry', () => {
    const nums = obj(['xs', { type: 'array', items: { type: 'integer' } }], ['ys', { type: 'array', items: { type: 'integer' } }]);
    const r = transformValue({ xs: [1, 2.6, 'x'], ys: [1, 2] }, nums);
    assert.deepEqual(r.value, { xs: [1, 3, 'x'], ys: [1, 2] });
    assert.equal(entry(r, 'xs[0]').action, 'copied');
    assert.equal(entry(r, 'xs[1]').action, 'coerced');
    assert.equal(entry(r, 'xs[2]').action, 'failed');
    assert.deepEqual(entry(r, 'ys'), { path: 'ys', action: 'copied' });
  });

  test('ref cycles are guarded and recursive models still transform', () => {
    const models = [
      { name: 'A', schema: { type: 'ref', ref: 'B' } },
      { name: 'B', schema: { type: 'ref', ref: 'A' } },
      { name: 'Node', schema: obj(['id', { type: 'integer' }, true], ['children', { type: 'array', items: { type: 'ref', ref: 'Node' } }]) },
    ];
    assert.deepEqual(transformValue({ x: 1 }, { type: 'ref', ref: 'A' }, { models }), {
      value: { x: 1 }, transform: [{ path: '', action: 'copied' }], failed: false,
    });
    const r = transformValue({ id: 1, children: [{ id: 2.2, children: [{ id: 3, extra: true }] }] }, { type: 'ref', ref: 'Node' }, { models });
    assert.deepEqual(r.value, { id: 1, children: [{ id: 2, children: [{ id: 3 }] }] });
    assert.equal(entry(r, 'children[0].id').action, 'coerced');
    assert.equal(entry(r, 'children[0].children[0].extra').action, 'removed');
  });

  test('models may be given as a { name: schema } map', () => {
    const r = transformValue({ a: 1.5 }, { type: 'ref', ref: 'M' }, { models: { M: obj(['a', { type: 'integer' }]) } });
    assert.deepEqual(r.value, { a: 2 });
  });

  test('odd property names use bracket paths that parsePath understands', () => {
    const r = transformValue({ 'a.b': 1 }, obj(['x', { type: 'string' }]));
    assert.equal(r.transform[0].path, '["a.b"]');
    assert.deepEqual(parsePath('items[0].price'), ['items', 0, 'price']);
    assert.deepEqual(parsePath('a["b.c"][2].d'), ['a', 'b.c', 2, 'd']);
    assert.equal(joinPath(joinPath('', 'position'), 'accuracyM'), 'position.accuracyM');
  });
});

describe('transformMessage', () => {
  test('missing target spec or payload schema leaves the payload untouched', () => {
    assert.deepEqual(transformMessage({ a: 1 }, null, null), { value: { a: 1 }, transform: [], failed: false });
    assert.deepEqual(transformMessage({ a: 1 }, { name: 'm' }, { name: 'm' }), { value: { a: 1 }, transform: [], failed: false });
  });

  test('undefined payload becomes the target sample', () => {
    const t = message(fleetT, '/driver', 'locationUpdate');
    const r = transformMessage(undefined, null, t, { models: fleetT.models });
    assert.deepEqual(r.value, sampleValue(t.payload, fleetT.models, t.name));
    assert.equal(r.transform[0].action, 'filled');
  });
});

describe('fillFailed', () => {
  test('replaces failed fields with target samples and leaves the input untouched', () => {
    const schema = obj(
      ['count', { type: 'integer' }, true],
      ['tags', { type: 'array', items: { type: 'string' } }],
      ['items', { type: 'array', items: obj(['price', { type: 'ref', ref: 'Money' }, true]) }],
      ['ok', { type: 'string' }],
    );
    const input = { count: 'many', tags: 'x', items: [{ price: { amount: '1.00', currency: 'USD' } }, { price: [1] }], ok: 'y' };
    const r = transformValue(input, schema, { models: storeT.models });
    assert.equal(r.failed, true);
    assert.deepEqual(r.transform.filter((e) => e.action === 'failed').map((e) => e.path), ['count', 'tags', 'items[1].price']);
    const snapshot = JSON.stringify(r.value);
    const filled = fillFailed(r.value, r.transform, schema, storeT.models);
    assert.equal(JSON.stringify(r.value), snapshot, 'pure');
    assert.deepEqual(filled, {
      count: sampleValue({ type: 'integer' }, [], 'count'),
      tags: sampleValue({ type: 'array', items: { type: 'string' } }, [], 'tags'),
      items: [{ price: { amount: '1.00', currency: 'USD' } }, { price: sampleValue({ type: 'ref', ref: 'Money' }, storeT.models, 'price') }],
      ok: 'y',
    });
    // The filled value passes a second transform without failures.
    assert.equal(transformValue(filled, schema, { models: storeT.models }).failed, false);
  });

  test('a failed root is replaced as a whole', () => {
    const r = transformValue('abc', { type: 'integer' });
    assert.equal(fillFailed(r.value, r.transform, { type: 'integer' }, []), 42);
  });
});
