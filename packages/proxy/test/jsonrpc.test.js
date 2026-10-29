// JSON-RPC decisions, batches, synthesis and events (FR-5.2, AC-11): contract test against the
// real Plan Compiler output for Wallet Ledger RPC S=1.1.0 -> T=2.0.0 and an in-process Target.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { startIngress } from '../src/ingress.js';
import { validateRpcParams, validateRpcResult } from '../src/validate.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const WALLET_S = fixture('wallet-ledger-rpc@1.1.0');
const WALLET_T = fixture('wallet-ledger-rpc@2.0.0');

const serve = (S, T, extra = {}) => ({ protocolId: T.protocolId, name: T.name, type: T.type, supported: S, target: T, ...extra });

// account.get / transfer.get / account.list are forwarded (bypass), everything else follows the
// classification: changed and added methods are simulated, removed methods rejected.
const SIMULATION = {
  overrides: [
    { operation: 'account.get', decision: 'bypass' },
    { operation: 'transfer.get', decision: 'bypass' },
    { operation: 'account.list', decision: 'bypass' },
  ],
  stubs: [{ operation: 'hold.capture', respond: { rpcError: { code: 4001, message: 'hold expired' } } }],
};

function compile(serves, { simulation = SIMULATION, proxy = { decisionHeader: true, upstreamTimeout: 2000 }, revision = 7 } = {}) {
  return compilePlan({
    runId: 'run-rpc',
    serviceId: 'wallet',
    revision,
    simulation,
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy,
    systemPaths: ['/health'],
    topology: { ingress: [{ port: 0, mode: 'protocol' }], egress: [], peers: { '127.0.0.1': 'client-app' }, ctlGateway: null },
    serves,
  });
}

// ── in-process Target ────────────────────────────────────────────────────────

const received = [];
let target;
let hanging;

/** JSON-RPC Target (S): answers every call with { echo: method }; notifications get no answer. */
function startTarget() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        received.push({ method: req.method, url: req.url, headers: req.headers, body });
        let doc;
        try {
          doc = JSON.parse(body);
        } catch {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
          return;
        }
        const answer = (call) => ('id' in call ? { jsonrpc: '2.0', id: call.id, result: { echo: call.method } } : null);
        const out = Array.isArray(doc) ? doc.map(answer).filter(Boolean) : answer(doc);
        if (out === null || (Array.isArray(out) && !out.length)) {
          res.writeHead(204, { 'x-target': 'yes' });
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'x-target': 'yes' });
        res.end(JSON.stringify(out));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = typeof body === 'string' ? body : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-type': 'application/json', ...headers }, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          let json;
          try {
            json = text ? JSON.parse(text) : undefined;
          } catch {
            json = undefined;
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

async function waitFor(fn, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const ingest = { events: [], enqueue(e) { this.events.push(e); return true; } };
const recorded = [];
const metrics = { record(e) { recorded.push(e); return true; }, adjust() {} };
const ingresses = [];

async function startFor(plan, targetPort) {
  plan.ingress = [{ port: 0, mode: 'protocol', targetPort }];
  const ing = await startIngress({
    cfg: { serviceId: 'wallet', runId: 'run-rpc' },
    ips: { sim: '127.0.0.1' },
    targetHost: '127.0.0.1',
    plan: () => plan,
    matcher: () => null,
    validator: () => null,
    capture: () => null,
    ingest,
    metrics,
  });
  ingresses.push(ing);
  return ing.listeners[0].port;
}

/** Events of one exchange (all share the x-air-trace-id of the response). */
async function eventsOf(r, count) {
  const trace = r.headers['x-air-trace-id'];
  assert.ok(trace, 'x-air-trace-id header');
  return waitFor(() => {
    const list = ingest.events.filter((e) => e.traceId === trace);
    return list.length >= count ? list : null;
  });
}

const settle = () => new Promise((r) => setTimeout(r, 50));

function freePort() {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

let plan;
let port;
let downPort;
let slowPort;
let virtualPort;

before(async () => {
  target = await startTarget();
  hanging = http.createServer(() => {});
  await new Promise((r) => hanging.listen(0, '127.0.0.1', r));
  const up = target.address().port;
  plan = await compile([serve(WALLET_S, WALLET_T)]);
  port = await startFor(plan, up);
  downPort = await startFor(await compile([serve(WALLET_S, WALLET_T)]), await freePort());
  slowPort = await startFor(
    await compile([serve(WALLET_S, WALLET_T)], { proxy: { decisionHeader: true, upstreamTimeout: 300 } }),
    hanging.address().port,
  );
  virtualPort = await startFor(await compile([serve(null, WALLET_T)]), up);
});

after(async () => {
  for (const i of ingresses) await i.close();
  target.closeAllConnections();
  hanging.closeAllConnections();
  await new Promise((r) => target.close(r));
  await new Promise((r) => hanging.close(r));
});

// ── plan sanity ──────────────────────────────────────────────────────────────

test('compiled plan: base paths and decisions used by the tests', () => {
  const rpc = plan.protocols[0];
  assert.equal(rpc.type, 'jsonrpc');
  assert.equal(rpc.supported.basePath, '/rpc');
  assert.equal(rpc.target.basePath, '/v2/rpc');
  const op = (k) => rpc.operations.find((o) => o.key === k);
  assert.equal(op('account.get').decision, 'bypass');
  assert.equal(op('hold.create').classification, 'added');
  assert.equal(op('hold.create').decision, 'simulate');
  assert.equal(op('hold.release').decision, 'simulate');
  assert.equal(op('account.freeze').classification, 'removed');
  assert.equal(op('account.freeze').decision, 'reject');
  assert.equal(op('hold.capture').stubs.length, 1);
});

// ── AC-11 ────────────────────────────────────────────────────────────────────

test('AC-11: mixed batch - 1-element batch to the Target, 2 responses in order, 1 batch + 3 element events', async () => {
  const batch = [
    { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'acc_1' } },
    { jsonrpc: '2.0', id: 2, method: 'hold.create', params: { accountId: 'acc_1', amount: { amount: '5.00', currency: 'EUR' }, expiresAt: '2026-11-01T00:00:00Z', idempotencyKey: '8f0c1f1e-3d0e-4f0e-9a52-0b7e3c1a2b4d' } },
    { jsonrpc: '2.0', method: 'hold.release', params: { holdId: 'h1' } },
  ];
  const n = received.length;
  const r = await request(port, '/v2/rpc', batch);
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /application\/json/);
  assert.equal(r.headers['x-air-decision'], 'bypass');

  const got = received.slice(n);
  assert.equal(got.length, 1, 'one request to the Target');
  assert.equal(got[0].url, '/rpc', 'T base path rewritten to S');
  assert.deepEqual(JSON.parse(got[0].body), [batch[0]], 'batch form with the bypass element only');
  assert.equal(got[0].headers['x-air-trace-id'], r.headers['x-air-trace-id']);

  assert.ok(Array.isArray(r.json));
  assert.equal(r.json.length, 2);
  assert.deepEqual(r.json[0], { jsonrpc: '2.0', id: 1, result: { echo: 'account.get' } });
  assert.equal(r.json[1].id, 2);
  assert.equal(r.json[1].jsonrpc, '2.0');
  assert.ok(r.json[1].result && typeof r.json[1].result === 'object', 'synthesized Hold');

  const events = await eventsOf(r, 4);
  await settle();
  const mine = ingest.events.filter((e) => e.traceId === r.headers['x-air-trace-id']);
  assert.equal(mine.length, 4);
  const container = mine.filter((e) => e.kind === 'jsonrpc-batch');
  const elements = mine.filter((e) => e.kind === 'jsonrpc');
  assert.equal(container.length, 1);
  assert.equal(elements.length, 3);
  const b = container[0];
  assert.equal(b.phase, 'complete');
  assert.equal(b.decision, 'bypass');
  assert.equal(b.protocolType, 'jsonrpc');
  assert.equal(b.planRevision, 7);
  assert.deepEqual(JSON.parse(b.request.body), batch);
  assert.deepEqual(JSON.parse(b.response.body), r.json);

  elements.sort((x, y) => batch.findIndex((c) => c.method === x.operationKey) - batch.findIndex((c) => c.method === y.operationKey));
  const [e1, e2, e3] = elements;
  for (const e of elements) {
    assert.equal(e.batchId, b._id);
    assert.equal(e.phase, 'complete');
    assert.equal(e.planRevision, 7);
    assert.equal(e.request.method, 'POST');
    assert.equal(e.request.path, '/v2/rpc');
    assert.equal(e.response.status, 200);
    assert.equal(e.protocolType, 'jsonrpc');
  }
  assert.equal(e1.operationKey, 'account.get');
  assert.equal(e1.decision, 'bypass');
  assert.equal(e1.decidedBy, 'override');
  assert.equal(e1.request.rpcId, 1);
  assert.deepEqual(JSON.parse(e1.request.body), batch[0]);
  assert.deepEqual(JSON.parse(e1.response.body), r.json[0]);
  assert.deepEqual(e1.rewrite, { from: '/v2/rpc', to: '/rpc' });

  assert.equal(e2.operationKey, 'hold.create');
  assert.equal(e2.decision, 'simulate');
  assert.equal(e2.classification, 'added');
  assert.equal(e2.decidedBy, 'classification');
  assert.equal(e2.request.rpcId, 2);
  assert.deepEqual(JSON.parse(e2.response.body), r.json[1]);

  assert.equal(e3.operationKey, 'hold.release');
  assert.equal(e3.decision, 'simulate');
  assert.equal(e3.classification, 'added');
  assert.equal(e3.request.rpcId, undefined);
  assert.equal(e3.response.body, null, 'notifications have no response element');

  // Metrics count the elements, not the container.
  assert.equal(events.length >= 4, true);
  assert.ok(!recorded.some((e) => e.traceId === r.headers['x-air-trace-id'] && e.kind === 'http'));
});

test('all-bypass batch is forwarded byte-identical and answered with the Target response', async () => {
  const body = '[ {"jsonrpc":"2.0","id":"a","method":"account.get","params":{"accountId":"x"}} ,\n {"jsonrpc":"2.0","id":7,"method":"transfer.get","params":{"transferId":"t"}} ]';
  const n = received.length;
  const r = await request(port, '/v2/rpc', body);
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'bypass');
  assert.equal(r.headers['x-target'], 'yes');
  const got = received.slice(n);
  assert.equal(got.length, 1);
  assert.equal(got[0].url, '/rpc');
  assert.equal(got[0].body, body, 'original body unchanged');
  assert.deepEqual(r.json, [
    { jsonrpc: '2.0', id: 'a', result: { echo: 'account.get' } },
    { jsonrpc: '2.0', id: 7, result: { echo: 'transfer.get' } },
  ]);
  const events = await eventsOf(r, 3);
  const els = events.filter((e) => e.kind === 'jsonrpc');
  assert.equal(els.length, 2);
  assert.deepEqual(els.map((e) => e.decision), ['bypass', 'bypass']);
  // Result validation against S (log only): { echo } is not an S Account / Transfer.
  const acc = els.find((e) => e.operationKey === 'account.get');
  assert.ok(acc.validation.some((v) => v.against === 'supported' && v.where === 'response' && v.path.startsWith('/result')), JSON.stringify(acc.validation));
});

test('single bypass call: T path rewritten to the S path, single response object', async () => {
  const call = { jsonrpc: '2.0', id: 11, method: 'account.list', params: { ownerId: 'usr_1' } };
  const n = received.length;
  const r = await request(port, '/v2/rpc', call);
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'bypass');
  assert.deepEqual(r.json, { jsonrpc: '2.0', id: 11, result: { echo: 'account.list' } });
  const got = received.slice(n);
  assert.equal(got.length, 1);
  assert.equal(got[0].url, '/rpc');
  assert.equal(got[0].body, JSON.stringify(call));
  const [e] = await eventsOf(r, 1);
  await settle();
  assert.equal(ingest.events.filter((x) => x.traceId === r.headers['x-air-trace-id']).length, 1, 'one event for a single call');
  assert.equal(e.kind, 'jsonrpc');
  assert.equal(e.batchId, undefined);
  assert.equal(e.operationKey, 'account.list');
  assert.equal(e.request.rpcId, 11);
  assert.deepEqual(JSON.parse(e.request.body), call);
  assert.deepEqual(JSON.parse(e.response.body), r.json);
  assert.deepEqual(e.rewrite, { from: '/v2/rpc', to: '/rpc' });
});

test('legacy S path: forwarded unchanged, params validated against S', async () => {
  // account.freeze only exists in S: a legacy client may still call it.
  const call = { jsonrpc: '2.0', id: 'L', method: 'account.freeze', params: { accountId: 'acc_1' } };
  const n = received.length;
  const r = await request(port, '/rpc', call);
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'bypass');
  assert.deepEqual(r.json, { jsonrpc: '2.0', id: 'L', result: { echo: 'account.freeze' } });
  const got = received.slice(n);
  assert.equal(got.length, 1);
  assert.equal(got[0].url, '/rpc');
  const [e] = await eventsOf(r, 1);
  assert.equal(e.legacyPath, true);
  assert.equal(e.decision, 'bypass');
  assert.equal(e.decidedBy, 'policy');
  assert.equal(e.classification, 'removed');
  assert.ok(e.validation.some((v) => v.against === 'supported' && v.where === 'request' && v.path === '/params/reason'), JSON.stringify(e.validation));
});

test('removed method on the T path -> -32601, the Target is not contacted', async () => {
  const n = received.length;
  const r = await request(port, '/v2/rpc', { jsonrpc: '2.0', id: 5, method: 'account.freeze', params: { accountId: 'a', reason: 'r' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'reject');
  assert.deepEqual(r.json, { jsonrpc: '2.0', id: 5, error: { code: -32601, message: 'Method not found' } });
  assert.equal(received.length, n);
  const [e] = await eventsOf(r, 1);
  assert.equal(e.decision, 'reject');
  assert.equal(e.classification, 'removed');
  assert.deepEqual(e.response.rpcError, { code: -32601, message: 'Method not found' });
});

test('empty array -> -32600 Invalid Request', async () => {
  const r = await request(port, '/v2/rpc', '[]');
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  const [e] = await eventsOf(r, 1);
  assert.equal(e.kind, 'jsonrpc');
  assert.deepEqual(e.response.rpcError, { code: -32600, message: 'Invalid Request' });
});

test('invalid JSON -> -32700 Parse error', async () => {
  const n = received.length;
  const r = await request(port, '/v2/rpc', '{"jsonrpc": "2.0", "method": "account.get", ');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type'], /application\/json/);
  assert.deepEqual(r.json, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
  assert.equal(received.length, n);
  const [e] = await eventsOf(r, 1);
  assert.equal(e.kind, 'jsonrpc');
  assert.deepEqual(e.response.rpcError, { code: -32700, message: 'Parse error' });
});

test('non-object batch elements get -32600 each, valid elements are still answered', async () => {
  const r = await request(port, '/v2/rpc', [1, { jsonrpc: '2.0', id: 3, method: 'system.health' }, { foo: 'bar', id: 9 }]);
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'reject', 'nothing forwarded: first element decision');
  assert.equal(r.json.length, 3);
  assert.deepEqual(r.json[0], { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
  assert.equal(r.json[1].id, 3);
  assert.ok('result' in r.json[1]);
  assert.deepEqual(r.json[2], { jsonrpc: '2.0', id: 9, error: { code: -32600, message: 'Invalid Request' } });
  const events = await eventsOf(r, 4);
  const els = events.filter((e) => e.kind === 'jsonrpc');
  assert.equal(els.length, 3);
  const bad = els.filter((e) => e.response.rpcError?.code === -32600);
  assert.equal(bad.length, 2);
  for (const e of bad) assert.equal(e.decision, 'reject');
});

test('all-notification batch -> 204 without a body', async () => {
  const n = received.length;
  const r = await request(port, '/v2/rpc', [
    { jsonrpc: '2.0', method: 'hold.release', params: { holdId: 'h1' } },
    { jsonrpc: '2.0', method: 'system.health' },
  ]);
  assert.equal(r.status, 204);
  assert.equal(r.text, '');
  assert.equal(r.headers['x-air-decision'], 'simulate');
  assert.equal(received.length, n);
  const events = await eventsOf(r, 3);
  const b = events.find((e) => e.kind === 'jsonrpc-batch');
  assert.equal(b.response.status, 204);
  assert.equal(b.response.body, null);

  // A bypass part made of notifications only: the Target's 204 counts as zero responses.
  const m = received.length;
  const r2 = await request(port, '/v2/rpc', [
    { jsonrpc: '2.0', method: 'account.get', params: { accountId: 'x' } },
    { jsonrpc: '2.0', method: 'hold.release', params: { holdId: 'h1' } },
  ]);
  assert.equal(r2.status, 204);
  assert.equal(r2.headers['x-air-decision'], 'bypass');
  const got = received.slice(m);
  assert.equal(got.length, 1);
  assert.deepEqual(JSON.parse(got[0].body), [{ jsonrpc: '2.0', method: 'account.get', params: { accountId: 'x' } }]);
  await eventsOf(r2, 3);
});

test('stub rpcError is returned and recorded', async () => {
  const r = await request(port, '/v2/rpc', { jsonrpc: '2.0', id: 'h', method: 'hold.capture', params: { holdId: 'h1', toAccountId: 'acc_2' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'simulate');
  assert.deepEqual(r.json, { jsonrpc: '2.0', id: 'h', error: { code: 4001, message: 'hold expired' } });
  const [e] = await eventsOf(r, 1);
  assert.deepEqual(e.response.rpcError, { code: 4001, message: 'hold expired' });
  assert.equal(e.stub, 0);
});

test('param validation violations against T are recorded (log only)', async () => {
  const r = await request(port, '/v2/rpc', [
    { jsonrpc: '2.0', id: 1, method: 'hold.create', params: { accountId: 42, amount: 5 } },
    { jsonrpc: '2.0', id: 2, method: 'account.get', params: ['acc_1'] },
  ]);
  assert.equal(r.status, 200);
  assert.ok('result' in r.json.find((x) => x.id === 1), 'simulated anyway');
  const events = await eventsOf(r, 3);
  const e = events.find((x) => x.operationKey === 'hold.create');
  const paths = e.validation.map((v) => v.path);
  assert.ok(e.validation.every((v) => v.against === 'target' && v.where === 'request'));
  assert.ok(paths.includes('/params/accountId'), JSON.stringify(e.validation));
  assert.ok(paths.includes('/params/expiresAt'));
  assert.ok(paths.includes('/params/idempotencyKey'));
  assert.ok(paths.some((p) => p.startsWith('/params/amount')));
  const ok = events.find((x) => x.operationKey === 'account.get');
  assert.ok(!(ok.validation || []).some((v) => v.where === 'request'), 'positional params are valid');
});

test('Target down: bypass elements become -32603 errors, HTTP 200', async () => {
  const r = await request(downPort, '/v2/rpc', [
    { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'a' } },
    { jsonrpc: '2.0', id: 2, method: 'system.health' },
  ]);
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'bypass');
  assert.deepEqual(r.json[0], { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'upstream-refused' } });
  assert.ok('result' in r.json[1]);
  const events = await eventsOf(r, 3);
  const e = events.find((x) => x.operationKey === 'account.get');
  assert.equal(e.error.code, 'upstream-refused');
  assert.deepEqual(e.response.rpcError, { code: -32603, message: 'upstream-refused' });
  assert.equal(events.find((x) => x.kind === 'jsonrpc-batch').error.code, 'upstream-refused');

  // A single call too.
  const s = await request(downPort, '/v2/rpc', { jsonrpc: '2.0', id: 'x', method: 'account.get', params: { accountId: 'a' } });
  assert.equal(s.status, 200);
  assert.deepEqual(s.json, { jsonrpc: '2.0', id: 'x', error: { code: -32603, message: 'upstream-refused' } });
  const [se] = await eventsOf(s, 1);
  assert.equal(se.error.code, 'upstream-refused');
});

test('Target timeout: -32603 upstream-timeout', async () => {
  const r = await request(slowPort, '/v2/rpc', { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'a' } });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'upstream-timeout' } });
  const [e] = await eventsOf(r, 1);
  assert.equal(e.error.code, 'upstream-timeout');
});

test('virtual plan (supported null) answers everything without a Target', async () => {
  const n = received.length;
  const r = await request(virtualPort, '/v2/rpc', [
    { jsonrpc: '2.0', id: 1, method: 'account.get', params: { accountId: 'a' } },
    { jsonrpc: '2.0', id: 2, method: 'no.such.method' },
    { jsonrpc: '2.0', method: 'hold.release', params: { holdId: 'h' } },
  ]);
  assert.equal(r.status, 200);
  assert.equal(received.length, n, 'the Target is never contacted');
  assert.equal(r.json.length, 2);
  assert.equal(r.json[0].id, 1);
  assert.ok('result' in r.json[0]);
  assert.deepEqual(r.json[1], { jsonrpc: '2.0', id: 2, error: { code: -32601, message: 'Method not found' } });
  assert.equal(r.headers['x-air-decision'], 'simulate');
  const events = await eventsOf(r, 4);
  assert.deepEqual(
    events.filter((e) => e.kind === 'jsonrpc').map((e) => e.decision).sort(),
    ['reject', 'simulate', 'simulate'],
  );
});

// ── validateRpcParams / validateRpcResult ────────────────────────────────────

test('validateRpcParams and validateRpcResult (by name, by position, models)', () => {
  const rpc = plan.protocols[0];
  const spec = rpc.operations.find((o) => o.key === 'transfer.create').target;
  const models = rpc.targetModels;
  const ok = validateRpcParams(spec, {
    fromAccountId: 'a',
    toAccountId: 'b',
    amount: { amount: '1.00', currency: 'EUR' },
    idempotencyKey: '8f0c1f1e-3d0e-4f0e-9a52-0b7e3c1a2b4d',
  }, { models });
  assert.deepEqual(ok, []);
  const bad = validateRpcParams(spec, { fromAccountId: 'a', amount: 3, idempotencyKey: 'nope' }, { models });
  const paths = bad.map((v) => v.path);
  assert.ok(paths.includes('/params/toAccountId'));
  assert.ok(paths.some((p) => p.startsWith('/params/amount')));
  assert.ok(paths.includes('/params/idempotencyKey'));
  assert.ok(bad.every((v) => v.where === 'request'));
  const positional = validateRpcParams(spec, ['a', 'b', { amount: '1', currency: 'EUR' }, '8f0c1f1e-3d0e-4f0e-9a52-0b7e3c1a2b4d', 'm', 'r', 'extra'], { models });
  assert.deepEqual(positional.map((v) => v.path), ['/params']);
  assert.deepEqual(validateRpcParams(spec, 'x', { models }).map((v) => v.path), ['/params']);
  assert.deepEqual(validateRpcParams(null, {}), []);

  const res = validateRpcResult(spec, { id: 1 }, { models });
  assert.ok(res.length > 0);
  assert.ok(res.every((v) => v.where === 'response' && v.path.startsWith('/result')));
  assert.deepEqual(validateRpcResult({ name: 'x' }, 1), []);
});
