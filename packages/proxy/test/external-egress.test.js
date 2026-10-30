// M4 §X8 external egress: local HTTP / HTTPS servers on 127.0.0.1 play the "external" hosts (names resolved by an
// injected resolver, never node:dns or the network). The proxy's external listeners bind the same port numbers on a
// second loopback address (the "svc IP"): allowed HTTP is relayed per request and recorded as an http egress event,
// allowed TLS is relayed L4 by SNI (tcp event with tls.sni), not-allowed names are closed with egress-blocked,
// private addresses are refused without allowPrivate, and the DNS stub answers allowed (wildcard) names.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { Resolver } from 'node:dns/promises';
import { createRunTls } from '../../protocol-server/server/tls/index.js';
import { createCapture } from '../src/capture.js';
import {
  startExternalEgress,
  externalEgressOf,
  externalPortsOf,
  findAllowed,
  hostMatches,
  isPrivateAddress,
  resolveExternal,
  EGRESS_BLOCKED,
  EGRESS_PRIVATE_BLOCKED,
} from '../src/external.js';
import { answerQuery, parseQuery, encodeName, startDnsStub, lookupName, RCODE, TYPE_A, TYPE_AAAA } from '../src/dns.js';
import { loadProxyConfig } from '../src/config.js';
import { hasExternalEgress } from '../src/main.js';

const SERVICE = 'store-web';
const RUN = 'run-ext';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let runTls;
let caPem;
let extHttp; // "external" plain HTTP server (127.0.0.1)
let extHttps; // "external" HTTPS server (127.0.0.1), leaf for api.example.test, *.wild.example.test, ...
const seenHttp = [];
const seenHttps = [];
let P_HTTP;
let P_TLS;
let proxyHost; // the proxy "svc IP": ::1 (or 127.0.0.2 when IPv6 loopback is unavailable)
let ext;
let currentPlan;
const cfg = { serviceId: SERVICE, runId: RUN };
const lookups = [];
const ingest = { events: [], enqueue(e) { this.events.push(e); return true; } };
const metrics = { recorded: [], record(e) { this.recorded.push(e); return true; } };

function planWith({ allowPrivate }) {
  return {
    revision: 1,
    serviceId: SERVICE,
    egress: [],
    capture: {},
    system: {
      externalEgress: {
        allow: [
          { host: 'api.example.test', ports: [P_HTTP, P_TLS] },
          { host: '*.wild.example.test', ports: [P_TLS] },
          { host: 'private.example.test', ports: [P_HTTP, P_TLS] },
        ],
        allowPrivate,
      },
    },
  };
}

function listen(server, host = '127.0.0.1', port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host, port }, () => {
      server.removeListener('error', reject);
      resolve(server.address().port);
    });
  });
}

async function bindable(host, port) {
  const s = net.createServer();
  try {
    await listen(s, host, port);
    await new Promise((r) => s.close(r));
    return true;
  } catch {
    return false;
  }
}

function answer(list, proto) {
  return (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      list.push({ host: req.headers.host, sni: req.socket.servername || null, path: req.url, method: req.method, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ external: true, proto, host: req.headers.host, path: req.url, echo: body }));
    });
  };
}

/** Plain HTTP request to the proxy's external listener with an explicit Host header. */
function httpCall({ host, path = '/', method = 'GET', body, agent }) {
  return new Promise((resolve) => {
    const req = http.request(
      { host: proxyHost, port: P_HTTP, method, path, agent: agent ?? false, headers: { host, ...(body ? { 'content-type': 'application/json' } : {}) } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', (err) => resolve({ error: err.code || err.message }));
    req.end(body);
  });
}

/** HTTPS request through the proxy's external listener with `servername` as SNI (certificate verified). */
function httpsCall(servername, path = '/') {
  return new Promise((resolve) => {
    const req = https.request(
      { host: proxyHost, port: P_TLS, servername, path, ca: caPem, agent: false, headers: { host: `${servername}:${P_TLS}` } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      },
    );
    req.on('error', (err) => resolve({ error: err.code || err.message }));
    req.end();
  });
}

/** Raw TLS handshake attempt with a given SNI: resolves 'secure' or the error code. */
function tlsAttempt(servername) {
  return new Promise((resolve) => {
    const s = tls.connect({ host: proxyHost, port: P_TLS, servername, ca: caPem });
    s.once('secureConnect', () => {
      s.destroy();
      resolve('secure');
    });
    s.once('error', (err) => resolve(err.code || err.message));
    s.once('close', () => resolve('closed'));
  });
}

async function waitFor(pred, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const hit = ingest.events.find(pred);
    if (hit) return hit;
    if (Date.now() > end) return null;
    await sleep(20);
  }
}

before(async () => {
  runTls = createRunTls({ runId: RUN });
  caPem = runTls.ca.certPem;
  const leaf = runTls.issue(['api.example.test', '*.wild.example.test', 'private.example.test']);
  extHttp = http.createServer({ keepAlive: true }, answer(seenHttp, 'http'));
  extHttps = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, answer(seenHttps, 'https'));
  P_HTTP = await listen(extHttp);
  P_TLS = await listen(extHttps);
  proxyHost = (await bindable('::1', P_HTTP)) && (await bindable('::1', P_TLS)) ? '::1' : '127.0.0.2';
  currentPlan = planWith({ allowPrivate: true });
  ext = await startExternalEgress(
    {
      cfg,
      ips: { svc: proxyHost },
      plan: () => currentPlan,
      capture: createCapture(currentPlan, { serviceId: SERVICE, runId: RUN }),
      ingest,
      metrics,
    },
    {
      // Every "external" name lives on 127.0.0.1 (loopback = private: relayed only with allowPrivate).
      lookup: async (name) => {
        lookups.push(name);
        return [{ address: '127.0.0.1', family: 4 }];
      },
    },
  );
});

after(async () => {
  await ext?.close();
  await new Promise((r) => extHttp?.close(r) ?? r());
  extHttp?.closeAllConnections?.();
  await new Promise((r) => extHttps?.close(r) ?? r());
  runTls?.dispose();
});

describe('allow list helpers', () => {
  test('host matching: exact and *. wildcard (any depth, not the bare suffix)', () => {
    assert.equal(hostMatches('api.example.test', 'API.example.test.'), true);
    assert.equal(hostMatches('*.wild.example.test', 'a.wild.example.test'), true);
    assert.equal(hostMatches('*.wild.example.test', 'x.y.wild.example.test'), true);
    assert.equal(hostMatches('*.wild.example.test', 'wild.example.test'), false);
    assert.equal(hostMatches('*.wild.example.test', 'evilwild.example.test'), false);
    assert.equal(hostMatches('api.example.test', 'evil.example.org'), false);
  });

  test('externalEgressOf / findAllowed / externalPortsOf honour ports and skip peer egress ports', () => {
    const plan = {
      egress: [{ port: 8080, mode: 'http', destinations: [] }],
      system: { externalEgress: { allow: [{ host: 'API.example.com', ports: [443, 8080] }, { host: '*.cdn.example.com' }], allowPrivate: false } },
    };
    const extCfg = externalEgressOf(plan);
    assert.deepEqual(extCfg, {
      allow: [{ host: 'api.example.com', ports: [443, 8080] }, { host: '*.cdn.example.com', ports: [80, 443] }],
      allowPrivate: false,
    });
    assert.equal(findAllowed(extCfg.allow, 'api.example.com', 443)?.host, 'api.example.com');
    assert.equal(findAllowed(extCfg.allow, 'api.example.com', 80), null);
    assert.equal(findAllowed(extCfg.allow, 'img.cdn.example.com', 80)?.host, '*.cdn.example.com');
    assert.deepEqual(externalPortsOf(plan), [80, 443]);
    assert.equal(externalEgressOf({}), null);
    assert.deepEqual(externalPortsOf({}), []);
  });

  test('private / loopback / link-local addresses and the resolver choice', async () => {
    for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.1.1', '172.20.0.1', '192.168.65.254', '100.64.0.1', '::1', 'fe80::1', 'fd00::1', '::ffff:10.0.0.1', 'nope']) {
      assert.equal(isPrivateAddress(ip), true, ip);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111', '::ffff:1.1.1.1']) assert.equal(isPrivateAddress(ip), false, ip);
    const lookup = async () => [{ address: '10.0.0.7' }, { address: '93.184.216.34' }];
    assert.equal(await resolveExternal('mixed.example.com', { lookup }), '93.184.216.34');
    assert.equal(await resolveExternal('mixed.example.com', { lookup, allowPrivate: true }), '10.0.0.7');
    await assert.rejects(resolveExternal('hdi.example.com', { lookup: async () => ['192.168.65.254'] }), (err) =>
      err.code === EGRESS_PRIVATE_BLOCKED && err.address === '192.168.65.254');
    await assert.rejects(resolveExternal('gone.example.com', { lookup: async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); } }),
      (err) => err.code === 'resolve-failed');
  });

  test('wiring: config flag, main.js plan check, listeners report', () => {
    const base = {
      AIRSIM_RUN_ID: 'r1',
      AIRSIM_SERVICE_ID: 's',
      AIRSIM_TOKEN: 't',
      AIRSIM_INGEST_URL: 'http://127.0.0.1:1',
      AIRSIM_SUBNETS: JSON.stringify({ ctl: '10.0.0.0/26', sim: '10.0.0.64/26' }),
    };
    assert.equal(loadProxyConfig(base, { exists: () => false }).egressAllowPrivate, false);
    assert.equal(loadProxyConfig({ ...base, AIRSIM_EGRESS_ALLOW_PRIVATE: '1' }, { exists: () => false }).egressAllowPrivate, true);
    assert.equal(hasExternalEgress({ system: { externalEgress: { allow: [], allowPrivate: false } } }), true);
    assert.equal(hasExternalEgress({ system: { dnsStub: { names: {} } } }), false);
    assert.deepEqual(
      ext.listeners.map((l) => ({ ...l })).sort((a, b) => a.port - b.port),
      [P_HTTP, P_TLS].sort((a, b) => a - b).map((port) => ({ direction: 'egress', port, mode: 'external', ips: [proxyHost] })),
    );
  });
});

describe('relay', () => {
  test('allowed HTTP is relayed per request (keep-alive) and recorded as an external http egress event', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const host = `api.example.test:${P_HTTP}`;
      const a = await httpCall({ host, path: '/orders?x=1', method: 'POST', body: JSON.stringify({ item: 'pen' }), agent });
      const b = await httpCall({ host, path: '/second', agent });
      assert.equal(a.status, 200, JSON.stringify(a));
      assert.equal(b.status, 200, JSON.stringify(b));
      assert.equal(JSON.parse(a.text).host, host, 'the external server sees the original Host');
      assert.equal(JSON.parse(a.text).echo, '{"item":"pen"}');
      assert.ok(a.headers['x-air-trace-id']);
    } finally {
      agent.destroy();
    }
    const ev = await waitFor((e) => e.kind === 'http' && e.request?.path === '/orders');
    assert.ok(ev, 'http event recorded');
    assert.equal(ev.direction, 'egress');
    assert.equal(ev.serviceId, SERVICE);
    assert.deepEqual(ev.peer, { from: SERVICE, to: 'external:api.example.test' });
    assert.equal(ev.decision, 'passthrough');
    assert.equal(ev.response.status, 200);
    assert.equal(ev.request.method, 'POST');
    assert.equal(ev.request.query, 'x=1');
    assert.equal(ev.request.body, '{"item":"pen"}');
    assert.match(ev.response.body, /"external":true/);
    assert.equal(ev.error, undefined);
    assert.ok(await waitFor((e) => e.kind === 'http' && e.request?.path === '/second'), 'second keep-alive request recorded');
    assert.ok(metrics.recorded.includes(ev));
    assert.ok(lookups.includes('api.example.test'));
  });

  test('allowed TLS is relayed L4 by SNI (exact and wildcard), recorded as a tcp event with tls.sni', async () => {
    const r = await httpsCall('a.wild.example.test', '/wild');
    assert.equal(r.status, 200, JSON.stringify(r));
    assert.equal(JSON.parse(r.text).path, '/wild');
    assert.equal(seenHttps.at(-1).sni, 'a.wild.example.test', 'end-to-end TLS with the external server certificate');
    const r2 = await httpsCall('api.example.test', '/api');
    assert.equal(r2.status, 200, JSON.stringify(r2));

    const ev = await waitFor((e) => e.kind === 'tcp' && e.phase === 'closed' && e.tls?.sni === 'a.wild.example.test');
    assert.ok(ev, 'closed tcp event recorded');
    assert.equal(ev.direction, 'egress');
    assert.deepEqual(ev.peer, { from: SERVICE, to: 'external:a.wild.example.test' });
    assert.equal(ev.tls.mode, 'passthrough');
    assert.equal(ev.tls.version, 'TLSv1.3');
    assert.equal(ev.decision, 'passthrough');
    assert.equal(ev.error, undefined);
    assert.ok(ev.tcp.bytesIn > 0 && ev.tcp.bytesOut > 0);
    assert.ok(ingest.events.some((e) => e.kind === 'tcp' && e.phase === 'open' && e._id === ev._id), 'open event too');
    assert.ok(await waitFor((e) => e.kind === 'tcp' && e.phase === 'closed' && e.tls?.sni === 'api.example.test'));
  });

  test('not allowed host / SNI / port: closed with an egress-blocked event, nothing reaches the external servers', async () => {
    const httpBefore = seenHttp.length;
    const httpsBefore = seenHttps.length;
    const lookupsBefore = lookups.length;

    const h = await httpCall({ host: 'evil.example.org', path: '/spoof' });
    assert.ok(h.error, `connection closed (${JSON.stringify(h)})`);
    // allowed name, but not on this port (*.wild.example.test is TLS port only)
    const p = await httpCall({ host: `a.wild.example.test:${P_HTTP}`, path: '/wrong-port' });
    assert.ok(p.error, `connection closed (${JSON.stringify(p)})`);
    const t = await tlsAttempt('evil.example.org');
    assert.notEqual(t, 'secure');

    const hev = await waitFor((e) => e.kind === 'http' && e.request?.path === '/spoof');
    assert.ok(hev);
    assert.equal(hev.error.code, EGRESS_BLOCKED);
    assert.equal(hev.decision, 'reject');
    assert.equal(hev.decisionReason, EGRESS_BLOCKED);
    assert.equal(hev.peer.to, 'external:evil.example.org');
    assert.equal(hev.response.status, null);
    const pev = await waitFor((e) => e.kind === 'http' && e.request?.path === '/wrong-port');
    assert.equal(pev?.error?.code, EGRESS_BLOCKED);

    const tev = await waitFor((e) => e.kind === 'tcp' && e.tls?.sni === 'evil.example.org');
    assert.ok(tev);
    assert.equal(tev.phase, 'closed');
    assert.equal(tev.error.code, EGRESS_BLOCKED);
    assert.equal(tev.decision, 'reject');
    assert.equal(tev.peer.to, 'external:evil.example.org');
    assert.equal(tev.tcp.closeReason, EGRESS_BLOCKED);

    assert.equal(seenHttp.length, httpBefore);
    assert.equal(seenHttps.length, httpsBefore);
    assert.equal(lookups.length, lookupsBefore, 'refused names are never resolved');
  });

  test('private address refused without allowPrivate (HTTP 502, TLS closed); AIRSIM_EGRESS_ALLOW_PRIVATE allows it', async () => {
    const saved = currentPlan;
    currentPlan = planWith({ allowPrivate: false });
    try {
      const httpBefore = seenHttp.length;
      const h = await httpCall({ host: `private.example.test:${P_HTTP}`, path: '/private' });
      assert.equal(h.status, 502);
      assert.equal(JSON.parse(h.text).error, EGRESS_PRIVATE_BLOCKED);
      const t = await tlsAttempt('private.example.test');
      assert.notEqual(t, 'secure');
      assert.equal(seenHttp.length, httpBefore);

      const hev = await waitFor((e) => e.kind === 'http' && e.request?.path === '/private');
      assert.ok(hev);
      assert.equal(hev.error.code, EGRESS_PRIVATE_BLOCKED);
      assert.equal(hev.response.status, 502);
      assert.equal(hev.decision, 'reject');
      assert.equal(hev.peer.to, 'external:private.example.test');
      const tev = await waitFor((e) => e.kind === 'tcp' && e.tls?.sni === 'private.example.test');
      assert.ok(tev);
      assert.equal(tev.error.code, EGRESS_PRIVATE_BLOCKED);
      assert.match(tev.error.message, /127\.0\.0\.1/);

      // The proxy env flag (cfg.egressAllowPrivate) allows private addresses too.
      cfg.egressAllowPrivate = true;
      const ok = await httpCall({ host: `private.example.test:${P_HTTP}`, path: '/private-ok' });
      assert.equal(ok.status, 200, JSON.stringify(ok));
    } finally {
      cfg.egressAllowPrivate = false;
      currentPlan = saved;
    }
  });
});

describe('DNS stub wildcard names', () => {
  function rawQuery(name, type) {
    const header = Buffer.alloc(12);
    header.writeUInt16BE(0x4242, 0);
    header.writeUInt16BE(0x0100, 2);
    header.writeUInt16BE(1, 4);
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(type, 0);
    tail.writeUInt16BE(1, 2);
    return Buffer.concat([header, encodeName(name), tail]);
  }
  const names = new Map([['store-api', '10.9.0.66'], ['api.example.test', '10.9.0.66'], ['*.wild.example.test', '10.9.0.66']]);

  test('answerQuery: exact and wildcard names → svc IP, AAAA → NODATA, bare suffix / others → NXDOMAIN', () => {
    const a = answerQuery(parseQuery(rawQuery('B.Wild.Example.Test', TYPE_A)), names);
    assert.equal(a.rcode, RCODE.NOERROR);
    assert.deepEqual(a.answers.map((x) => x.address), ['10.9.0.66']);
    assert.equal(answerQuery(parseQuery(rawQuery('x.y.wild.example.test', TYPE_A)), names).answers[0]?.address, '10.9.0.66');
    assert.equal(answerQuery(parseQuery(rawQuery('api.example.test', TYPE_A)), names).answers[0]?.address, '10.9.0.66');
    const aaaa = answerQuery(parseQuery(rawQuery('c.wild.example.test', TYPE_AAAA)), names);
    assert.equal(aaaa.rcode, RCODE.NOERROR);
    assert.equal(aaaa.answers.length, 0);
    assert.equal(answerQuery(parseQuery(rawQuery('wild.example.test', TYPE_A)), names).rcode, RCODE.NXDOMAIN);
    assert.equal(answerQuery(parseQuery(rawQuery('evil.example.org', TYPE_A)), names).rcode, RCODE.NXDOMAIN);
    assert.equal(lookupName(names, 'store-api'), '10.9.0.66');
    assert.equal(lookupName(names, 'example.test'), undefined);
  });

  test('stub over UDP resolves wildcard names, blocks the rest', async () => {
    const events = [];
    const stub = await startDnsStub(
      { cfg: { runId: RUN, serviceId: SERVICE }, plan: { revision: 1, system: { dnsStub: { names: Object.fromEntries(names) } } }, ingest: { enqueue: (e) => events.push(e) } },
      { host: '127.0.0.1', port: 0, dedupeMs: 0 },
    );
    try {
      const r = new Resolver({ timeout: 1000, tries: 1 });
      r.setServers([`127.0.0.1:${stub.port}`]);
      assert.deepEqual(await r.resolve4('img.wild.example.test'), ['10.9.0.66']);
      await assert.rejects(r.resolve4('not-allowed.example.org'), (err) => err.code === 'ENOTFOUND');
      assert.equal(events.length, 1);
      assert.equal(events[0].error.code, EGRESS_BLOCKED);
    } finally {
      await stub.close();
    }
  });
});
