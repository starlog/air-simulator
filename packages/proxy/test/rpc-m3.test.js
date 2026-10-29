// M3 JSON-RPC behaviour (docs/m3-contracts.md §X2, §X4-7, §P2): adapt (params T->S, result S->T),
// validateRequests 'enforce' (-32602), enforceAuth (-32001), injected faults and latency, out-of-scope
// methods (-32601 / scopePolicy 'unknown') and swapping (-32050), each rule exercised as one element of
// a batch. Contract test against the real Plan Compiler output for Wallet Ledger RPC S=1.1.0 ->
// T=2.0.0 and an in-process Target that answers S results.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { sampleValue } from 'protocol-designer/wire';
import { compilePlan } from '../../protocol-server/server/compiler/index.js';
import { startIngress } from '../src/ingress.js';
import { createMatcher } from '../src/matcher.js';
import { createCapture } from '../src/capture.js';
import { synthesizeRpc } from '../src/synth.js';
import { handleJsonRpc, isSwapping, rpcRequiresAuth, adaptParams, adaptResult } from '../src/jsonrpc.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`../../protocol-server/test/fixtures/designer/${name}.json`, import.meta.url), 'utf8'));
const WALLET_S = fixture('wallet-ledger-rpc@1.1.0');
const WALLET_T = fixture('wallet-ledger-rpc@2.0.0');

// The Wallet Ledger fixtures carry no per-method auth flag (auth is described in prose only), so the
// T snapshot used here marks transfer.get as `auth: true` (Designer method flag, §X6).
const WALLET_T_AUTH = structuredClone(WALLET_T);
WALLET_T_AUTH.spec.methods.find((m) => m.name === 'transfer.get').auth = true;

const serve = (S, T, extra = {}) => ({ protocolId: T.protocolId, name: T.name, type: T.type, supported: S, target: T, ...extra });

const SIMULATION = {
  changedPolicy: 'adapt',
  validateRequests: 'enforce',
  enforceAuth: true,
  scopePolicy: 'reject',
  overrides: [],
  stubs: [],
  operationSettings: [
    { operation: 'system.health', latency: { fixedMs: 60 } },
    { operation: 'transfer.quote', faults: { rate: 1, rpcError: { code: -32099, message: 'quote engine down' } } },
  ],
};

function compile({ simulation = SIMULATION, scope = { include: [], exclude: ['hold.release'] }, T = WALLET_T_AUTH } = {}) {
  return compilePlan({
    runId: 'run-rpc-m3',
    serviceId: 'wallet',
    revision: 1,
    simulation,
    capture: { maxBodyBytes: 65536, redact: [], redactDefaults: true },
    proxy: { decisionHeader: true, upstreamTimeout: 2000 },
    topology: { ingress: [{ port: 0, mode: 'protocol' }], egress: [], peers: { '127.0.0.1': 'client-app' }, ctlGateway: null },
    serves: [serve(WALLET_S, T, { scope })],
  });
}

const S_MODELS = WALLET_S.spec.models;
const sModel = (name) => sampleValue({ type: 'ref', ref: name }, S_MODELS);

// ── in-process Target (S = 1.1.0) ────────────────────────────────────────────

const received = [];
let target;

/** Answers S-shaped results: transfers echo their S params, unknown methods get { echo }. */
function answer(call) {
  if (!('id' in call)) return null;
  const p = call.params || {};
  switch (call.method) {
    case 'transfer.create':
      return { jsonrpc: '2.0', id: call.id, result: { ...sModel('Transfer'), fromAccountId: p.fromAccountId, toAccountId: p.toAccountId, amount: p.amount } };
    case 'transfer.get':
      return { jsonrpc: '2.0', id: call.id, result: { ...sModel('Transfer'), id: p.transferId, amount: 99.5 } };
    default:
      return { jsonrpc: '2.0', id: call.id, result: { echo: call.method } };
  }
}

function startTarget() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString();
        const doc = JSON.parse(body);
        received.push({ url: req.url, headers: req.headers, doc });
        const out = Array.isArray(doc) ? doc.map(answer).filter(Boolean) : answer(doc);
        if (out === null || (Array.isArray(out) && !out.length)) {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const started = Date.now();
    const req = http.request(
      { host: '127.0.0.1', port, method: 'POST', path, headers: { 'content-type': 'application/json', ...headers }, agent: false },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString();
          resolve({ status: res.statusCode, headers: res.headers, json: text ? JSON.parse(text) : undefined, ms: Date.now() - started });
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
const metrics = { record() { return true; }, adjust() {} };
const ingresses = [];

async function startFor(plan) {
  plan.ingress = [{ port: 0, mode: 'protocol', targetPort: target.address().port }];
  const ing = await startIngress({
    cfg: { serviceId: 'wallet', runId: 'run-rpc-m3' },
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

function eventsOf(r, count) {
  const trace = r.headers['x-air-trace-id'];
  assert.ok(trace, 'x-air-trace-id header');
  return waitFor(() => {
    const list = ingest.events.filter((e) => e.traceId === trace);
    return list.length >= count ? list : null;
  });
}

const call = (id, method, params) => ({ jsonrpc: '2.0', id, method, ...(params !== undefined && { params }) });
const byId = (list) => new Map(list.map((r) => [r.id, r]));

const T_CREATE = {
  fromAccountId: 'acc_A',
  toAccountId: 'acc_B',
  amount: { amount: '250.00', currency: 'EUR' },
  idempotencyKey: '3f1c9a52-6a8e-4d7a-9a38-0c1d2b3e4f50',
};

let plan;
let port;
let unknownPort;

before(async () => {
  target = await startTarget();
  plan = await compile();
  port = await startFor(plan);
  unknownPort = await startFor(await compile({ simulation: { ...SIMULATION, scopePolicy: 'unknown' } }));
});

after(async () => {
  for (const i of ingresses) await i.close();
  target.closeAllConnections();
  await new Promise((r) => target.close(r));
});

// ── plan sanity ──────────────────────────────────────────────────────────────

test('compiled plan: adapt, scope, enforce, enforceAuth, latency and faults', () => {
  const rpc = plan.protocols[0];
  const op = (k) => rpc.operations.find((o) => o.key === k);
  assert.equal(plan.policies.validateRequests, 'enforce');
  assert.equal(plan.policies.enforceAuth, true);
  assert.equal(op('transfer.create').decision, 'adapt');
  assert.equal(op('transfer.get').decision, 'adapt');
  assert.equal(op('transfer.get').target.auth, true);
  assert.equal(op('system.health').decision, 'simulate');
  assert.deepEqual(op('system.health').latency, { fixedMs: 60 });
  assert.deepEqual(op('transfer.quote').faults.rpcError, { code: -32099, message: 'quote engine down' });
  assert.equal(op('hold.release'), undefined);
  assert.deepEqual(rpc.scope.outOfScope, ['hold.release']);
  assert.equal(rpc.target.basePath, '/v2/rpc');
  assert.equal(rpc.supported.basePath, '/rpc');
});

// ── one batch, every rule ────────────────────────────────────────────────────

test('batch: adapt, -32602 enforce, -32001 auth, -32601 scope, latency and injected fault per element', async () => {
  received.length = 0;
  const batch = [
    call(1, 'transfer.create', T_CREATE),
    call(2, 'account.get', {}),
    call(3, 'transfer.get', { transferId: 'trf_1' }),
    call(4, 'hold.release', { holdId: 'h_1' }),
    call(5, 'system.health'),
    call(6, 'transfer.quote', { fromAccountId: 'acc_A', toAccountId: 'acc_B', amount: { amount: '1.00', currency: 'EUR' } }),
  ];
  const r = await request(port, '/v2/rpc', batch);
  assert.equal(r.status, 200);
  assert.ok(r.ms >= 55, `latency of system.health applied (${r.ms} ms)`);
  const out = byId(r.json);
  assert.equal(out.size, 6);

  // adapt: one Target request on the S path with only transfer.create, params converted T -> S.
  assert.equal(received.length, 1);
  assert.equal(received[0].url, '/rpc');
  assert.ok(Array.isArray(received[0].doc));
  assert.deepEqual(received[0].doc.map((c) => c.method), ['transfer.create']);
  const sent = received[0].doc[0].params;
  assert.equal(sent.amount, 250, 'Money -> number');
  assert.equal(sent.fromAccountId, 'acc_A');
  assert.equal(sent.idempotencyKey, T_CREATE.idempotencyKey);
  // ... and the S result converted S -> T (amount becomes a Money object).
  const created = out.get(1).result;
  assert.ok(created && typeof created.amount === 'object', 'T Money object');
  assert.equal(Number(created.amount.amount), 250);
  assert.equal(typeof created.amount.amount, 'string');
  assert.equal(created.fromAccountId, 'acc_A');

  // enforce: missing required param -> -32602 with violations.
  const invalid = out.get(2).error;
  assert.equal(invalid.code, -32602);
  assert.equal(invalid.message, 'Invalid params');
  assert.ok(invalid.data.violations.some((v) => v.path === '/params/accountId'));

  // enforceAuth: no Authorization header -> -32001.
  assert.deepEqual(out.get(3).error, { code: -32001, message: 'Unauthorized' });

  // out of scope -> -32601.
  assert.equal(out.get(4).error.code, -32601);

  // simulated with latency.
  assert.ok(out.get(5).result && typeof out.get(5).result === 'object');

  // injected fault replaces the answer (not forwarded).
  assert.deepEqual(out.get(6).error, { code: -32099, message: 'quote engine down' });

  const events = await eventsOf(r, 7);
  const container = events.find((e) => e.kind === 'jsonrpc-batch');
  assert.equal(container.decision, 'adapt');
  assert.ok(container.timing.simulatedDelayMs >= 60);
  const el = new Map(events.filter((e) => e.kind === 'jsonrpc').map((e) => [e.request.rpcId, e]));
  assert.equal(el.get(1).decision, 'adapt');
  assert.ok(Array.isArray(el.get(1).transform) && el.get(1).transform.length > 0);
  assert.ok(el.get(1).transform.some((t) => t.path.startsWith('params.amount')));
  assert.ok(el.get(1).transform.some((t) => t.path.startsWith('result.amount')));
  assert.equal(el.get(2).decision, 'reject');
  assert.equal(el.get(2).decisionReason, 'request-invalid');
  assert.equal(el.get(2).error.code, 'request-invalid');
  assert.equal(el.get(2).response.rpcError.code, -32602);
  assert.equal(el.get(3).decisionReason, 'unauthenticated');
  assert.equal(el.get(3).error.code, 'unauthenticated');
  assert.equal(el.get(4).decision, 'reject');
  assert.equal(el.get(4).decisionReason, 'out-of-scope');
  assert.equal(el.get(5).decision, 'simulate');
  assert.equal(el.get(5).timing.simulatedDelayMs, 60);
  assert.equal(el.get(6).error.code, 'injected-fault');
  assert.equal(el.get(6).response.rpcError.code, -32099);
});

test('single adapt call with Authorization: forwarded to S path, result S -> T, transform recorded', async () => {
  received.length = 0;
  const r = await request(port, '/v2/rpc', call('a', 'transfer.get', { transferId: 'trf_9' }), { authorization: 'Bearer t' });
  assert.equal(r.status, 200);
  assert.equal(r.headers['x-air-decision'], 'adapt');
  assert.equal(received.length, 1);
  assert.equal(received[0].url, '/rpc');
  assert.equal(received[0].headers.authorization, 'Bearer t');
  assert.deepEqual(received[0].doc, call('a', 'transfer.get', { transferId: 'trf_9' }));
  assert.equal(r.json.id, 'a');
  assert.equal(r.json.result.id, 'trf_9');
  assert.deepEqual(Object.keys(r.json.result.amount).sort(), ['amount', 'currency']);
  assert.equal(Number(r.json.result.amount.amount), 99.5);
  const [e] = await eventsOf(r, 1);
  assert.equal(e.kind, 'jsonrpc');
  assert.equal(e.decision, 'adapt');
  assert.ok(e.transform.some((t) => t.path.startsWith('result.amount')));
  assert.equal(e.validation, undefined, 'S result valid against S');
});

test('enforce: a single invalid call is not forwarded', async () => {
  received.length = 0;
  const r = await request(port, '/v2/rpc', call(9, 'transfer.create', { fromAccountId: 'a' }));
  assert.equal(r.json.error.code, -32602);
  assert.ok(r.json.error.data.violations.length >= 3);
  assert.equal(received.length, 0);
  const [e] = await eventsOf(r, 1);
  assert.equal(e.decision, 'reject');
  assert.equal(e.response.rpcError.code, -32602);
});

test("scopePolicy 'unknown': out-of-scope methods are treated as unknown (bypassed unchanged)", async () => {
  received.length = 0;
  const r = await request(unknownPort, '/v2/rpc', [call(1, 'hold.release', { holdId: 'h_1' }), call(2, 'system.health')]);
  assert.equal(r.status, 200);
  const out = byId(r.json);
  assert.deepEqual(out.get(1).result, { echo: 'hold.release' });
  assert.ok(out.get(2).result);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0].doc, [call(1, 'hold.release', { holdId: 'h_1' })]);
});

// ── swapping (§X7) through the handler with ingress-like helpers ──────────────

/** Minimal listener helpers (the subset handleJsonRpc uses) with a swapping liveRef. */
function harness(p, swapping) {
  const events = [];
  const capture = createCapture(p, { serviceId: 'wallet', runId: 'run-rpc-m3' });
  const matcher = createMatcher(p);
  const agent = new http.Agent({ keepAlive: false });
  const h = {
    swapping,
    targetHost: '127.0.0.1',
    agent,
    capture,
    matcher,
    synthesizeRpc,
    maxBodyOf: () => 65536,
    upstreamTimeoutOf: () => 2000,
    responseHeaders: (_plan, rec, decision) => ({ 'x-air-trace-id': rec.traceId, 'x-air-decision': decision }),
    upstreamRequestHeaders: (headers, extra) => {
      const out = { ...headers, ...extra };
      out.host = `127.0.0.1:${target.address().port}`;
      delete out.connection;
      return out;
    },
    downstreamResponseHeaders: (headers) => ({ ...headers }),
    sendLocal: (_req, res, _rec, out) => {
      res.writeHead(out.status, out.headers);
      res.end(out.body);
    },
    sendProxyError: (_req, res, _rec, status, code) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code }));
    },
    completeExchange: async (r) => {
      events.push(await r.finish());
    },
  };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const rec = capture.startHttp({ method: req.method, path: req.url, headers: req.headers, peer: { from: 'client-app', to: 'wallet' } });
      const listener = { port: 0, mode: 'protocol', targetPort: target.address().port };
      await handleJsonRpc({ req, res, rec, plan: p, listener, protocol: p.protocols[0], query: '', body: Buffer.concat(chunks) }, h);
      events.push(await rec.finish());
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, events, port: server.address().port, agent })));
}

test('swapping: bypass/adapt elements answer -32050, simulate keeps working; cleared flag forwards again', async () => {
  const p = await compile();
  let flag = true;
  const hs = await harness(p, () => flag);
  try {
    received.length = 0;
    const batch = [call(1, 'transfer.create', T_CREATE), call(2, 'wallet.unknownThing', {}), call(3, 'system.health')];
    const r = await request(hs.port, '/v2/rpc', batch);
    assert.equal(r.status, 200);
    const out = byId(r.json);
    assert.deepEqual(out.get(1).error, { code: -32050, message: 'swapping' });
    assert.deepEqual(out.get(2).error, { code: -32050, message: 'swapping' });
    assert.ok(out.get(3).result, 'simulate keeps working while swapping');
    assert.equal(received.length, 0, 'nothing reaches the Target while swapping');
    await waitFor(() => hs.events.length >= 4);
    const el = new Map(hs.events.filter((e) => e.kind === 'jsonrpc').map((e) => [e.request.rpcId, e]));
    assert.equal(el.get(1).error.code, 'swapping');
    assert.equal(el.get(1).decisionReason, 'swapping');
    assert.equal(el.get(2).error.code, 'swapping');
    assert.equal(el.get(3).decision, 'simulate');

    flag = false;
    const r2 = await request(hs.port, '/v2/rpc', [call(1, 'transfer.create', T_CREATE), call(2, 'wallet.unknownThing', {})]);
    const out2 = byId(r2.json);
    assert.equal(typeof out2.get(1).result.amount, 'object');
    assert.deepEqual(out2.get(2).result, { echo: 'wallet.unknownThing' });
    assert.equal(received.length, 1);
    assert.equal(received[0].doc[0].params.amount, 250);
  } finally {
    hs.agent.destroy();
    hs.server.closeAllConnections();
    await new Promise((r) => hs.server.close(r));
  }
});

// ── helpers ──────────────────────────────────────────────────────────────────

test('isSwapping: liveRef, boolean, isSwapping(), deps, absent', () => {
  assert.equal(isSwapping({ swapping: () => true }), true);
  assert.equal(isSwapping({ swapping: () => false }), false);
  assert.equal(isSwapping({ swapping: true }), true);
  assert.equal(isSwapping({ isSwapping: () => true }), true);
  assert.equal(isSwapping({ deps: { swapping: () => true } }), true);
  assert.equal(isSwapping({}), false);
  assert.equal(isSwapping(undefined), false);
  assert.equal(isSwapping({ swapping: () => { throw new Error('x'); } }), false);
});

test('rpcRequiresAuth: method flag or protocol auth scheme', () => {
  assert.equal(rpcRequiresAuth({ name: 'm', auth: true }, {}), true);
  assert.equal(rpcRequiresAuth({ name: 'm' }, {}), false);
  assert.equal(rpcRequiresAuth({ name: 'm' }, { auth: { type: 'bearer' } }), true);
  assert.equal(rpcRequiresAuth({ name: 'm', auth: false }, { auth: { type: 'bearer' } }), false);
  assert.equal(rpcRequiresAuth({ name: 'm' }, { auth: { type: 'none' } }), false);
});

test('adaptParams / adaptResult on the Wallet Ledger specs (by name and by position)', () => {
  const tCreate = WALLET_T.spec.methods.find((m) => m.name === 'transfer.create');
  const sCreate = WALLET_S.spec.methods.find((m) => m.name === 'transfer.create');
  const named = adaptParams(T_CREATE, tCreate, sCreate, { models: S_MODELS });
  assert.equal(named.value.amount, 250);
  assert.ok(named.transform.every((t) => t.path.startsWith('params')));
  const positional = adaptParams(['acc_A', 'acc_B', { amount: '7.50', currency: 'EUR' }, T_CREATE.idempotencyKey], tCreate, sCreate, { models: S_MODELS });
  assert.ok(Array.isArray(positional.value));
  // S order: fromAccountId, toAccountId, amount, memo, reference, idempotencyKey.
  assert.equal(positional.value[2], 7.5);
  assert.equal(positional.value[5], T_CREATE.idempotencyKey);
  const res = adaptResult({ ...sModel('Transfer'), amount: 12 }, tCreate, { models: WALLET_T.spec.models });
  assert.equal(Number(res.value.amount.amount), 12);
  assert.ok(res.transform.every((t) => t.path.startsWith('result')));
});
