import test from 'node:test';
import assert from 'node:assert/strict';
import { createCapture } from '../src/capture.js';

const plan = {
  revision: 3,
  peers: { '10.0.0.5': 'driver', '10.0.0.6': 'orders' },
  ctlGateway: '10.0.0.1',
  capture: { maxBodyBytes: 10, redact: ['$.password', '$.users[*].token', '$..secret'] },
};
const mk = (p = plan) => createCapture(p, { serviceId: 'svc', runId: 'run1' });

test('header masking', async () => {
  const c = mk();
  const r = c.startHttp({ method: 'GET', path: '/x', headers: { Authorization: 'Bearer abcdefgh1234', 'X-Api-Key': 'k-9999', A: '1' } });
  r.setResponse(200, { 'Set-Cookie': 'sid=abcdef' });
  const e = await r.finish();
  assert.equal(e.request.headers.authorization, 'Bearer ****1234');
  assert.equal(e.request.headers['x-api-key'], '****9999');
  assert.equal(e.request.headers.a, '1');
  assert.equal(e.response.headers['set-cookie'], '****cdef');
  const off = createCapture({ ...plan, capture: { redactDefaults: false } }, {});
  assert.equal(off.maskHeaders({ authorization: 'Bearer zzzz1234' }).authorization, 'Bearer zzzz1234');
});

test('JSONPath masking', async () => {
  const c = mk({ ...plan, capture: { maxBodyBytes: 1000, redact: plan.capture.redact } });
  const r = c.startHttp({ method: 'POST', path: '/x', headers: { 'content-type': 'application/json' } });
  r.setRequestBody(Buffer.from(JSON.stringify({ password: 'p', users: [{ token: 't', n: 1 }], a: { b: { secret: 's' } }, ok: 1 })));
  const e = await r.finish();
  assert.deepEqual(JSON.parse(e.request.body), { password: '****', users: [{ token: '****', n: 1 }], a: { b: { secret: '****' } }, ok: 1 });
});

test('truncation and base64', async () => {
  const c = mk();
  const r = c.startHttp({ method: 'POST', path: '/x', headers: { 'content-type': 'text/plain' } });
  r.setRequestBody('hello ');
  r.setRequestBody('world, long');
  r.setResponse(200, { 'content-type': 'application/octet-stream' });
  r.addResponseChunk(Buffer.from([1, 2, 3]));
  const e = await r.finish();
  assert.equal(e.request.body, 'hello worl');
  assert.equal(e.request.truncated, true);
  assert.equal(e.request.bodySize, 17);
  assert.equal(e.response.encoding, 'base64');
  assert.equal(e.response.body, Buffer.from([1, 2, 3]).toString('base64'));
  assert.equal(e.response.truncated, false);
});

test('trace propagation', async () => {
  const c = mk();
  assert.equal(c.traceId({ 'X-Air-Trace-Id': 'T1' }), 'T1');
  assert.ok(c.traceId({}).length > 20);
  const e = await c.startHttp({ headers: { 'x-air-trace-id': 'T1', 'x-air-span-id': 'P1' } }).finish();
  assert.equal(e.traceId, 'T1');
  assert.equal(e.parentSpanId, 'P1');
  assert.ok(e.spanId && e.spanId !== 'P1');
  assert.equal(e.planRevision, 3);
  const e2 = await c.startHttp({ headers: {} }).finish();
  assert.equal('parentSpanId' in e2, false);
});

test('peer mapping', () => {
  const c = mk();
  assert.equal(c.peerOf('10.0.0.5'), 'driver');
  assert.equal(c.peerOf('::ffff:10.0.0.6'), 'orders');
  assert.equal(c.peerOf('::ffff:10.0.0.1'), 'host');
  assert.equal(c.peerOf('1.2.3.4'), 'unknown');
  assert.equal(c.peerOf(undefined), 'unknown');
});

test('validation timeout and result', async () => {
  const c = mk();
  const r = c.startHttp({});
  r.setValidation(Promise.resolve([{ ok: true }]));
  assert.deepEqual((await r.finish()).validation, [{ ok: true }]);
  const r2 = c.startHttp({});
  r2.setValidation(new Promise(() => {}));
  const t = Date.now();
  const e = await r2.finish();
  assert.ok(Date.now() - t >= 1900);
  assert.deepEqual(e.validation, [{ skipped: true, reason: 'timeout' }]);
});

test('tcp open/closed phases', () => {
  const c = mk();
  const t = c.tcpOpen({ peer: { from: 'driver', to: 'svc' } });
  const o = t.opened();
  assert.equal(o.phase, 'open');
  assert.equal(o.kind, 'tcp');
  const closed = t.close('end', { bytesIn: 5, bytesOut: 7 });
  assert.equal(closed.phase, 'closed');
  assert.equal(closed._id, o._id);
  assert.equal(closed.tcp.bytesIn, 5);
  assert.equal(closed.tcp.closeReason, 'end');
  assert.ok(closed.endTs);
});
