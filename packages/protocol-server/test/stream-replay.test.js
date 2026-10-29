import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHub } from '../server/stream/hub.js';

function fakeRes() {
  return { chunks: [], write(s) { this.chunks.push(s); return true; }, end() {}, on() {} };
}

test('frames carry id <runId>:<seq>', () => {
  const hub = createHub();
  const a = fakeRes();
  hub.subscribe('r1', a, {});
  hub.publish('r1', 'alert', { n: 1 });
  hub.publish('r1', 'alert', { n: 2 });
  assert.equal(a.chunks[0], 'id: r1:1\nevent: alert\ndata: {"n":1}\n\n');
  assert.ok(a.chunks[1].startsWith('id: r1:2\n'));
  hub.close();
});

test('reconnect replays newer frames within 60 s, nothing older', () => {
  let t = 1000;
  const hub = createHub({ now: () => t });
  hub.publish('r1', 'alert', { n: 1 });
  t += 30000;
  hub.publish('r1', 'alert', { n: 2 });
  t += 31000; // n=1 is now 61 s old
  hub.publish('r1', 'alert', { n: 3 });
  const a = fakeRes();
  hub.subscribe('r1', a, { lastEventId: 'r1:0' });
  assert.equal(a.chunks.length, 2);
  assert.ok(a.chunks[0].includes('"n":2'));
  assert.ok(a.chunks[1].includes('"n":3'));
  const b = fakeRes();
  hub.subscribe('r1', b, { lastEventId: 'r1:2' });
  assert.equal(b.chunks.length, 1);
  assert.ok(b.chunks[0].startsWith('id: r1:3\n'));
  // live frames continue after replay
  hub.publish('r1', 'alert', { n: 4 });
  assert.ok(b.chunks[1].startsWith('id: r1:4\n'));
  hub.close();
});

test('replay is isolated per run', () => {
  const hub = createHub();
  hub.publish('r1', 'alert', { n: 1 });
  hub.publish('r2', 'alert', { n: 2 });
  const a = fakeRes();
  hub.subscribe('r2', a, { lastEventId: 'r2:0' });
  assert.equal(a.chunks.length, 1);
  assert.ok(a.chunks[0].includes('"n":2'));
  const b = fakeRes();
  hub.subscribe('r2', b, { lastEventId: 'r1:0' }); // foreign id: no replay
  assert.equal(b.chunks.length, 0);
  hub.close();
});
