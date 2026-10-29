import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { runConformance } from '../src/driver.js';

const snap = JSON.parse(readFileSync(new URL('../../protocol-server/test/fixtures/designer/online-store-api@2.0.0.json', import.meta.url), 'utf8'));
const models = snap.spec.models;
const ep = (method, path) => snap.spec.endpoints.find((e) => e.method === method && e.path === path);
const operation = (method, path, extra = {}) => ({
  key: `${method} ${path}`, method, path, basePath: '/v2', target: ep(method, path), models, fixtures: {}, safe: method === 'GET', ...extra,
});

let server;
let port;
const seen = [];
before(async () => {
  server = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.url === '/v2/categories') return send(200, [{ id: 'c1', name: 'Shoes', parentId: null }]);
    if (req.url.startsWith('/v2/products/bad')) return send(200, { id: 'p', sku: 's', name: 'n', price: 9.99 });
    if (req.url.startsWith('/v2/customers/')) return send(401, { code: 'unauthorized', message: 'no' });
    if (req.url.startsWith('/v2/products/slow')) return;
    send(404, { code: 'nf', message: 'nope' });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
after(() => { server.closeAllConnections?.(); server.close(); });

const job = (operations, extra = {}) => ({
  reportId: 'r1', destination: { simIp: '127.0.0.1', port }, includeUnsafe: false, timeoutMs: 500,
  auth: { headers: { Authorization: 'Bearer secret-token' } }, operations, ...extra,
});

test('passed, skips, auth, schema violation, timeout', async () => {
  const getProduct = (id) => operation('GET', '/products/{productId}', { fixtures: { path: { productId: id } } });
  const { results } = await runConformance(job([
    operation('GET', '/categories'),
    operation('GET', '/products/{productId}'),
    operation('POST', '/products'),
    operation('GET', '/customers/{customerId}', { fixtures: { path: { customerId: 'c1' } } }),
    getProduct('bad'),
    getProduct('slow'),
    getProduct('missing'),
  ]));
  const by = results.map((r) => [r.status, r.reason]);
  assert.deepEqual(by, [
    ['passed', undefined],
    ['skipped', 'no-fixture'],
    ['skipped', 'unsafe-skipped'],
    ['failed', 'auth'],
    ['failed', 'schema-violation'],
    ['failed', 'timeout'],
    ['inconclusive', 'non-2xx-defined'],
  ]);
  assert.ok(results[4].violations.length > 0);
  assert.ok(results.every((r) => r.traceId));
  assert.ok(!JSON.stringify(results).includes('secret-token'));
  const cat = seen.find((s) => s.url === '/v2/categories');
  assert.equal(cat.headers.authorization, 'Bearer secret-token');
  assert.ok(cat.headers['x-air-trace-id']);
});

test('schema violations are detected even when deps carries the driver plan validator', async () => {
  // In driver mode main.js passes the driver proxy's own plan validator, which has no protocols
  // and accepts everything; the driver must validate against the job's models instead.
  const { createPlanValidators } = await import('../src/main.js');
  const { results } = await runConformance(
    job([operation('GET', '/products/{productId}', { fixtures: { path: { productId: 'bad' } } })]),
    { validator: createPlanValidators({ protocols: [] }) },
  );
  assert.equal(results[0].status, 'failed');
  assert.equal(results[0].reason, 'schema-violation');
});
