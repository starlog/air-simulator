// DNS stub (§X12, AC-P1-4): names from plan.system.dnsStub.names, NXDOMAIN + one dns event otherwise.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import { Resolver } from 'node:dns/promises';
import { statusClass } from '@airsim/shared/events';
import {
  startDnsStub,
  parseQuery,
  encodeResponse,
  encodeName,
  answerQuery,
  namesOf,
  RCODE,
  TYPE_A,
  TYPE_AAAA,
  DNS_TTL,
} from '../src/dns.js';
import { loadProxyConfig } from '../src/config.js';
import { startDnsIfEnabled, liveRef } from '../src/main.js';
import { createMetrics } from '../src/metrics.js';

const CFG = { runId: 'r1', serviceId: 'store-api' };

function planWith(names, revision = 1) {
  return { revision, system: { dnsStub: { names } } };
}

function resolverFor(port) {
  const r = new Resolver({ timeout: 1000, tries: 1 });
  r.setServers([`127.0.0.1:${port}`]);
  return r;
}

function makeIngest() {
  const events = [];
  return { events, enqueue: (e) => { events.push(e); return true; } };
}

function rawQuery(name, type, { id = 0x1234, flags = 0x0100 } = {}) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id, 0);
  header.writeUInt16BE(flags, 2);
  header.writeUInt16BE(1, 4);
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(type, 0);
  tail.writeUInt16BE(1, 2);
  return Buffer.concat([header, encodeName(name), tail]);
}

function sendRaw(port, msg) {
  return new Promise((resolve, reject) => {
    const s = dgram.createSocket('udp4');
    const t = setTimeout(() => { s.close(); reject(new Error('timeout')); }, 1000);
    s.once('message', (m) => { clearTimeout(t); s.close(); resolve(m); });
    s.send(msg, port, '127.0.0.1');
  });
}

describe('wire format', () => {
  test('parse + encode A answer with TTL 5, question echoed verbatim', () => {
    const q = parseQuery(rawQuery('LeDger', TYPE_A));
    assert.equal(q.id, 0x1234);
    assert.equal(q.question.name, 'ledger'); // encodeName normalizes
    const res = answerQuery(q, new Map([['ledger', '10.1.2.3']]));
    assert.equal(res.rcode, RCODE.NOERROR);
    const buf = encodeResponse(q, res);
    assert.equal(buf.readUInt16BE(0), 0x1234);
    const flags = buf.readUInt16BE(2);
    assert.ok(flags & 0x8000, 'QR set');
    assert.ok(flags & 0x0100, 'RD copied');
    assert.equal(flags & 0x0f, 0);
    assert.equal(buf.readUInt16BE(6), 1); // ancount
    const ttlOff = 12 + q.question.raw.length + 6;
    assert.equal(buf.readUInt32BE(ttlOff), DNS_TTL);
    assert.deepEqual([...buf.subarray(buf.length - 4)], [10, 1, 2, 3]);
  });

  test('unknown name -> NXDOMAIN, non-query opcode -> NOTIMP, no question -> FORMERR', () => {
    const q = parseQuery(rawQuery('example.com', TYPE_A));
    assert.equal(answerQuery(q, new Map()).rcode, RCODE.NXDOMAIN);
    const notify = parseQuery(rawQuery('x', TYPE_A, { flags: 4 << 11 }));
    assert.equal(answerQuery(notify, new Map()).rcode, RCODE.NOTIMP);
    const empty = Buffer.alloc(12);
    const e = parseQuery(empty);
    assert.equal(e.question, null);
    const r = encodeResponse(e, answerQuery(e, new Map()));
    assert.equal(r.readUInt16BE(2) & 0x0f, RCODE.FORMERR);
    assert.throws(() => parseQuery(Buffer.alloc(3)));
  });

  test('namesOf normalizes keys and drops invalid IPs', () => {
    const m = namesOf(planWith({ 'Ledger.': '10.0.0.1', bad: 'nope' }));
    assert.equal(m.get('ledger'), '10.0.0.1');
    assert.equal(m.has('bad'), false);
    assert.equal(namesOf(null).size, 0);
  });
});

describe('stub over UDP (node:dns Resolver)', () => {
  const state = { plan: planWith({ ledger: '10.9.0.5', 'store-api': '10.9.0.5' }, 1) };
  const ingest = makeIngest();
  const metrics = createMetrics();
  let stub;
  let resolver;

  before(async () => {
    stub = await startDnsStub(
      { cfg: CFG, plan: liveRef(() => state.plan), ingest, metrics },
      { host: '127.0.0.1', port: 0, dedupeMs: 0 },
    );
    resolver = resolverFor(stub.port);
  });
  after(async () => {
    await stub?.close();
  });

  test('known name -> svc IP with TTL 5 (also FQDN form, case-insensitive)', async () => {
    assert.deepEqual(await resolver.resolve4('ledger'), ['10.9.0.5']);
    assert.deepEqual(await resolver.resolve4('ledger.'), ['10.9.0.5']);
    assert.deepEqual(await resolver.resolve4('LEDGER'), ['10.9.0.5']);
    const withTtl = await resolver.resolve4('store-api', { ttl: true });
    assert.deepEqual(withTtl, [{ address: '10.9.0.5', ttl: 5 }]);
    assert.equal(ingest.events.length, 0, 'known names do not emit events');
  });

  test('unknown name -> NXDOMAIN and exactly one dns egress-blocked event', async () => {
    const before = ingest.events.length;
    await assert.rejects(resolver.resolve4('example.com'), (err) => err.code === 'ENOTFOUND');
    assert.equal(ingest.events.length, before + 1);
    const ev = ingest.events.at(-1);
    assert.equal(ev.kind, 'dns');
    assert.equal(ev.direction, 'egress');
    assert.equal(ev.decision, 'reject');
    assert.deepEqual(ev.peer, { from: 'store-api', to: 'example.com' });
    assert.equal(ev.error.code, 'egress-blocked');
    assert.equal(ev.runId, 'r1');
    assert.equal(ev.serviceId, 'store-api');
    assert.equal(ev.planRevision, 1);
    assert.ok(ev._id);
    assert.equal(statusClass(ev), 'blocked');
    const c = metrics.snapshot().counters.find((x) => x.key.peer.to === 'example.com');
    assert.equal(c.count, 1);
    assert.equal(c.key.statusClass, 'blocked');
  });

  test('AAAA: known name -> empty NOERROR (ENODATA), unknown -> NXDOMAIN + event', async () => {
    const before = ingest.events.length;
    await assert.rejects(resolver.resolve6('ledger'), (err) => err.code === 'ENODATA');
    assert.equal(ingest.events.length, before);
    await assert.rejects(resolver.resolve6('evil.example'), (err) => err.code === 'ENOTFOUND');
    assert.equal(ingest.events.length, before + 1);
    assert.equal(ingest.events.at(-1).dns.type, 'AAAA');
    // other record types for a known name: empty NOERROR as well
    await assert.rejects(resolver.resolveTxt('ledger'), (err) => err.code === 'ENODATA');
  });

  test('plan update is picked up without restart', async () => {
    await assert.rejects(resolver.resolve4('billing'), (err) => err.code === 'ENOTFOUND');
    state.plan = planWith({ ledger: '10.9.0.7', billing: '10.9.0.7' }, 2);
    assert.deepEqual(await resolver.resolve4('billing'), ['10.9.0.7']);
    assert.deepEqual(await resolver.resolve4('ledger'), ['10.9.0.7']);
    state.plan = planWith({}, 3);
    await assert.rejects(resolver.resolve4('ledger'), (err) => err.code === 'ENOTFOUND');
    assert.equal(ingest.events.at(-1).planRevision, 3);
  });

  test('raw query keeps id and question case (0x20)', async () => {
    const q = rawQuery('ledger', TYPE_A, { id: 0xbeef });
    // flip case in the question bytes
    q[13] = 'L'.charCodeAt(0);
    state.plan = planWith({ ledger: '10.9.0.8' }, 4);
    const res = await sendRaw(stub.port, q);
    assert.equal(res.readUInt16BE(0), 0xbeef);
    assert.equal(res.subarray(12, 12 + 8).toString('latin1').slice(1, 7), 'Ledger');
    assert.deepEqual([...res.subarray(res.length - 4)], [10, 9, 0, 8]);
  });
});

test('repeated unknown lookups inside the dedupe window produce one event', async () => {
  const ingest = makeIngest();
  const stub = await startDnsStub(
    { cfg: CFG, plan: () => planWith({}), ingest },
    { host: '127.0.0.1', port: 0, dedupeMs: 60000 },
  );
  try {
    const r = resolverFor(stub.port);
    await assert.rejects(r.resolve4('example.com'));
    await assert.rejects(r.resolve6('example.com'));
    await assert.rejects(r.resolve4('example.com'));
    assert.equal(ingest.events.length, 1);
    await assert.rejects(r.resolve4('other.example'));
    assert.equal(ingest.events.length, 2);
  } finally {
    await stub.close();
  }
});

describe('config + main wiring', () => {
  const base = {
    AIRSIM_RUN_ID: 'r1',
    AIRSIM_SERVICE_ID: 'store-api',
    AIRSIM_TOKEN: 't',
    AIRSIM_INGEST_URL: 'http://host.docker.internal:4310',
    AIRSIM_SUBNETS: JSON.stringify({ ctl: '10.0.0.0/26', sim: '10.0.0.64/26', svc: '10.0.0.128/26' }),
  };

  test('AIRSIM_DNS_STUB / AIRSIM_DNS_PORT', () => {
    const off = loadProxyConfig(base);
    assert.equal(off.dnsStub, false);
    assert.equal(off.dnsPort, 53);
    const on = loadProxyConfig({ ...base, AIRSIM_DNS_STUB: '1', AIRSIM_DNS_PORT: '5353' });
    assert.equal(on.dnsStub, true);
    assert.equal(on.dnsPort, 5353);
    assert.equal(loadProxyConfig({ ...base, AIRSIM_DNS_STUB: '0' }).dnsStub, false);
    assert.throws(() => loadProxyConfig({ ...base, AIRSIM_DNS_PORT: '70000' }), /AIRSIM_DNS_PORT/);
    // spool settings are untouched
    assert.equal(on.spoolDir, null);
    assert.equal(on.spoolMaxBytes, 209715200);
  });

  test('startDnsIfEnabled: disabled -> null; enabled binds ips.svc and serves the live plan', async () => {
    assert.equal(await startDnsIfEnabled({ ...CFG, dnsStub: false }, {}), null);
    const logs = [];
    const state = { plan: planWith({ ledger: '10.1.1.1' }) };
    const stub = await startDnsIfEnabled(
      { ...CFG, dnsStub: true, dnsPort: 0 },
      { ips: { svc: '127.0.0.1' }, plan: liveRef(() => state.plan), ingest: makeIngest() },
      (m) => logs.push(m),
    );
    assert.ok(stub);
    try {
      assert.deepEqual(await resolverFor(stub.port).resolve4('ledger'), ['10.1.1.1']);
      assert.ok(logs.some((m) => m.startsWith('dns-stub listening 127.0.0.1:')));
    } finally {
      await stub.close();
    }
  });

  test('startDnsIfEnabled: bind failure or missing svc IP is logged, never thrown', async () => {
    const logs = [];
    const log = (m) => logs.push(m);
    assert.equal(await startDnsIfEnabled({ ...CFG, dnsStub: true, dnsPort: 0 }, { ips: {} }, log), null);
    assert.match(logs.at(-1), /dns-stub-unavailable: no svc interface/);
    // 192.0.2.1 (TEST-NET-1) is not a local address -> EADDRNOTAVAIL
    assert.equal(await startDnsIfEnabled({ ...CFG, dnsStub: true, dnsPort: 0 }, { ips: { svc: '192.0.2.1' } }, log), null);
    assert.match(logs.at(-1), /dns-stub-unavailable: bind 192\.0\.2\.1:0\/udp/);
  });
});
