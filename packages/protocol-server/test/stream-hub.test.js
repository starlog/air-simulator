import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHub } from '../server/stream/hub.js';

function fakeRes() {
  const handlers = {};
  return {
    chunks: [],
    ended: false,
    write(s) { this.chunks.push(s); return true; },
    end() { this.ended = true; },
    on(ev, fn) { handlers[ev] = fn; },
    emit(ev) { handlers[ev]?.(); },
  };
}

test('publish writes SSE frames to run subscribers only', () => {
  const hub = createHub();
  const a = fakeRes();
  const b = fakeRes();
  hub.subscribe('r1', a);
  hub.subscribe('r2', b);
  hub.publish('r1', 'run.status', { status: 'running' });
  assert.deepEqual(a.chunks, ['event: run.status\ndata: {"status":"running"}\n\n']);
  assert.deepEqual(b.chunks, []);
  hub.close();
});

test('publishGlobal reaches only wildcard subscribers', () => {
  const hub = createHub();
  const a = fakeRes();
  const all = fakeRes();
  hub.subscribe('r1', a);
  hub.subscribe('*', all);
  hub.publishGlobal('run.status', { id: 'r1' });
  assert.equal(a.chunks.length, 0);
  assert.equal(all.chunks.length, 1);
  hub.close();
});

test('close event unsubscribes', () => {
  const hub = createHub();
  const a = fakeRes();
  hub.subscribe('r1', a);
  assert.equal(hub.subscriberCount('r1'), 1);
  a.emit('close');
  assert.equal(hub.subscriberCount(), 0);
  hub.publish('r1', 'alert', {});
  assert.equal(a.chunks.length, 0);
});

test('returned function unsubscribes', () => {
  const hub = createHub();
  const a = fakeRes();
  const off = hub.subscribe('r1', a);
  off();
  hub.publish('r1', 'alert', {});
  assert.equal(a.chunks.length, 0);
});

test('keep-alive comments are sent and timer is cleared on unsubscribe', async () => {
  const hub = createHub({ keepAliveMs: 10 });
  const a = fakeRes();
  hub.subscribe('r1', a);
  await new Promise((r) => setTimeout(r, 45));
  assert.ok(a.chunks.some((c) => c.startsWith(': keep-alive')));
  a.emit('close');
  const n = a.chunks.length;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(a.chunks.length, n);
});

test('failing write drops the subscriber', () => {
  const hub = createHub();
  const a = fakeRes();
  a.write = () => { throw new Error('broken'); };
  hub.subscribe('r1', a);
  hub.publish('r1', 'alert', {});
  assert.equal(hub.subscriberCount(), 0);
});
