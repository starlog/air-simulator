// Event replay (docs/m4-contracts.md §S1): POST /api/sim/runs/:runId/events/:eventId/replay on the real store and
// bodies modules (test Mongo) with a fake control channel that records the command and acks like the proxy
// handler ({ ok: true, eventId }). Events are produced by the real proxy capture module (relative import), so
// header masking, truncation and the WS/JSON-RPC shapes are the recorded ones.
import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createBodies } from '../server/bodies/index.js';
import { createAuth } from '../server/auth/index.js';
import { errorMiddleware, HttpError } from '../server/errors.js';
import { createReplayRouter } from '../server/routes/replay.js';
import {
  createReplay,
  buildReplayRequest,
  filterReplayHeaders,
  REPLAY_TIMEOUT_MS,
} from '../server/replay/index.js';
// Relative import: worktrees resolve workspace packages to the main checkout.
import { createCapture } from '../../proxy/src/capture.js';

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${crypto.randomBytes(5).toString('hex')}`;

const OWNER = { id: 'u-owner', email: 'owner@example.com', name: 'Owner', role: 'member' };
const OTHER = { id: 'u-other', email: 'other@example.com', name: 'Other', role: 'member' };
const ADMIN = { id: 'u-admin', email: 'admin@example.com', name: 'Admin', role: 'admin' };
const USERS = { owner: OWNER, other: OTHER, admin: ADMIN };

const RUN = 'run-replay';
const SVC = 'store-api';
const SECRET_TOKEN = 'Bearer secret-token-1234';

let client;
let db;
let store;
let bodies;
let server;
let base;
const commands = [];
const audits = [];
let controlMode = 'ok';
let ackSeq = 0;

/** Fake control channel: records the command and acks like packages/proxy/src/main.js (handler return value). */
const control = {
  async send(runId, serviceId, command, opts) {
    commands.push({ runId, serviceId, command, opts });
    if (controlMode === 'not-connected') throw new Error(`control channel not connected: ${runId}/${serviceId}`);
    if (controlMode === 'timeout') throw new Error(`control command timed out: ${command.type}`);
    if (controlMode === 'connection-not-found') throw new Error('replay-failed: connection-not-found');
    if (controlMode === 'failed') throw new Error('replay-failed: ECONNREFUSED');
    if (controlMode === 'hang') return new Promise(() => {});
    ackSeq += 1;
    return { ok: true, eventId: `evt-new-${ackSeq}` };
  },
};

const capture = createCapture({ capture: { maxBodyBytes: 64, redact: [], redactDefaults: true } }, { runId: RUN, serviceId: SVC });

/** Recorded HTTP ingress event (real capture shapes: masked headers, truncation at 64 bytes). */
async function httpEvent({ method = 'POST', path = '/v2/orders', query = '', headers = {}, body, kind, direction = 'ingress', runId = RUN } = {}) {
  const rec = capture.startHttp({ method, path, query, headers, direction, peer: { from: 'host', to: SVC } });
  rec.setDecision({ decision: 'bypass', classification: 'unchanged', ...(kind ? { kind } : {}) });
  if (body !== undefined) rec.setRequestBody(Buffer.from(body));
  rec.setResponse(201, { 'content-type': 'application/json' });
  rec.addResponseChunk(Buffer.from('{"ok":true}'));
  const event = await rec.finish();
  event.runId = runId;
  await store.events.insertBatch([event]);
  return event;
}

async function wsEvent({ wsDirection, wsMessage, body, connectionId = 'conn-1' }) {
  const rec = capture.startEvent({
    kind: 'ws-message',
    direction: 'ingress',
    peer: { from: 'host', to: SVC },
    connectionId,
    request: { path: '/ws', headers: {}, wsDirection, wsMessage, body },
  });
  rec.setDecision({ decision: 'bypass', classification: 'unchanged' });
  const event = await rec.finish();
  await store.events.insertBatch([event]);
  return event;
}

async function seedRun(runId, { status = 'running', owner = OWNER, archived } = {}) {
  await store.runs.create({
    _id: runId,
    status,
    owner: { kind: 'user', id: owner.id, email: owner.email },
    ...(archived ? { archived: true } : {}),
  });
}

async function post(p, as = 'owner') {
  const res = await fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-test-user': as },
    body: '{}',
  });
  return { status: res.status, body: await res.json() };
}

const replayPath = (runId, eventId) => `/api/sim/runs/${runId}/events/${eventId}/replay`;
const b64 = (s) => Buffer.from(s).toString('base64');
const unb64 = (s) => Buffer.from(s, 'base64').toString('utf8');

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  db = client.db(dbName);
  store = createStore(db);
  await store.ensureIndexes();
  const ctx = {
    db,
    store,
    config: { authMode: 'google', publicUrl: 'http://localhost:4300', sessionSecret: 'replay-test' },
    team: { audit: { record: async (entry) => audits.push(entry) } },
    ingest: { control },
  };
  ctx.bodies = createBodies(ctx);
  ctx.auth = createAuth(ctx);
  bodies = ctx.bodies;
  // ctx.replay is left unset: the router builds its own service (default 15 s timeout).
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = USERS[req.get('x-test-user')] || null;
    next();
  });
  app.use('/api/sim/runs', createReplayRouter(ctx));
  app.use(errorMiddleware);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}`;
  await seedRun(RUN);
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (db) await db.dropDatabase();
  await client?.close();
});

beforeEach(() => {
  commands.length = 0;
  audits.length = 0;
  controlMode = 'ok';
});

describe('replayable requests', () => {
  test('http: masked Authorization and hop-by-hop headers are skipped, body and headers replayed', async () => {
    const body = '{"items":[{"sku":"A-1","qty":2}]}';
    const ev = await httpEvent({
      query: 'dry=1',
      headers: {
        host: 'store-api:8080',
        'content-type': 'application/json',
        'content-length': String(body.length),
        authorization: SECRET_TOKEN,
        connection: 'keep-alive, x-hop',
        'x-hop': '1',
        'keep-alive': 'timeout=5',
        'x-request-id': 'req-42',
      },
      body,
    });
    // The capture really masked the header (the replay must not send the masked value).
    assert.match(ev.request.headers.authorization, /\*\*\*\*/);
    assert.equal(ev.request.truncated, false);

    const res = await post(replayPath(RUN, ev._id));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, {
      eventId: 'evt-new-1',
      replayOf: ev._id,
      skippedHeaders: ['authorization', 'connection', 'x-hop', 'keep-alive'],
    });

    assert.equal(commands.length, 1);
    const { runId, serviceId, command, opts } = commands[0];
    assert.equal(runId, RUN);
    assert.equal(serviceId, SVC);
    assert.equal(opts.timeoutMs, REPLAY_TIMEOUT_MS);
    assert.equal(REPLAY_TIMEOUT_MS, 15000);
    assert.equal(command.type, 'replay');
    assert.equal(command.eventId, ev._id);
    assert.deepEqual(command.request, {
      kind: 'http',
      method: 'POST',
      path: '/v2/orders',
      query: 'dry=1',
      headers: { host: 'store-api:8080', 'content-type': 'application/json', 'x-request-id': 'req-42' },
      bodyBase64: b64(body),
    });
    assert.ok(!('authorization' in command.request.headers));
    assert.ok(!('x-air-replay-of' in command.request.headers));

    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'event.replay');
    assert.deepEqual(audits[0].target, { kind: 'run', id: RUN });
    assert.equal(audits[0].actor.userId, OWNER.id);
    assert.equal(audits[0].detail.eventId, ev._id);
    assert.equal(audits[0].detail.newEventId, 'evt-new-1');
  });

  test('http GET without a body sends no bodyBase64', async () => {
    const ev = await httpEvent({ method: 'GET', path: '/v2/orders/o-1', headers: { accept: 'application/json' } });
    const res = await post(replayPath(RUN, ev._id), 'admin');
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.skippedHeaders, []);
    assert.deepEqual(commands[0].command.request, {
      kind: 'http',
      method: 'GET',
      path: '/v2/orders/o-1',
      query: '',
      headers: { accept: 'application/json' },
    });
  });

  test('jsonrpc single call, batch element and batch container are replayed as http', async () => {
    const call = '{"jsonrpc":"2.0","id":1,"method":"ledger.get","params":{"a":1}}';
    const single = await httpEvent({ path: '/rpc', headers: { 'content-type': 'application/json', 'x-api-key': 'k-123456' }, body: call, kind: 'jsonrpc' });
    assert.equal(single.kind, 'jsonrpc');
    let res = await post(replayPath(RUN, single._id));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.skippedHeaders, ['x-api-key']);
    assert.equal(commands[0].command.request.kind, 'http');
    assert.equal(commands[0].command.request.path, '/rpc');
    assert.deepEqual(JSON.parse(unb64(commands[0].command.request.bodyBase64)), JSON.parse(call));

    // Within the 64-byte capture limit of this test.
    const batch = '[{"jsonrpc":"2.0","id":1,"method":"a"},{"id":2,"method":"b"}]';
    const container = await httpEvent({ path: '/rpc', headers: { 'content-type': 'application/json' }, body: batch, kind: 'jsonrpc-batch' });
    res = await post(replayPath(RUN, container._id));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(JSON.parse(unb64(commands[1].command.request.bodyBase64)), JSON.parse(batch));

    // A batch element (jsonrpc.js startEvent with batchId) replays its own call.
    const erec = capture.startEvent({
      kind: 'jsonrpc',
      direction: 'ingress',
      peer: { from: 'host', to: SVC },
      batchId: container._id,
      request: { method: 'POST', path: '/rpc', query: '', headers: { 'content-type': 'application/json' }, body: { jsonrpc: '2.0', id: 2, method: 'b' }, rpcId: 2 },
    });
    erec.setDecision({ decision: 'bypass' });
    const element = await erec.finish();
    await store.events.insertBatch([element]);
    res = await post(replayPath(RUN, element._id));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(commands[2].command.request.method, 'POST');
    assert.deepEqual(JSON.parse(unb64(commands[2].command.request.bodyBase64)), { jsonrpc: '2.0', id: 2, method: 'b' });
  });

  test('ws-message client and server directions', async () => {
    const frame = '{"type":"subscribe","payload":{"topic":"orders"}}';
    const clientMsg = await wsEvent({ wsDirection: 'client', wsMessage: 'subscribe', body: frame, connectionId: 'conn-7' });
    let res = await post(replayPath(RUN, clientMsg._id));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body, { eventId: 'evt-new-' + ackSeq, replayOf: clientMsg._id, skippedHeaders: [] });
    assert.deepEqual(commands[0].command, {
      type: 'replay',
      eventId: clientMsg._id,
      request: { kind: 'ws-message', wsDirection: 'client', connectionId: 'conn-7', message: 'subscribe', payload: frame, bodyBase64: b64(frame) },
    });

    const serverFrame = '{"type":"orderUpdated","payload":{"id":"o-1"}}';
    const serverMsg = await wsEvent({ wsDirection: 'server', wsMessage: 'orderUpdated', body: serverFrame, connectionId: 'conn-7' });
    res = await post(replayPath(RUN, serverMsg._id));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(commands[1].command.request.wsDirection, 'server');
    assert.equal(commands[1].command.request.message, 'orderUpdated');
    assert.equal(commands[1].command.request.payload, serverFrame);
  });
});

describe('bodies', () => {
  const big = JSON.stringify({ note: 'x'.repeat(200), items: [1, 2, 3] });

  test('truncated body without bodyRef → 409 body-truncated, nothing sent', async () => {
    const ev = await httpEvent({ headers: { 'content-type': 'application/json' }, body: big });
    assert.equal(ev.request.truncated, true);
    const res = await post(replayPath(RUN, ev._id));
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'body-truncated');
    assert.equal(commands.length, 0);
    assert.equal(audits.length, 0);
  });

  test('truncated body with a stored full body (bodyRef) replays the full body', async () => {
    const ev = await httpEvent({ headers: { 'content-type': 'application/json' }, body: big });
    const ref = await bodies.put(RUN, ev._id, 'request', Readable.from([Buffer.from(big)]), { size: big.length, serviceId: SVC });
    assert.equal(ref.applied, true);
    const stored = await store.events.get(ev._id);
    assert.ok(stored.request.bodyRef?.fileId);
    const res = await post(replayPath(RUN, ev._id));
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(unb64(commands[0].command.request.bodyBase64), big);
  });

  test('bodyRef pointing to a missing file → 409 body-truncated', async () => {
    const ev = await httpEvent({ headers: { 'content-type': 'application/json' }, body: big });
    await db.collection('events').updateOne({ _id: ev._id }, { $set: { 'request.bodyRef': { fileId: 'gone', size: big.length, sha256: null } } });
    const res = await post(replayPath(RUN, ev._id));
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'body-truncated');
  });
});

describe('errors', () => {
  test('403 for a member who does not own the run', async () => {
    const ev = await httpEvent({ method: 'GET', path: '/v2/ping' });
    const res = await post(replayPath(RUN, ev._id), 'other');
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'forbidden');
    assert.equal(commands.length, 0);
  });

  test('404 for an unknown run, an unknown event and an event of another run', async () => {
    let res = await post(replayPath('run-missing', 'e1'));
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'run-not-found');
    res = await post(replayPath(RUN, 'evt-missing'));
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'event-not-found');
    await seedRun('run-other');
    const foreign = await httpEvent({ method: 'GET', path: '/v2/ping', runId: 'run-other' });
    res = await post(replayPath(RUN, foreign._id));
    assert.equal(res.status, 404);
    assert.equal(res.body.code, 'event-not-found');
  });

  test('409 run-not-running for stopped and archived runs', async () => {
    await seedRun('run-stopped', { status: 'stopped' });
    let res = await post(replayPath('run-stopped', 'e1'));
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'run-not-running');
    await seedRun('run-archived', { status: 'running', archived: true });
    res = await post(replayPath('run-archived', 'e1'));
    assert.equal(res.status, 409);
    assert.equal(res.body.code, 'run-not-running');
    await seedRun('run-degraded', { status: 'degraded' });
    const ev = await httpEvent({ method: 'GET', path: '/v2/ping', runId: 'run-degraded' });
    res = await post(replayPath('run-degraded', ev._id));
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  test('409 not-replayable for tcp, egress and ws-connection events', async () => {
    const tcp = capture.tcpOpen({ direction: 'ingress', peer: { from: 'host', to: SVC } });
    const tcpEvent = tcp.close('end', { bytesIn: 1, bytesOut: 1 });
    const egress = await httpEvent({ method: 'GET', path: '/v1/pay', direction: 'egress' });
    const conn = capture.openConnection({ direction: 'ingress', peer: { from: 'host', to: SVC }, request: { path: '/ws', headers: {} } });
    const wsConn = conn.openEvent();
    await store.events.insertBatch([tcpEvent, wsConn]);
    for (const id of [tcpEvent._id, egress._id, wsConn._id]) {
      const res = await post(replayPath(RUN, id));
      assert.equal(res.status, 409, id);
      assert.equal(res.body.code, 'not-replayable', id);
    }
    assert.equal(commands.length, 0);
  });

  test('504 replay-timeout when the control command times out', async () => {
    const ev = await httpEvent({ method: 'GET', path: '/v2/ping' });
    controlMode = 'timeout';
    const res = await post(replayPath(RUN, ev._id));
    assert.equal(res.status, 504);
    assert.equal(res.body.code, 'replay-timeout');
    assert.equal(audits.length, 0);
  });

  test('504 replay-timeout from the service timer when the ack never comes', async () => {
    const ev = await httpEvent({ method: 'GET', path: '/v2/ping' });
    controlMode = 'hang';
    const svc = createReplay({ store, bodies, ingest: { control } }, { timeoutMs: 50 });
    await assert.rejects(svc.replay(RUN, ev._id, { user: OWNER }), (err) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 504);
      assert.equal(err.code, 'replay-timeout');
      return true;
    });
  });

  test('proxy failures map to 404 / 409 / 502', async () => {
    const ev = await httpEvent({ method: 'GET', path: '/v2/ping' });
    const cases = [
      ['not-connected', 404, 'proxy-not-connected'],
      ['connection-not-found', 409, 'connection-not-found'],
      ['failed', 502, 'replay-failed'],
    ];
    for (const [mode, status, code] of cases) {
      controlMode = mode;
      const res = await post(replayPath(RUN, ev._id));
      assert.equal(res.status, status, mode);
      assert.equal(res.body.code, code, mode);
    }
  });
});

describe('buildReplayRequest (pure)', () => {
  test('metadata-only events (bodySampled false) need the stored body', () => {
    const event = {
      _id: 'e1',
      kind: 'http',
      direction: 'ingress',
      phase: 'complete',
      request: { method: 'PUT', path: '/x', query: '', headers: { 'content-type': 'text/plain' }, bodySize: 5, truncated: false, encoding: 'utf-8' },
      bodySampled: false,
    };
    assert.throws(() => buildReplayRequest(event), (err) => err.status === 409 && err.code === 'body-truncated');
    const { request } = buildReplayRequest(event, { fullBody: Buffer.from('hello') });
    assert.equal(request.bodyBase64, b64('hello'));
  });

  test('base64 inline bodies are passed through unchanged', () => {
    const raw = Buffer.from([0, 1, 2, 250, 251]);
    const event = {
      _id: 'e2',
      kind: 'http',
      direction: 'ingress',
      request: { method: 'post', path: '/bin', query: '?a=1', headers: {}, body: raw.toString('base64'), bodySize: raw.length, truncated: false, encoding: 'base64' },
    };
    const { request } = buildReplayRequest(event);
    assert.equal(request.method, 'POST');
    assert.equal(request.query, 'a=1');
    assert.equal(request.bodyBase64, raw.toString('base64'));
  });

  test('headers: masked values, hop-by-hop, pseudo-headers and Connection-listed names', () => {
    const out = filterReplayHeaders({
      Authorization: 'Bearer ****abcd',
      Cookie: '****',
      'Proxy-Authorization': 'Basic ****wxyz',
      Upgrade: 'h2c',
      TE: 'trailers',
      ':authority': 'store-api',
      'Content-Length': '12',
      'X-Air-Replay-Of': 'e0',
      'X-Trace': 'abc',
    });
    assert.deepEqual(out.skippedHeaders, ['authorization', 'cookie', 'proxy-authorization', 'upgrade', 'te', ':authority']);
    assert.deepEqual(out.headers, { 'x-trace': 'abc' });
  });

  test('binary ws frames carry bodyBase64 only', () => {
    const raw = Buffer.from([0xff, 0x00, 0x10]);
    const event = {
      _id: 'e3',
      kind: 'ws-message',
      direction: 'ingress',
      connectionId: 'c1',
      request: { wsDirection: 'client', body: raw.toString('base64'), bodySize: 3, truncated: false, encoding: 'base64' },
    };
    const { request, skippedHeaders } = buildReplayRequest(event);
    assert.deepEqual(request, { kind: 'ws-message', wsDirection: 'client', connectionId: 'c1', bodyBase64: raw.toString('base64') });
    assert.deepEqual(skippedHeaders, []);
  });

  test('ws server messages without a name or connection are not replayable', () => {
    const base = { _id: 'e4', kind: 'ws-message', direction: 'ingress', request: { wsDirection: 'server', body: '{}', bodySize: 2, truncated: false } };
    assert.throws(() => buildReplayRequest({ ...base, connectionId: 'c1' }), (err) => err.code === 'not-replayable');
    assert.throws(() => buildReplayRequest({ ...base, request: { ...base.request, wsMessage: 'm' } }), (err) => err.code === 'not-replayable');
  });
});
