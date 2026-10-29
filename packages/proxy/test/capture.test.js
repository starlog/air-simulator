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

test('JSONPath masking holds for truncated and malformed JSON bodies', async () => {
  const redact = plan.capture.redact;
  const body = JSON.stringify({
    users: [{ token: 'Zt1-AAAA', n: 1 }, { token: 'Zt2-BBBB', n: 2 }],
    a: { b: { secret: 'Zs3-CCCC' } },
    password: 'Zp4-DDDDDDDDDDDDDDDDDDDDDD',
    tail: 'x'.repeat(50),
  });
  const run = async (maxBodyBytes, text, ct = 'application/json') => {
    const c = mk({ ...plan, capture: { maxBodyBytes, redact } });
    const r = c.startHttp({ method: 'POST', path: '/x', headers: { 'content-type': ct } });
    r.setRequestBody(Buffer.from(text));
    return (await r.finish()).request;
  };
  // Cut at every byte: no secret (or a prefix of one longer than 2 chars) may survive.
  for (let cut = 1; cut < body.length; cut++) {
    const req = await run(cut, body);
    assert.equal(req.truncated, true);
    assert.equal(req.bodySize, body.length);
    for (const secret of ['Zt1-AAAA', 'Zt2-BBBB', 'Zs3-CCCC', 'Zp4-DDDDDDDDDDDDDDDDDDDDDD']) {
      for (let k = 3; k <= secret.length; k++) {
        assert.equal(req.body.includes(secret.slice(0, k)), false, `cut ${cut} leaked ${secret.slice(0, k)}: ${req.body}`);
      }
    }
  }
  // A cut inside the password value keeps the readable prefix and masks the value.
  const mid = body.indexOf('Zp4-') + 6;
  const partial = await run(mid, body);
  assert.equal(
    partial.body,
    '{"users":[{"token":"****","n":1},{"token":"****","n":2}],"a":{"b":{"secret":"****"}},"password":"****"',
  );
  // Not JSON at all: the body is dropped rather than stored unredacted.
  const bad = await run(1000, '{"password": oops Zp5-EEEE}');
  assert.equal(bad.body.includes('Zp5-EEEE'), false);
  assert.match(bad.body, /omitted/);
});

test('decisionReason summarizes plan causes when the matcher gives no reason', async () => {
  const c = mk();
  const r = c.startHttp({ method: 'GET', path: '/v2/products/p-1', headers: {} });
  r.setDecision({
    decision: 'simulate', decidedBy: 'classification', classification: 'changed',
    operation: { key: 'GET /products/{productId}', causes: [{ section: 'models', location: 'Product.price', detail: 'type number → Money' }] },
  });
  assert.equal((await r.finish()).decisionReason, 'models › Product.price: type number → Money');
  const r2 = c.startHttp({});
  r2.setDecision({ decision: 'reject', reason: 'method-not-allowed', operation: { key: 'x', causes: [{ location: 'y' }] } });
  assert.equal((await r2.finish()).decisionReason, 'method-not-allowed');
});

test('decisionReason summary is capped for operations with many causes', async () => {
  const c = mk();
  const r = c.startHttp({});
  const causes = Array.from({ length: 12 }, (_, i) => ({ section: 'Models', location: `M.f${i}`, detail: 'x'.repeat(200) }));
  r.setDecision({ decision: 'simulate', operation: { key: 'GET /x', causes } });
  const reason = (await r.finish()).decisionReason;
  assert.ok(reason.length < 340, reason.length);
  assert.match(reason, /^Models › M\.f0: /);
  assert.match(reason, /\(\+9 more\)$/);
});

test('decisionReason lists breaking, server-impacting causes first', async () => {
  const c = mk();
  const r = c.startHttp({});
  r.setDecision({ decision: 'simulate', operation: { key: 'GET /products/{productId}', causes: [
    { section: 'Models', location: 'Product.compareAtPrice', detail: 'optional', breaking: false, serverImpact: false },
    { section: 'Models', location: 'Product.status', detail: 'required', breaking: false, serverImpact: true },
    { section: 'Models', location: 'Product.updatedAt', detail: 'optional', breaking: false, serverImpact: false },
    { section: 'Models', location: 'Product.currency', detail: 'removed', breaking: true, serverImpact: false },
    { section: 'Models', location: 'Product.price', detail: 'type: number → Money', breaking: true, serverImpact: true },
  ] } });
  const reason = (await r.finish()).decisionReason;
  assert.match(reason, /^Models › Product\.price: type: number → Money; Models › Product\.currency/);
  assert.match(reason, /\(\+2 more\)$/);
});
