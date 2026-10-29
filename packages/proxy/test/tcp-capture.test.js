// TCP payload capture (docs/m3-contracts.md §X11, AC-P1-18).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startTcpRelay } from '../src/tcp.js';
import { createCapture } from '../src/capture.js';

const listenOn = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timeout waiting for condition');
};

const dirs = [];
const cleanups = [];
after(async () => {
  for (const c of cleanups) await c().catch(() => {});
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

/** Starts echo target + relay (ingress tcp listener on 127.0.0.1) + fake ingest. */
async function setup(capture) {
  const echo = net.createServer((c) => c.pipe(c));
  // The ingress relay dials target:<listener port>, so the echo Target listens on [::1]:P while the relay binds 127.0.0.1:P.
  await new Promise((r) => echo.listen(0, '::1', r));
  const relayPort = echo.address().port;
  const bodyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'airsim-tcpcap-'));
  dirs.push(bodyDir);
  const plan = { ingress: [{ port: relayPort, mode: 'tcp', ...(capture ? { capture } : {}) }], egress: [] };
  const events = [];
  const uploads = [];
  const ingest = {
    enqueue(e) {
      events.push(e);
      const bodies = e[Symbol.for('airsim.fullBodies')];
      if (bodies) {
        for (const d of bodies) {
          uploads.push({ eventId: e._id, part: d.part, chunks: d.chunks, sha256: d.sha256, size: d.size, bytes: fs.readFileSync(d.file) });
        }
      }
    },
  };
  const relay = await startTcpRelay({
    cfg: { serviceId: 'svc' },
    ips: {},
    plan,
    capture: createCapture(plan, { serviceId: 'svc', runId: 'r1', bodyDir }),
    ingest,
    targetHost: '::1',
    bindHosts: { ingress: ['127.0.0.1'] },
  });
  cleanups.push(async () => { await relay.close(); await new Promise((r) => echo.close(r)); });
  return { relay, events, uploads, port: relay.listeners[0].port };
}

async function roundtrip(port, writes) {
  const c = net.connect(port, '127.0.0.1');
  const got = [];
  c.on('data', (d) => got.push(d));
  let total = 0;
  for (const w of writes) {
    c.write(w);
    total += w.length;
    await until(() => Buffer.concat(got).length >= total);
  }
  c.end();
  await new Promise((r) => c.once('close', r));
  return Buffer.concat(got);
}

test('payload capture: bytes and chunk list match, parts tcp-in/tcp-out', async () => {
  const { events, uploads, port } = await setup({ payload: true, maxBytesPerDirection: 1024 });
  const writes = [Buffer.from('hello '), Buffer.from('tcp world'), Buffer.alloc(10, 7)];
  const all = Buffer.concat(writes);
  await roundtrip(port, writes);
  await until(() => events.some((e) => e.phase === 'closed'));
  const closed = events.find((e) => e.phase === 'closed');
  assert.deepEqual(closed.tcp.payload, {
    truncated: false,
    in: { pending: true, size: all.length },
    out: { pending: true, size: all.length },
  });
  const tin = uploads.find((u) => u.part === 'tcp-in');
  const tout = uploads.find((u) => u.part === 'tcp-out');
  assert.equal(tin.eventId, closed._id);
  assert.deepEqual(tin.bytes, all);
  assert.deepEqual(tout.bytes, all);
  assert.equal(tin.size, all.length);
  let offset = 0;
  for (const ch of tin.chunks) {
    assert.equal(ch.offset, offset);
    assert.ok(!Number.isNaN(Date.parse(ch.ts)));
    offset += ch.length;
  }
  assert.equal(offset, all.length);
  assert.ok(tin.chunks.length >= 1);
  assert.equal(offset, tout.chunks.reduce((n, c) => n + c.length, 0));
  // the open event carries no payload
  assert.equal(events.find((e) => e.phase === 'open').tcp.payload, undefined);
});

test('payload capture: truncation at maxBytesPerDirection sets truncated, counts stay full', async () => {
  const { events, uploads, port } = await setup({ payload: true, maxBytesPerDirection: 10 });
  const data = Buffer.from('0123456789abcdefghij');
  await roundtrip(port, [data]);
  await until(() => events.some((e) => e.phase === 'closed'));
  const closed = events.find((e) => e.phase === 'closed');
  assert.equal(closed.tcp.payload.truncated, true);
  assert.equal(closed.tcp.payload.in.size, 10);
  assert.equal(closed.tcp.bytesIn, 20);
  assert.equal(closed.tcp.bytesOut, 20);
  const tin = uploads.find((u) => u.part === 'tcp-in');
  assert.equal(tin.bytes.toString(), '0123456789');
  assert.equal(tin.chunks.reduce((n, c) => n + c.length, 0), 10);
});

test('payload capture is off by default (no payload, no uploads)', async () => {
  for (const capture of [undefined, { payload: false, maxBytesPerDirection: 100 }]) {
    const { events, uploads, port } = await setup(capture);
    await roundtrip(port, [Buffer.from('plain')]);
    await until(() => events.some((e) => e.phase === 'closed'));
    const closed = events.find((e) => e.phase === 'closed');
    assert.equal(closed.tcp.payload, undefined);
    assert.equal(closed.tcp.bytesIn, 5);
    assert.equal(uploads.length, 0);
  }
});
