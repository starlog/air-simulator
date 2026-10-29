import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { sampleValue as designerSample } from 'protocol-designer/wire';
import { sampleDeep } from '../src/sample.js';

const spec = JSON.parse(readFileSync(new URL('../../protocol-server/test/fixtures/designer/online-store-api@2.0.0.json', import.meta.url), 'utf8')).spec;
const listOrders = spec.endpoints.find((e) => e.method === 'GET' && e.path === '/orders');
const schema200 = (listOrders.responses.find((r) => String(r.status) === '200') || listOrders.responses[0]).schema;

test('designer sampleValue leaves deep refs empty; sampleDeep fills them', () => {
  const shallow = designerSample(schema200, spec.models);
  const deep = sampleDeep(schema200, spec.models);
  const find = (v) => JSON.stringify(v).includes('"unitPrice":{}');
  assert.ok(find(shallow), 'precondition: the designer sample has an empty unitPrice');
  assert.ok(!find(deep), JSON.stringify(deep).slice(0, 400));
});

test('sampleDeep output validates against the JSON schema of GET /orders 200 (same validator as the proxy)', async () => {
  // Use the proxy's validator so model refs resolve exactly as at runtime.
  const { createValidator } = await import('../../proxy/src/validate.js');
  const v = createValidator(spec.models);
  const op = { key: 'GET /orders', target: listOrders };
  const errs = v.validateResponse(op, 200, 'application/json', Buffer.from(JSON.stringify(sampleDeep(schema200, spec.models))), {});
  assert.deepEqual(errs, [], JSON.stringify(errs.slice(0, 5)));
});

test('recursive models terminate', () => {
  const models = [{ name: 'Node', schema: { type: 'object', properties: [{ name: 'next', required: false, schema: { type: 'ref', ref: 'Node' } }, { name: 'v', required: true, schema: { type: 'integer' } }] } }];
  const v = sampleDeep({ type: 'ref', ref: 'Node' }, models);
  assert.equal(typeof v.v, 'number');
});
