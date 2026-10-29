import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConformance } from '../server/conformance/index.js';

function setup({ timeout = 10000 } = {}) {
  const reports = new Map();
  const sent = [];
  const op = (method, path, decision, extra = {}) => ({
    key: `${method} ${path}`, kind: 'endpoint', decision,
    match: { method }, target: { method, path, tags: ['t'] }, ...extra,
  });
  const plan = {
    runId: 'r1', serviceId: 'api', revision: 3,
    ingress: [{ port: 8080, mode: 'protocol', protocols: ['p1'] }],
    protocols: [{
      protocolId: 'p1', type: 'rest', target: { basePath: '/v2' }, targetModels: [{ name: 'M' }],
      operations: [
        op('GET', '/items/{id}', 'bypass'),
        op('POST', '/items', 'bypass'),
        op('GET', '/new', 'simulate'),
      ],
    }],
  };
  const run = {
    _id: 'r1', status: 'running',
    config: {
      conformance: {
        timeout,
        fixtures: [
          { operation: 'GET /items/{id}', request: { path: '/items/1', headers: { a: '1' } } },
          { operation: 'GET /items/{id}', request: { headers: { b: '2' }, query: { q: 'x' } } },
        ],
        auth: { headers: { authorization: 'Bearer SECRET' } },
      },
    },
  };
  const store = {
    runs: { get: async (id) => (id === 'r1' ? run : null) },
    plans: { latest: async () => plan },
    services: {
      get: async (r, s) => (s === 'driver' ? { _id: 'driver' } : {
        docker: { simIp: '10.0.0.5' }, image: { ref: 'img:1', id: 'sha256:x' },
        metadata: { serverName: 'srv', releaseVersion: '1.0.0' },
      }),
    },
    reports: {
      save: async (d) => { reports.set(d._id, structuredClone(d)); return d; },
      get: async (id) => reports.get(id) ?? null,
      listByRun: async (runId) => [...reports.values()].filter((r) => r.runId === runId),
    },
  };
  const ingest = { control: { send: async (...args) => { sent.push(args); return undefined; } } };
  const svc = createConformance({ store, ingest });
  return { svc, sent, reports };
}

test('job contents: bypass only, fixtures merged, auth, safe flag, destination', async () => {
  const { svc, sent, reports } = setup();
  const { reportId } = await svc.startJob('r1', { service: 'api' }, { actor: 'me' });
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 1);
  const [runId, target, msg] = sent[0];
  assert.equal(runId, 'r1');
  assert.equal(target, 'driver');
  assert.equal(msg.type, 'conform.run');
  assert.equal(msg.reportId, reportId);
  const ops = msg.job.operations;
  assert.deepEqual(ops.map((o) => o.key), ['GET /items/{id}', 'POST /items']);
  assert.deepEqual(msg.job.destination, { simIp: '10.0.0.5', port: 8080 });
  assert.equal(ops[0].basePath, '/v2');
  assert.equal(ops[0].path, '/items/{id}');
  assert.equal(ops[0].safe, true);
  assert.equal(ops[1].safe, false);
  assert.deepEqual(ops[0].fixtures, { path: '/items/1', headers: { a: '1', b: '2' }, query: { q: 'x' } });
  assert.deepEqual(ops[1].fixtures, {});
  assert.equal(ops[0].target.path, '/items/{id}');
  assert.equal(ops[0].auth.headers.authorization, 'Bearer SECRET');
  assert.equal(msg.job.timeoutMs, 10000);
  assert.equal(JSON.stringify(reports.get(reportId)).includes('SECRET'), false);
  svc.close();
});

test('selectors and all=true', async () => {
  const { svc, sent } = setup();
  await svc.startJob('r1', { service: 'api', select: ['POST /items'] });
  await svc.startJob('r1', { service: 'api', all: true });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(sent[0][2].job.operations.map((o) => o.key), ['POST /items']);
  assert.equal(sent[1][2].job.operations.length, 3);
  await assert.rejects(svc.startJob('r1', { service: 'api', select: ['bad*'] }), { status: 400 });
  svc.close();
});

test('recordResults computes summary and never stores auth', async () => {
  const { svc, reports } = setup();
  const { reportId } = await svc.startJob('r1', { service: 'api' });
  await svc.recordResults(reportId, {
    results: [
      { operation: 'GET /items/{id}', protocolId: 'p1', status: 'passed', eventIds: ['e1'], violations: [] },
      { operation: 'POST /items', protocolId: 'p1', status: 'skipped', reason: 'unsafe-skipped' },
    ],
  });
  const r = await svc.getReport('r1', reportId);
  assert.deepEqual(r.summary, { passed: 1, failed: 0, inconclusive: 0, skipped: 1 });
  assert.ok(r.finishedAt);
  assert.equal(r.results[1].reason, 'unsafe-skipped');
  assert.equal(JSON.stringify(reports.get(reportId)).includes('SECRET'), false);
  assert.equal((await svc.listReports('r1')).length, 1);
  svc.close();
});

test('missing results become failed/timeout', async () => {
  const { svc } = setup();
  const { reportId } = await svc.startJob('r1', { service: 'api' });
  await svc.recordResults(reportId, { results: [] });
  const r = await svc.getReport('r1', reportId);
  assert.deepEqual(r.summary, { passed: 0, failed: 2, inconclusive: 0, skipped: 0 });
  assert.ok(r.results.every((x) => x.reason === 'timeout'));
  svc.close();
});

test('contract: server-built job runs on the real driver and results match back', async () => {
  const { runConformance } = await import('../../proxy/src/driver.js');
  const http = await import('node:http');
  const seen = [];
  const upstream = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, a: req.headers.a });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const { port } = upstream.address();
  const reports = new Map();
  const target = (method, path, params = []) => ({ method, path, parameters: params, responses: [{ status: 200 }] });
  // Real endpoint specs, ingress on the fake upstream's port, service sim IP 127.0.0.1.
  const ctxPlan = {
    revision: 1,
    ingress: [{ port, mode: 'protocol', protocols: ['p1'] }],
    protocols: [{
      protocolId: 'p1', type: 'rest', target: { basePath: '/v2' }, targetModels: [],
      operations: [
        { key: 'GET /items/{id}', kind: 'endpoint', decision: 'bypass', match: { method: 'GET' },
          target: target('GET', '/items/{id}', [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }]) },
        { key: 'POST /items', kind: 'endpoint', decision: 'bypass', match: { method: 'POST' }, target: target('POST', '/items') },
      ],
    }],
  };
  const store = {
    runs: { get: async () => ({ _id: 'r1', status: 'running', config: { conformance: {
      timeout: 2000,
      fixtures: [{ operation: 'GET /items/*', request: { path: '/items/42', headers: { a: '1' } } }],
      auth: { headers: { authorization: 'Bearer SECRET' } },
    } } }) },
    plans: { latest: async () => ctxPlan },
    services: { get: async (r, s) => (s === 'driver' ? { _id: 'driver' } : { docker: { simIp: '127.0.0.1' }, image: {}, metadata: {} }) },
    reports: {
      save: async (d) => { reports.set(d._id, structuredClone(d)); return d; },
      get: async (id) => reports.get(id) ?? null,
      listByRun: async () => [...reports.values()],
    },
  };
  // The driver's ack result flows back exactly as the ingest layer would deliver it.
  const ingest = { control: { send: async (runId, to, cmd) => runConformance({ reportId: cmd.reportId, ...cmd.job }) } };
  const live = createConformance({ store, ingest });
  try {
    const { reportId } = await live.startJob('r1', { service: 'api' });
    let r;
    for (let i = 0; i < 100 && !(r = await live.getReport('r1', reportId))?.finishedAt; i++) await new Promise((x) => setTimeout(x, 20));
    assert.ok(r.finishedAt, 'report finished');
    assert.deepEqual(r.summary, { passed: 1, failed: 0, inconclusive: 0, skipped: 1 });
    const byOp = Object.fromEntries(r.results.map((x) => [x.operation, x]));
    assert.equal(byOp['GET /items/{id}'].status, 'passed');
    assert.equal(byOp['POST /items'].reason, 'unsafe-skipped');
    assert.ok(byOp['GET /items/{id}'].traceId, 'traceId kept for log links');
    assert.deepEqual(seen, [{ method: 'GET', url: '/v2/items/42', auth: 'Bearer SECRET', a: '1' }]);
    assert.equal(JSON.stringify(reports.get(reportId)).includes('SECRET'), false);
  } finally {
    live.close();
    upstream.close();
  }
});
