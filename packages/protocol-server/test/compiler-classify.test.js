import { test } from 'node:test';
import assert from 'node:assert/strict';
import { templateSpec } from 'protocol-designer/model';
import { classifyOperations } from '../server/compiler/classify.js';
import { classifyOperations as reexported } from '../server/compiler/index.js';

const snap = (type, version, spec) => ({ name: 'Sample', type, version, spec });
const pair = (type, mutate, { sVersion = '1.0.0', tVersion = '1.1.0' } = {}) => {
  const base = templateSpec(type);
  const target = structuredClone(base);
  mutate(target);
  return [snap(type, sVersion, base), snap(type, tVersion, target)];
};
const byKey = (result) => new Map(result.operations.map((o) => [o.key, o]));
const endpoint = (spec, key) => spec.endpoints.find((e) => `${e.method} ${e.path}` === key);
const model = (spec, name) => spec.models.find((m) => m.name === name);

test('index.js re-exports classifyOperations', () => {
  assert.equal(reexported, classifyOperations);
});

test('S = null: every T operation is added', () => {
  const T = snap('rest', '1.0.0', templateSpec('rest'));
  const r = classifyOperations(null, T, { changeSensitivity: 'any' });
  assert.equal(r.relation, 'none');
  assert.deepEqual(
    r.operations.map((o) => [o.key, o.routeKey, o.classification, o.inS, o.inT]),
    [
      ['GET /items', 'GET /items', 'added', false, true],
      ['GET /items/{id}', 'GET /items/{}', 'added', false, true],
      ['POST /items', 'POST /items', 'added', false, true],
    ],
  );
  assert.deepEqual(r.operations[0].tags, ['items']);
});

test('equal versions: everything unchanged', () => {
  const spec = templateSpec('jsonrpc');
  const r = classifyOperations(snap('jsonrpc', '1.2.0', spec), snap('jsonrpc', '1.2.0', spec));
  assert.equal(r.relation, 'equal');
  assert.ok(r.operations.length > 0);
  for (const o of r.operations) {
    assert.equal(o.classification, 'unchanged');
    assert.equal(o.kind, 'method');
    assert.equal(o.routeKey, o.key);
  }
});

test('model change propagates to every operation referencing the model', () => {
  const [S, T] = pair('rest', (spec) => {
    model(spec, 'Item').schema.properties.find((p) => p.name === 'price').schema = { type: 'string' };
  });
  const r = classifyOperations(S, T, { changeSensitivity: 'any' });
  assert.equal(r.relation, 'upgrade');
  const ops = byKey(r);
  for (const key of ['GET /items', 'GET /items/{id}', 'POST /items']) {
    const op = ops.get(key);
    assert.equal(op.classification, 'changed', key);
    const cause = op.causes.find((c) => c.via === 'Item');
    assert.ok(cause, `${key} has an Item cause`);
    assert.equal(cause.location, 'Item.price');
    assert.equal(cause.code, 'type');
    assert.equal(cause.cosmetic, false);
    assert.equal(cause.serverImpact, true);
  }
});

test('output-only optional field: changed with any, unchanged with impact', () => {
  const [S, T] = pair('rest', (spec) => {
    model(spec, 'Error').schema.properties.push({ id: 'x', name: 'details', required: false, schema: { type: 'string' } });
  });
  const any = byKey(classifyOperations(S, T, { changeSensitivity: 'any' }));
  const impact = byKey(classifyOperations(S, T, { changeSensitivity: 'impact' }));
  assert.equal(any.get('GET /items').classification, 'unchanged'); // does not reference Error
  assert.equal(any.get('GET /items/{id}').classification, 'changed');
  assert.equal(any.get('POST /items').classification, 'changed');
  const cause = impact.get('GET /items/{id}').causes.find((c) => c.via === 'Error');
  assert.equal(cause.code, 'optionalField');
  assert.equal(cause.serverImpact, false);
  assert.equal(impact.get('GET /items/{id}').classification, 'unchanged');
  assert.equal(impact.get('POST /items').classification, 'unchanged');
});

test("a sub-item 'added' makes the operation changed, not added", () => {
  const [S, T] = pair('rest', (spec) => {
    endpoint(spec, 'GET /items').parameters.push({ id: 'c', name: 'cursor', in: 'query', required: false, description: '', schema: { type: 'string' } });
    endpoint(spec, 'GET /items/{id}').responses.push({ id: 'r', status: '410', description: 'Gone', contentType: 'application/json', schema: null });
  });
  const ops = byKey(classifyOperations(S, T, { changeSensitivity: 'any' }));
  const list = ops.get('GET /items');
  assert.equal(list.classification, 'changed');
  assert.equal(list.inS, true);
  assert.equal(list.inT, true);
  const cursor = list.causes.find((c) => c.location === 'GET /items › query param cursor');
  assert.equal(cursor.kind, 'added');
  assert.equal(cursor.serverImpact, true); // optional input S ignores
  assert.equal(ops.get('GET /items/{id}').classification, 'changed');

  const impact = byKey(classifyOperations(S, T, { changeSensitivity: 'impact' }));
  assert.equal(impact.get('GET /items').classification, 'changed');
  // A new response status is harmless for T clients.
  assert.equal(impact.get('GET /items/{id}').causes.find((c) => c.location.endsWith('response 410')).serverImpact, false);
  assert.equal(impact.get('GET /items/{id}').classification, 'unchanged');
});

test('text-only changes are cosmetic', () => {
  const [S, T] = pair('rest', (spec) => {
    endpoint(spec, 'GET /items').summary = 'List all items';
    endpoint(spec, 'GET /items').description = 'Returns every item';
  });
  const r = classifyOperations(S, T, { changeSensitivity: 'any' });
  const op = byKey(r).get('GET /items');
  assert.equal(op.classification, 'cosmetic');
  assert.equal(op.causes.length, 2);
  assert.ok(op.causes.every((c) => c.code === 'text' && c.cosmetic === true && c.serverImpact === false));
  assert.equal(byKey(r).get('POST /items').classification, 'unchanged');
});

test('global auth change is attached to every operation', () => {
  const [S, T] = pair('rest', (spec) => {
    spec.auth = { type: 'apiKey', in: 'header', name: 'X-Api-Key' };
  });
  const r = classifyOperations(S, T, { changeSensitivity: 'impact' });
  assert.equal(r.globalCauses.length, 1);
  assert.equal(r.globalCauses[0].section, 'Auth');
  assert.equal(r.globalCauses[0].via, 'global');
  assert.equal(r.globalCauses[0].serverImpact, true);
  assert.equal(r.operations.length, 3);
  for (const op of r.operations) {
    assert.equal(op.classification, 'changed', op.key);
    assert.ok(op.causes.some((c) => c.via === 'global' && c.section === 'Auth'));
  }
});

test('path parameter rename merges removed + added into one operation', () => {
  const [S, T] = pair('rest', (spec) => {
    const e = endpoint(spec, 'GET /items/{id}');
    e.path = '/items/{itemId}';
    e.parameters[0].name = 'itemId';
  });
  const r = classifyOperations(S, T, { changeSensitivity: 'any' });
  const keys = r.operations.map((o) => o.key);
  assert.ok(keys.includes('GET /items/{itemId}'));
  assert.ok(!keys.includes('GET /items/{id}'));
  const op = byKey(r).get('GET /items/{itemId}');
  assert.equal(op.routeKey, 'GET /items/{}');
  assert.equal(op.renamedFrom, 'GET /items/{id}');
  assert.equal(op.inS, true);
  assert.equal(op.inT, true);
  assert.equal(op.classification, 'unchanged');
  assert.deepEqual(op.causes, []);
  assert.deepEqual(r.warnings, []);

  // Real changes of a renamed endpoint are still reported (keyed by the T path).
  const [S2, T2] = pair('rest', (spec) => {
    const e = endpoint(spec, 'GET /items/{id}');
    e.path = '/items/{itemId}';
    e.parameters[0].name = 'itemId';
    e.parameters.push({ id: 'v', name: 'view', in: 'query', required: true, description: '', schema: { type: 'string' } });
    e.summary = 'Fetch an item';
  });
  const op2 = byKey(classifyOperations(S2, T2, { changeSensitivity: 'any' })).get('GET /items/{itemId}');
  assert.equal(op2.classification, 'changed');
  assert.deepEqual(op2.causes.map((c) => [c.location, c.kind, c.cosmetic]).sort(), [
    ['GET /items/{itemId} › query param view', 'added', false],
    ['GET /items/{itemId}', 'changed', true],
  ]);
});

test('WebSocket direction change becomes removed old direction + added new direction', () => {
  const [S, T] = pair('websocket', (spec) => {
    const messages = spec.channels[0].messages;
    messages.find((m) => m.name === 'messageAck').direction = 'client';
    messages.find((m) => m.name === 'sendMessage').reply = '';
  });
  const r = classifyOperations(S, T, { changeSensitivity: 'any' });
  const acks = r.operations.filter((o) => o.key === '/rooms/{roomId} › messageAck');
  assert.equal(acks.length, 2);
  const removed = acks.find((o) => o.classification === 'removed');
  const added = acks.find((o) => o.classification === 'added');
  assert.equal(removed.routeKey, '/rooms/{roomId}|server|messageAck');
  assert.equal(removed.direction, 'server');
  assert.equal(removed.inT, false);
  assert.equal(added.routeKey, '/rooms/{roomId}|client|messageAck');
  assert.equal(added.direction, 'client');
  assert.equal(added.inS, false);
  assert.ok(added.causes.some((c) => c.code === 'directionChange'));

  const send = r.operations.find((o) => o.key === '/rooms/{roomId} › sendMessage');
  assert.equal(send.classification, 'changed');
  assert.ok(send.causes.some((c) => c.code === 'reply' && c.serverImpact === true));
  assert.equal(r.operations.find((o) => o.key === '/rooms/{roomId} › messageReceived').classification, 'unchanged');
});

test('WebSocket channel added expands into all its messages; channel description is cosmetic', () => {
  const [S, T] = pair('websocket', (spec) => {
    spec.channels[0].description = 'Chat room (v2)';
    spec.channels.push({
      id: 'n',
      address: '/notices',
      description: '',
      messages: [
        { id: 'a', name: 'notice', direction: 'server', summary: '', reply: '', payload: { type: 'string' } },
        { id: 'b', name: 'ack', direction: 'client', summary: '', reply: '', payload: { type: 'string' } },
      ],
    });
  });
  const ops = byKey(classifyOperations(S, T));
  assert.equal(ops.get('/notices › notice').classification, 'added');
  assert.equal(ops.get('/notices › ack').classification, 'added');
  assert.equal(ops.get('/notices › ack').routeKey, '/notices|client|ack');
  assert.equal(ops.get('/rooms/{roomId} › sendMessage').classification, 'cosmetic');
});

test('server-ahead: reverse diff, T-only operations added, S-only operations skipped', () => {
  const T = snap('rest', '1.1.0', templateSpec('rest'));
  const sSpec = structuredClone(T.spec);
  sSpec.endpoints = sSpec.endpoints.filter((e) => !(e.method === 'POST' && e.path === '/items'));
  sSpec.endpoints.push({ id: 'h', method: 'GET', path: '/health', summary: '', description: '', tags: [], auth: false, parameters: [], requestBody: null, responses: [] });
  endpoint(sSpec, 'GET /items').parameters.push({ id: 'c', name: 'tenant', in: 'query', required: true, description: '', schema: { type: 'string' } });
  model(sSpec, 'Item').schema.properties.push({ id: 'x', name: 'sku', required: false, schema: { type: 'string' } });
  const S = snap('rest', '2.0.0', sSpec);

  const r = classifyOperations(S, T, { changeSensitivity: 'impact' });
  assert.equal(r.relation, 'server-ahead');
  assert.ok(r.warnings.some((w) => w.code === 'server-ahead-major'));
  const ops = byKey(r);
  assert.ok(!ops.has('GET /health'));
  const post = ops.get('POST /items');
  assert.equal(post.classification, 'added');
  assert.equal(post.serverAhead, true);
  assert.equal(post.inS, false);
  // Designer `breaking` (old client = T client) drives serverImpact: a new required input breaks.
  const list = ops.get('GET /items');
  assert.equal(list.classification, 'changed');
  assert.equal(list.causes.find((c) => c.location === 'GET /items › query param tenant').serverImpact, true);
  // An extra optional output field from S is not breaking for T clients.
  const one = ops.get('GET /items/{id}');
  assert.equal(one.causes.find((c) => c.via === 'Item').serverImpact, false);
  assert.equal(one.classification, 'unchanged');
  assert.equal(byKey(classifyOperations(S, T, { changeSensitivity: 'any' })).get('GET /items/{id}').classification, 'changed');
});

test('JSON-RPC: input nowRequired has no server impact, removed error has', () => {
  const [S, T] = pair('jsonrpc', (spec) => {
    const create = spec.methods.find((m) => m.name === 'user.create');
    create.params.find((p) => p.name === 'displayName').required = true;
    const get = spec.methods.find((m) => m.name === 'user.get');
    get.errors = [];
  });
  const any = byKey(classifyOperations(S, T, { changeSensitivity: 'any' }));
  assert.equal(any.get('user.create').classification, 'changed');
  assert.equal(any.get('user.get').classification, 'changed');
  const impact = byKey(classifyOperations(S, T, { changeSensitivity: 'impact' }));
  assert.equal(impact.get('user.create').causes[0].code, 'nowRequired');
  assert.equal(impact.get('user.create').classification, 'unchanged');
  // A JSON-RPC error removed from T can still be returned by S.
  assert.equal(impact.get('user.get').classification, 'changed');
  assert.equal(impact.get('log.event').classification, 'unchanged');
});
