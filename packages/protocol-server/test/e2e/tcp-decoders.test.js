// AC-P2-6 (MongoDB decoder) and AC-P2-7 (Redis / PostgreSQL decoders, fallback) end to end
// (M4 §X1 decoders, §X2 tcp-message wiring, §V event fields, §T golden fixtures).
//
// Config: examples/golden-store/tcp-decoders.yaml (store-api + store-db mongo:7 decoder mongodb + cache redis:7
// decoder redis + pg postgres:16 decoder postgres) with two test overrides:
//   - store-db `capture.redact: ['$..password']`: decoded Mongo documents mask every `password` field;
//   - pg serve `capture: { payload: true, decoder: postgres }`: raw payload capture next to the decoder, so the
//     fallback test can check the raw bytes are still recorded.
// Traffic comes from the store-api Target's module-stub probes (POST /__mongo, /__redis, /__pg, raw /__tcp), called
// inside the container so it goes Target -> store-api proxy (egress tcp) -> datastore proxy (ingress tcp, decoder).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { E2E, startStack, loadGolden } from './helpers.js';

const t = E2E ? test : test.skip;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SUFFIX = randomBytes(4).toString('hex');
const SECRET = `hunter2-${SUFFIX}`;
// A TLS record header (0x16 0x03 0x01 = ClientHello on TLS 1.0 framing) followed by junk: not a PG startup packet.
// ASCII only, so the module-stub's utf8 encoding of the `data` parameter keeps the bytes as written.
const GARBAGE = `\x16\x03\x01\x00\x2agarbage-not-a-postgres-startup-${SUFFIX}`;

let stack;
let runId;

const idOf = (e) => e?._id ?? e?.id;

async function poll(fn, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err;
    }
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${what}${last instanceof Error ? `: ${last.message}` : ''}`);
}

/** Pages through the event list API (bodyless) until exhausted. */
async function listAll(id, params = {}) {
  const items = [];
  let cursor;
  do {
    const qs = new URLSearchParams({ ...params, limit: '500' });
    if (cursor) qs.set('cursor', cursor);
    const r = await stack.api(`/api/sim/runs/${id}/events?${qs}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    items.push(...r.body.items);
    cursor = r.body.nextCursor;
  } while (cursor);
  return items;
}

async function getEvent(id, eventId) {
  const r = await stack.api(`/api/sim/runs/${id}/events/${eventId}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

/** Downloads one stored part: { status, buf, headers }. */
async function download(id, eventId, part) {
  const res = await fetch(`${stack.adminUrl}/api/sim/runs/${id}/events/${eventId}/body/${part}`);
  return { status: res.status, buf: Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

function targetOf(svc) {
  const out = stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
    '--filter', `label=io.aircode.sim.service=${svc}`, '--filter', 'label=io.aircode.sim.role=target']).trim();
  assert.ok(out, `no running target container for ${svc}`);
  return out.split('\n')[0];
}

function proxyLogs(svc) {
  try {
    const id = stack.docker(['ps', '-q', '--filter', `label=io.aircode.sim.run=${runId}`,
      '--filter', `label=io.aircode.sim.service=${svc}`, '--filter', 'label=io.aircode.sim.role=proxy']).trim().split('\n')[0];
    return id ? stack.docker(['logs', '--tail', '40', id]) : '';
  } catch {
    return '';
  }
}

/**
 * POSTs to a module-stub probe of the store-api Target from inside the container (Node 22 fetch), so the probe's
 * own connections leave through the store-api proxy. Returns { status, body } (body parsed when JSON).
 */
function stubPost(path, body) {
  const url = `http://127.0.0.1:8080${path}`;
  const init = body === undefined
    ? { method: 'POST' }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const script = `fetch(${JSON.stringify(url)}, ${JSON.stringify(init)})`
    + '.then(async (r) => console.log(JSON.stringify({ status: r.status, text: await r.text() })))'
    + '.catch((e) => console.log(JSON.stringify({ status: 0, text: String(e && e.message || e) })));';
  const out = JSON.parse(stack.docker(['exec', targetOf('store-api'), 'node', '-e', script]).trim());
  let parsed = out.text;
  try { parsed = JSON.parse(out.text); } catch { /* raw text */ }
  return { status: out.status, body: parsed };
}

/** tcp-message events of a service (list API, kind filter). */
const messagesOf = (svc) => listAll(runId, { service: svc, kind: 'tcp-message' });

/** Waits for the closed connection event of a tcp-message and returns it (full event). */
async function closedConnection(msg) {
  const connId = msg.tcpMessage.connectionEventId;
  assert.ok(connId, `tcp-message without connectionEventId: ${JSON.stringify(msg)}`);
  return poll(async () => {
    const r = await stack.api(`/api/sim/runs/${runId}/events/${connId}`);
    return r.status === 200 && r.body.phase === 'closed' ? r.body : null;
  }, 60000, `closed connection event ${connId}`);
}

/** Common checks of §V: the message belongs to its connection (ids, trace, span, peer, decision). */
function assertLinked(msg, conn, svc) {
  assert.equal(msg.kind, 'tcp-message');
  assert.equal(msg.serviceId, svc);
  assert.equal(msg.direction, 'ingress');
  assert.equal(msg.decision, 'passthrough');
  assert.equal(msg.system, false);
  assert.equal(conn.kind, 'tcp');
  assert.equal(conn.serviceId, svc);
  assert.equal(idOf(conn), msg.tcpMessage.connectionEventId);
  assert.equal(msg.traceId, conn.traceId, 'tcp-message shares the connection traceId');
  assert.equal(msg.parentSpanId, conn.spanId, 'tcp-message parentSpanId = connection spanId');
  assert.notEqual(msg.spanId, conn.spanId);
  assert.deepEqual(msg.peer, conn.peer);
  assert.equal(conn.peer.to, svc);
  assert.equal(conn.peer.from, 'store-api');
  assert.equal(msg.tcpMessage.direction, 'in', 'a request/response pair is one message with direction in');
  assert.equal(msg.tcpMessage.seq, 1, 'the probe sends one command per connection');
  assert.ok(new Date(msg.ts).getTime() >= new Date(conn.ts).getTime(), 'message after the connection opened');
  assert.ok(new Date(msg.endTs).getTime() >= new Date(msg.ts).getTime());
  assert.ok(msg.tcpMessage.summary.length <= 200);
}

before(async () => {
  if (!E2E) return;
  stack = await startStack();
  const config = loadGolden('tcp-decoders', (c) => {
    for (const svc of c.services) {
      if (svc.id === 'store-api') svc.image = 'aircode/store-api:3.6.0'; // ignore STORE_API_IMAGE
      if (svc.id === 'store-db') svc.capture = { ...(svc.capture || {}), redact: ['$..password'] };
      if (svc.id === 'pg') {
        svc.serves = svc.serves.map((s) => (s.protocol === 'tcp' ? { ...s, capture: { ...s.capture, payload: true } } : s));
      }
    }
    return c;
  });
  const r = await stack.api('/api/sim/runs', { method: 'POST', body: { config } });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  runId = r.body.runId;
  await stack.waitForStatus(runId, ['running'], 300000);
});

after(async () => {
  if (!stack) return;
  if (runId) await stack.api(`/api/sim/runs/${runId}/stop`, { method: 'POST', body: {} }).catch(() => {});
  await stack.stop();
});

t('AC-P2-6: Mongo insert/find become tcp-message events linked to their connections, password masked', async () => {
  const sku = `e2e-${SUFFIX}`;
  const ins = stubPost('/__mongo', { op: 'insert', collection: 'products', docs: [{ sku, name: 'Widget', password: SECRET }] });
  assert.equal(ins.status, 200, JSON.stringify(ins.body));
  assert.equal(ins.body.n, 1, JSON.stringify(ins.body));
  const found = stubPost('/__mongo', { op: 'find', collection: 'products', filter: { sku } });
  assert.equal(found.status, 200, JSON.stringify(found.body));
  assert.equal(found.body.docs.length, 1, JSON.stringify(found.body));
  // The database holds the real value: masking applies to the recorded document only.
  assert.equal(found.body.docs[0].password, SECRET);

  const [insertMsg, findMsg] = await poll(async () => {
    const items = await messagesOf('store-db');
    const i = items.find((e) => e.tcpMessage?.command === 'insert'
      && e.tcpMessage.document?.request?.documents?.[0]?.sku === sku);
    const f = items.find((e) => e.tcpMessage?.command === 'find' && e.tcpMessage.document?.request?.filter?.sku === sku);
    return i && f ? [i, f] : null;
  }, 60000, 'store-db tcp-message events for insert and find').catch((err) => {
    throw new Error(`${err.message}\nstore-db proxy log:\n${proxyLogs('store-db')}`);
  });

  // insert: command, §V summary, request document with the password masked, reply attached.
  const im = insertMsg.tcpMessage;
  assert.equal(im.summary, 'insert products (1 doc) ok');
  assert.equal(im.error, undefined);
  const insDoc = im.document.request.documents[0];
  assert.equal(insDoc.name, 'Widget');
  assert.equal(insDoc.password, '****');
  assert.equal(im.document.request.insert, 'products');
  assert.equal(im.document.request.$db, 'store');
  assert.equal(im.document.reply.n, 1);
  assert.equal(im.document.reply.ok, 1);

  // find: `find products (1 doc)`, response document included and masked too.
  const fm = findMsg.tcpMessage;
  assert.equal(fm.summary, 'find products (1 doc)');
  assert.equal(fm.error, undefined);
  const batch = fm.document.reply?.cursor?.firstBatch;
  assert.ok(Array.isArray(batch) && batch.length === 1, JSON.stringify(fm.document));
  assert.equal(batch[0].sku, sku);
  assert.equal(batch[0].name, 'Widget');
  assert.equal(batch[0].password, '****');

  // The secret appears in no recorded store-db message (list and full event).
  for (const e of await messagesOf('store-db')) assert.ok(!JSON.stringify(e).includes(SECRET), `secret leaked in ${idOf(e)}`);
  for (const m of [insertMsg, findMsg]) {
    const full = await getEvent(runId, idOf(m));
    assert.ok(!JSON.stringify(full).includes(SECRET), `secret leaked in full event ${idOf(m)}`);
    assert.deepEqual(full.tcpMessage, m.tcpMessage);
  }

  // Each probe call is its own connection: the message is linked to it and its close event carries tcp.decoder.
  assert.notEqual(im.connectionEventId, fm.connectionEventId);
  for (const m of [insertMsg, findMsg]) {
    const conn = await closedConnection(m);
    assertLinked(m, conn, 'store-db');
    assert.deepEqual(conn.tcp.decoder, { name: 'mongodb', status: 'ok', messages: 1 });
    // The connection detail (same trace) lists the connection and then its messages in order.
    const trace = await listAll(runId, { trace: conn.traceId });
    const ids = trace.map(idOf);
    assert.ok(ids.includes(idOf(conn)) && ids.includes(idOf(m)), `trace ${conn.traceId}: ${JSON.stringify(ids)}`);
    const linked = trace.filter((e) => e.kind === 'tcp-message');
    assert.deepEqual(linked.map((e) => e.tcpMessage.connectionEventId), [idOf(conn)]);
    assert.deepEqual(linked.map((e) => e.tcpMessage.seq), [1]);
  }
});

t('AC-P2-7: Redis SET/GET commands and replies are recorded as tcp-message events', async () => {
  const key = `user:${SUFFIX}`;
  const value = `alice-${SUFFIX}`;
  const set = stubPost('/__redis', { cmd: ['SET', key, value] });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.reply, 'OK');
  const get = stubPost('/__redis', { cmd: ['GET', key] });
  assert.equal(get.status, 200, JSON.stringify(get.body));
  assert.equal(get.body.reply, value);

  const [setMsg, getMsg] = await poll(async () => {
    const items = await messagesOf('cache');
    const s = items.find((e) => e.tcpMessage?.command === 'SET' && e.tcpMessage.summary?.startsWith(`SET ${key} `));
    const g = items.find((e) => e.tcpMessage?.command === 'GET' && e.tcpMessage.summary?.startsWith(`GET ${key} `));
    return s && g ? [s, g] : null;
  }, 60000, 'cache tcp-message events for SET and GET').catch((err) => {
    throw new Error(`${err.message}\ncache proxy log:\n${proxyLogs('cache')}`);
  });

  assert.equal(setMsg.tcpMessage.summary, `SET ${key} (OK)`);
  assert.equal(setMsg.tcpMessage.document, 'OK');
  assert.equal(setMsg.tcpMessage.error, undefined);
  assert.equal(getMsg.tcpMessage.summary, `GET ${key} (${Buffer.byteLength(value)} bytes)`);
  assert.equal(getMsg.tcpMessage.document, value);
  assert.equal(getMsg.tcpMessage.error, undefined);

  for (const m of [setMsg, getMsg]) {
    const conn = await closedConnection(m);
    assertLinked(m, conn, 'cache');
    assert.deepEqual(conn.tcp.decoder, { name: 'redis', status: 'ok', messages: 1 });
  }
});

t('AC-P2-7: a PostgreSQL simple query is recorded with its query text and row count', async () => {
  const sql = `SELECT g AS n_${SUFFIX} FROM generate_series(1, 3) AS g`;
  const q = stubPost('/__pg', { sql });
  assert.equal(q.status, 200, JSON.stringify(q.body));
  assert.equal(q.body.command, 'SELECT 3');
  assert.equal(q.body.rows.length, 3);

  const msg = await poll(async () => {
    const items = await messagesOf('pg');
    return items.find((e) => e.tcpMessage?.command === 'query' && e.tcpMessage.document === sql);
  }, 60000, 'pg tcp-message event for the query').catch((err) => {
    throw new Error(`${err.message}\npg proxy log:\n${proxyLogs('pg')}`);
  });
  assert.equal(msg.tcpMessage.summary, 'SELECT 3');
  assert.equal(msg.tcpMessage.rows, 3);
  assert.equal(msg.tcpMessage.error, undefined);

  const conn = await closedConnection(msg);
  assertLinked(msg, conn, 'pg');
  assert.deepEqual(conn.tcp.decoder, { name: 'postgres', status: 'ok', messages: 1 });
});

t('AC-P2-7: TLS/garbage bytes on the pg port fall back to raw capture with tcp.decoder.status fallback', async () => {
  const since = Date.now();
  const bytes = Buffer.from(GARBAGE, 'utf8');
  assert.equal(bytes.length, GARBAGE.length, 'garbage is single-byte encoded');
  const qs = new URLSearchParams({ target: 'pg:5432', data: GARBAGE, timeoutMs: '5000' });
  const probe = stubPost(`/__tcp?${qs}`);
  assert.equal(probe.status, 200, JSON.stringify(probe.body));
  assert.equal(probe.body.bytesOut, bytes.length, JSON.stringify(probe.body));

  // The connection that carried exactly these bytes: closed, decoder fallback, raw payload stored.
  const listed = await poll(async () => {
    const items = await listAll(runId, { service: 'pg', direction: 'ingress', kind: 'tcp' });
    return items.find((e) => e.phase === 'closed' && new Date(e.ts).getTime() >= since - 5000
      && e.tcp?.decoder?.status === 'fallback' && e.tcp?.bytesIn === bytes.length
      && e.tcp?.payload?.in?.fileId);
  }, 90000, 'closed pg tcp event with decoder fallback and a stored tcp-in payload').catch((err) => {
    throw new Error(`${err.message}\npg proxy log:\n${proxyLogs('pg')}`);
  });
  const ev = await getEvent(runId, idOf(listed));
  assert.equal(ev.kind, 'tcp');
  assert.equal(ev.peer.to, 'pg');
  assert.equal(ev.decision, 'passthrough');
  assert.ok(!ev.error, `fallback is not an error: ${JSON.stringify(ev.error)}`);
  assert.equal(ev.tcp.decoder.name, 'postgres');
  assert.equal(ev.tcp.decoder.status, 'fallback');
  assert.equal(ev.tcp.decoder.messages, 0);
  assert.equal(typeof ev.tcp.decoder.error, 'string');
  assert.match(ev.tcp.decoder.error, /TLS/i);
  assert.equal(ev.tcp.bytesIn, bytes.length);
  assert.equal(ev.tcp.bytesOut, probe.body.bytesIn);

  // No tcp-message for this connection.
  const msgs = (await messagesOf('pg')).filter((m) => m.tcpMessage?.connectionEventId === idOf(ev));
  assert.deepEqual(msgs, []);

  // Raw payload capture continued unchanged: the stored tcp-in part is exactly the bytes that were sent.
  assert.equal(ev.tcp.payload.in.size, bytes.length);
  const d = await download(runId, idOf(ev), 'tcp-in');
  assert.equal(d.status, 200, d.buf.toString().slice(0, 300));
  assert.equal(d.buf.toString('hex'), bytes.toString('hex'));
});
