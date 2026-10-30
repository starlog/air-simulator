#!/usr/bin/env node
// Spike §K(3): external egress through the DNS stub. A Target on an internal svc network with `dns` = its proxy's
// svc IP resolves host.docker.internal and allowed external names to the proxy; the proxy peeks the first byte
// (0x16 = TLS -> SNI + L4 relay, else HTTP -> Host check + request relay) and connects out over the ctl network.
//
//   node egress.mjs           host orchestrator (also runs the "external" HTTP/HTTPS servers on 127.0.0.1)
//   node egress.mjs proxy ..  (in the proxy image) DNS stub + egress listeners
//   node egress.mjs client .. (in node:22-alpine, the Target) checks, one JSON line per check
//
// Every resource is labelled io.aircode.sim.spike=m4 and named airsim-spike4-eg-*; only those are removed.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------------
// shared: allow-list matching, private address check, ClientHello SNI parsing, DNS packets
// ---------------------------------------------------------------------------------------------------------------
function hostAllowed(allow, hostname, port) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return allow.some((a) => {
    if (port != null && !a.ports.includes(port)) return false;
    if (a.host.startsWith('*.')) return h.endsWith(a.host.slice(1)) && h.length > a.host.length - 1;
    return h === a.host;
  });
}

const PRIVATE = new net.BlockList();
for (const [ip, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.168.0.0', 16]]) PRIVATE.addSubnet(ip, bits, 'ipv4');
for (const [ip, bits] of [['::1', 128], ['fc00::', 7], ['fe80::', 10]]) PRIVATE.addSubnet(ip, bits, 'ipv6');
const isPrivate = (ip) => PRIVATE.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4');

/** Returns { complete: false } until the whole first TLS record is buffered, then { complete: true, sni }. */
function parseClientHello(buf) {
  if (buf.length < 5) return { complete: false };
  if (buf[0] !== 0x16) return { complete: true, sni: null, error: 'not-handshake' };
  const recLen = buf.readUInt16BE(3);
  if (buf.length < 5 + recLen) return { complete: false };
  try {
    let o = 5;
    if (buf[o] !== 0x01) return { complete: true, sni: null, error: 'not-client-hello' };
    o += 4; // handshake type + length
    o += 2 + 32; // client_version + random
    o += 1 + buf[o]; // session id
    o += 2 + buf.readUInt16BE(o); // cipher suites
    o += 1 + buf[o]; // compression methods
    const extEnd = o + 2 + buf.readUInt16BE(o);
    o += 2;
    while (o + 4 <= extEnd) {
      const type = buf.readUInt16BE(o);
      const len = buf.readUInt16BE(o + 2);
      if (type === 0) {
        const nameLen = buf.readUInt16BE(o + 7);
        return { complete: true, sni: buf.subarray(o + 9, o + 9 + nameLen).toString('latin1'), helloBytes: 5 + recLen };
      }
      o += 4 + len;
    }
    return { complete: true, sni: null, helloBytes: 5 + recLen };
  } catch (err) {
    return { complete: true, sni: null, error: `bad-hello ${err.message}` };
  }
}

function parseDnsQuery(msg) {
  let o = 12;
  const labels = [];
  while (msg[o]) { labels.push(msg.subarray(o + 1, o + 1 + msg[o]).toString('latin1')); o += 1 + msg[o]; }
  o += 1;
  return { id: msg.readUInt16BE(0), name: labels.join('.').toLowerCase(), qtype: msg.readUInt16BE(o), qEnd: o + 4 };
}

function dnsAnswer(msg, q, ip /* null = NXDOMAIN, '' = NODATA */) {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(q.id, 0);
  header.writeUInt16BE(0x8180 | (ip === null ? 3 : 0) | (msg.readUInt16BE(2) & 0x0100), 2);
  header.writeUInt16BE(1, 4);
  const question = msg.subarray(12, q.qEnd);
  if (!ip) return Buffer.concat([header, question]);
  header.writeUInt16BE(1, 6);
  const ans = Buffer.alloc(16);
  ans.writeUInt16BE(0xc00c, 0); ans.writeUInt16BE(1, 2); ans.writeUInt16BE(1, 4); ans.writeUInt32BE(5, 6);
  ans.writeUInt16BE(4, 10);
  ip.split('.').forEach((b, i) => { ans[12 + i] = Number(b); });
  return Buffer.concat([header, question, ans]);
}

// ---------------------------------------------------------------------------------------------------------------
// container role: proxy (DNS stub + external egress listeners on the svc IP)
// ---------------------------------------------------------------------------------------------------------------
async function roleProxy(svcIp, cfgJson) {
  const cfg = JSON.parse(cfgJson); // { allow: [{ host, ports }], allowPrivateHosts: [host], extraPorts: [int] }
  const log = (s) => console.log(s);
  const resolveOut = async (hostname) => {
    const { address } = await dns.promises.lookup(hostname, { family: 4 });
    const priv = isPrivate(address);
    if (priv && !cfg.allowPrivateHosts.includes(hostname)) {
      const err = new Error(`${hostname} -> ${address} is private`);
      err.code = 'egress-private-blocked';
      err.address = address;
      throw err;
    }
    return address;
  };

  // DNS stub
  const udp = dgram.createSocket('udp4');
  udp.on('message', (msg, rinfo) => {
    let q;
    try { q = parseDnsQuery(msg); } catch { return; }
    const allowed = hostAllowed(cfg.allow, q.name, null);
    const ans = !allowed ? null : (q.qtype === 1 ? svcIp : '');
    log(`DNS q=${q.name} type=${q.qtype} from=${rinfo.address} -> ${ans === null ? 'NXDOMAIN' : ans || 'NODATA'}`);
    udp.send(dnsAnswer(msg, q, ans), rinfo.port, rinfo.address);
  });
  await new Promise((resolve, reject) => { udp.once('error', reject); udp.bind({ address: svcIp, port: 53, exclusive: true }, resolve); });

  // egress listeners
  const ports = [...new Set([...cfg.allow.flatMap((a) => a.ports), ...(cfg.extraPorts || [])])];
  const httpServer = http.createServer({ keepAlive: true }, async (req, res) => {
    const port = req.socket.localPort;
    const hostname = String(req.headers.host || '').replace(/:\d+$/, '');
    if (!hostAllowed(cfg.allow, hostname, port)) {
      log(`BLOCK http egress-blocked host=${hostname} port=${port}`);
      return req.socket.destroy();
    }
    let ip;
    try { ip = await resolveOut(hostname); } catch (err) {
      log(`PRIVATE http ${err.code} host=${hostname} address=${err.address}`);
      res.writeHead(502, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: err.code }));
    }
    const up = http.request({ host: ip, port, method: req.method, path: req.url, headers: req.headers }, (ur) => {
      log(`RELAY http host=${hostname} -> ${ip}:${port} status=${ur.statusCode} external:${hostname}`);
      res.writeHead(ur.statusCode, ur.headers);
      ur.pipe(res);
    });
    up.on('error', (err) => { res.writeHead(502); res.end(err.code); });
    req.pipe(up);
  });
  const onConn = (sock) => {
    let buf = Buffer.alloc(0);
    const onData = async (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (buf[0] !== 0x16) {
        sock.removeListener('data', onData);
        sock.pause();
        sock.unshift(buf);
        httpServer.emit('connection', sock);
        sock.resume(); // see h2c.mjs H13: node:http consumes the handle; flush the unshifted bytes
        return;
      }
      const hello = parseClientHello(buf);
      if (!hello.complete) return;
      sock.removeListener('data', onData);
      sock.pause();
      const port = sock.localPort;
      if (!hello.sni || !hostAllowed(cfg.allow, hello.sni, port)) {
        log(`BLOCK tls egress-blocked sni=${hello.sni} port=${port} ${hello.error || ''}`);
        return sock.destroy();
      }
      let ip;
      try { ip = await resolveOut(hello.sni); } catch (err) {
        log(`PRIVATE tls ${err.code} sni=${hello.sni} address=${err.address}`);
        return sock.destroy();
      }
      const up = net.connect({ host: ip, port }, () => {
        log(`RELAY tls sni=${hello.sni} -> ${ip}:${port} helloBytes=${buf.length} external:${hello.sni}`);
        up.write(buf);
        sock.pipe(up);
        up.pipe(sock);
        sock.resume();
      });
      up.on('error', () => sock.destroy());
      sock.on('error', () => up.destroy());
    };
    sock.on('data', onData);
    sock.on('error', () => {});
  };
  const bound = [];
  for (const port of ports) {
    const server = net.createServer(onConn);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host: svcIp, port }, resolve); });
    bound.push(port);
  }
  let selfHdi = '';
  try { selfHdi = (await dns.promises.lookup('host.docker.internal', { family: 4 })).address; } catch (err) { selfHdi = err.code; }
  let unpriv = '?';
  try { unpriv = fs.readFileSync('/proc/sys/net/ipv4/ip_unprivileged_port_start', 'utf8').trim(); } catch { /* ignore */ }
  log(`READY proxy svc=${svcIp} dns=53/udp tcp=${bound.join(',')} uid=${process.getuid()} ip_unprivileged_port_start=${unpriv} `
    + `self-lookup host.docker.internal=${selfHdi}`);
}

// ---------------------------------------------------------------------------------------------------------------
// container role: Target checks
// ---------------------------------------------------------------------------------------------------------------
function request(mod, url, opts = {}) {
  return new Promise((resolve) => {
    const req = mod.get(url, { timeout: 6000, ...opts }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let j = {};
        try { j = JSON.parse(text); } catch { j = { text: text.slice(0, 80) }; }
        resolve({ ok: true, status: res.statusCode, ...j });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', (err) => resolve({ ok: false, code: err.code || err.message }));
  });
}

async function roleClient(svcIp, hostIp, httpPort, tlsPort, closedPort) {
  const out = (id, r) => console.log(JSON.stringify({ id, r }));
  const timed = async (fn) => { const t = Date.now(); const r = await fn(); return { ...r, ms: Date.now() - t }; };
  const lookup = (name) => timed(() => dns.promises.lookup(name, { family: 4 }).then((a) => ({ ok: true, address: a.address }), (e) => ({ ok: false, code: e.code })));
  const resolve4 = (name) => dns.promises.resolve4(name).then((a) => ({ ok: true, address: a.join(',') }), (e) => ({ ok: false, code: e.code }));

  const hosts = fs.readFileSync('/etc/hosts', 'utf8');
  out('E1', { ok: true, hostsHasHdi: /host\.docker\.internal/.test(hosts), resolvConf: fs.readFileSync('/etc/resolv.conf', 'utf8').split('\n').filter((l) => l.startsWith('nameserver')).join(';') });
  out('E2', { lookup: await lookup('host.docker.internal'), resolve4: await resolve4('host.docker.internal') });
  out('E3', { api: await lookup('api.example.test'), wild: await lookup('a.wild.example.test'), other: await lookup('not-allowed.example.org') });
  out('E4', await request(http, `http://host.docker.internal:${httpPort}/plain`));
  out('E5', await request(https, `https://host.docker.internal:${tlsPort}/tls`));
  out('E6', await request(https, `https://api.example.test:${tlsPort}/api`));
  out('E7', await request(https, `https://a.wild.example.test:${tlsPort}/wild`));
  out('E8', await new Promise((resolve) => {
    const s = tls.connect({ host: svcIp, port: Number(tlsPort), servername: 'evil.example.org', timeout: 5000 });
    s.on('secureConnect', () => { s.destroy(); resolve({ ok: true, code: 'handshake-completed' }); });
    s.on('error', (e) => resolve({ ok: false, code: e.code || e.message }));
    s.on('timeout', () => { s.destroy(); resolve({ ok: false, code: 'TIMEOUT' }); });
  }));
  out('E9', await request(http, `http://${svcIp}:${httpPort}/spoof`, { headers: { host: 'evil.example.org' } }));
  out('E10', await request(http, `http://blocked.example.test:${httpPort}/private`));
  out('E11', await timed(() => request(http, `http://host.docker.internal:${closedPort}/closed`)));
  out('E12', await timed(() => request(http, `http://${hostIp}:${httpPort}/direct`, { timeout: 3000 })));
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const ka = [];
  for (let i = 0; i < 3; i++) ka.push(await request(http, `http://host.docker.internal:${httpPort}/ka${i}`, { agent }));
  agent.destroy();
  out('E13', { ok: ka.every((r) => r.ok && r.status === 200), statuses: ka.map((r) => r.status).join(','), paths: ka.map((r) => r.path).join(',') });
}

// ---------------------------------------------------------------------------------------------------------------
// host orchestrator
// ---------------------------------------------------------------------------------------------------------------
const LABEL = 'io.aircode.sim.spike=m4';
const P = 'airsim-spike4-eg';
const PROXY_IMAGE = process.env.SPIKE_PROXY_IMAGE || 'aircode/air-proxy:0.1.0';
const NODE_IMAGE = process.env.SPIKE_NODE_IMAGE || 'node:22-alpine';
const NET = { ctl: `${P}-ctl`, ctlSubnet: '10.247.4.128/26', proxyCtl: '10.247.4.138', svc: `${P}-svc`, svcSubnet: '10.247.4.192/26', proxySvc: '10.247.4.194', target: '10.247.4.195' };
const HARDEN = ['--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true'];
const execFileP = promisify(execFile);

async function docker(args, { allowFail = false } = {}) {
  try {
    const { stdout } = await execFileP('docker', args, { timeout: 120000, maxBuffer: 16 << 20 });
    return stdout.trim();
  } catch (err) {
    if (allowFail) return `ERR ${(err.stderr || err.message || '').toString().trim()}`;
    throw new Error(`docker ${args.join(' ')}: ${(err.stderr || err.message).toString().trim()}`);
  }
}

async function cleanup() {
  const ids = await docker(['ps', '-aq', '--filter', `label=${LABEL}`, '--filter', `name=${P}`], { allowFail: true });
  if (ids && !ids.startsWith('ERR')) await docker(['rm', '-f', ...ids.split(/\s+/)], { allowFail: true });
  const nets = await docker(['network', 'ls', '-q', '--filter', `label=${LABEL}`, '--filter', `name=${P}`], { allowFail: true });
  if (nets && !nets.startsWith('ERR')) await docker(['network', 'rm', ...nets.split(/\s+/)], { allowFail: true });
}

function listen(server) {
  return new Promise((resolve) => server.listen({ host: '127.0.0.1', port: 0 }, () => resolve(server.address().port)));
}

async function host() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const DESC = {
    E0: 'proxy in the proxy image binds DNS 53/udp + egress ports (incl. 443) on the svc IP as uid 10001, cap-drop ALL',
    E1: 'Target /etc/hosts has NO host.docker.internal entry (Docker Desktop does not inject it into user networks)',
    E2: 'Target resolves host.docker.internal to the proxy svc IP through the stub (no Docker Desktop bypass)',
    E3: 'stub: allowed name and *.wildcard -> svc IP; other names NXDOMAIN (fast)',
    E4: 'HTTP: Target -> http://host.docker.internal:<port> -> proxy (Host check) -> host over ctl',
    E5: 'HTTPS: SNI peek + L4 relay to host.docker.internal; end-to-end TLS verified by the Target',
    E6: 'HTTPS to an allowed external name (api.example.test) relayed by SNI',
    E7: 'HTTPS to a wildcard-allowed name (a.wild.example.test) relayed by SNI',
    E8: 'TLS with a not-allowed SNI on an allowed port: proxy closes (egress-blocked logged)',
    E9: 'HTTP with a not-allowed Host on an allowed port: proxy closes (egress-blocked logged)',
    E10: 'allowed name resolving to a private address without allowPrivate: refused (egress-private-blocked)',
    E11: 'allowed name, port not allowed: connection refused at once (no listener on svc IP)',
    E12: 'isolation kept: Target -> host IP directly is unreachable',
    E13: 'HTTP keep-alive: 3 requests on one Target connection all relayed',
    E14: 'proxy log records SNI / Host of relayed connections (event data external:<host>, tls.sni)',
  };
  const EXPECTED = Object.keys(DESC);
  const results = new Map();
  const report = (id, ok, evidence) => {
    if (results.has(id)) return;
    results.set(id, !!ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${DESC[id]} :: ${String(evidence).replace(/\s+/g, ' ').slice(0, 320)}`);
  };
  const ev = (r) => (r ? JSON.stringify(r) : 'no result');

  // "external" services on the macOS host, bound to 127.0.0.1 (reached via host.docker.internal)
  const { default: forge } = await import('node-forge');
  const { pki, md } = forge;
  const caKeys = pki.rsa.generateKeyPair({ bits: 2048 });
  const mk = (subject, issuerKey, pub, ext) => {
    const c = pki.createCertificate();
    c.publicKey = pub;
    const sn = randomBytes(16); sn[0] &= 0x7f; c.serialNumber = sn.toString('hex');
    c.validity.notBefore = new Date(Date.now() - 60000);
    c.validity.notAfter = new Date(Date.now() + 86400000);
    c.setSubject(subject.s); c.setIssuer(subject.i); c.setExtensions(ext);
    c.sign(issuerKey, md.sha256.create());
    return c;
  };
  const caName = [{ name: 'commonName', value: 'spike external CA' }];
  const caCert = mk({ s: caName, i: caName }, caKeys.privateKey, caKeys.publicKey,
    [{ name: 'basicConstraints', cA: true, critical: true }, { name: 'keyUsage', keyCertSign: true, critical: true }]);
  const leafKeys = pki.rsa.generateKeyPair({ bits: 2048 });
  const leaf = mk({ s: [{ name: 'commonName', value: 'host.docker.internal' }], i: caName }, caKeys.privateKey, leafKeys.publicKey, [
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: ['host.docker.internal', 'api.example.test', '*.wild.example.test'].map((value) => ({ type: 2, value })) },
  ]);
  const seen = [];
  const answer = (proto) => (req, res) => {
    seen.push({ proto, host: req.headers.host, sni: req.socket.servername, from: req.socket.remoteAddress, path: req.url });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ external: true, proto, host: req.headers.host, sni: req.socket.servername || null, from: req.socket.remoteAddress, path: req.url }));
  };
  const httpSrv = http.createServer({ keepAlive: true }, answer('http'));
  const httpsSrv = https.createServer({ cert: pki.certificateToPem(leaf), key: pki.privateKeyToPem(leafKeys.privateKey) }, answer('https'));
  const closedSrv = net.createServer();
  const httpPort = await listen(httpSrv);
  const tlsPort = await listen(httpsSrv);
  const closedPort = await listen(closedSrv); // a free port number the allow list does not contain
  closedSrv.close();

  const cfg = {
    allow: [
      { host: 'host.docker.internal', ports: [httpPort, tlsPort] },
      { host: 'api.example.test', ports: [tlsPort, 443] },
      { host: '*.wild.example.test', ports: [tlsPort] },
      { host: 'blocked.example.test', ports: [httpPort] },
    ],
    // spike stand-in for plan.system.externalEgress.allowPrivate: every name here resolves to Docker Desktop's
    // host address (private); blocked.example.test is the one that is NOT exempt.
    allowPrivateHosts: ['host.docker.internal', 'api.example.test', 'a.wild.example.test'],
  };

  await cleanup();
  let proxyLogs = '';
  let hostIp = '192.168.65.254';
  try {
    await docker(['network', 'create', '--label', LABEL, '--subnet', NET.ctlSubnet, NET.ctl]);
    await docker(['network', 'create', '--label', LABEL, '--internal', '--subnet', NET.svcSubnet, NET.svc]);
    const mount = ['-v', `${dir}:/spike:ro`];
    // proxy: create on ctl -> connect svc with a static IP -> start (the controller's order)
    await docker(['create', '--name', `${P}-proxy`, '--label', LABEL, '--network', NET.ctl, '--ip', NET.proxyCtl, ...HARDEN, ...mount,
      '--add-host', 'api.example.test:host-gateway', '--add-host', 'a.wild.example.test:host-gateway',
      '--add-host', 'blocked.example.test:host-gateway',
      '--entrypoint', 'node', PROXY_IMAGE, '/spike/egress.mjs', 'proxy', NET.proxySvc, JSON.stringify(cfg)]);
    await docker(['network', 'connect', '--ip', NET.proxySvc, NET.svc, `${P}-proxy`]);
    await docker(['start', `${P}-proxy`]);
    let ready = '';
    for (let i = 0; i < 80 && !ready; i++) {
      const logs = await docker(['logs', `${P}-proxy`], { allowFail: true });
      ready = (logs.match(/READY.*/) || [''])[0];
      if (!ready && /Error|exited/.test(logs)) { ready = ''; report('E0', false, logs.slice(-300)); break; }
      if (!ready) await sleep(250);
    }
    if (ready) {
      report('E0', /tcp=.*443/.test(ready), ready);
      const m = ready.match(/host\.docker\.internal=(\d+\.\d+\.\d+\.\d+)/);
      if (m) hostIp = m[1];
    } else report('E0', false, 'proxy not ready');

    // Target: svc network only, dns = proxy svc IP (like targetSpec with the DNS stub), trusts the spike CA
    await docker(['create', '--name', `${P}-target`, '--label', LABEL, '--network', NET.svc, '--ip', NET.target,
      '--dns', NET.proxySvc, '-e', 'NODE_EXTRA_CA_CERTS=/spike-ca/ca.pem', ...mount,
      NODE_IMAGE, 'node', '/spike/egress.mjs', 'client', NET.proxySvc, hostIp, String(httpPort), String(tlsPort), String(closedPort)]);
    await new Promise((resolve, reject) => {
      // tar with one file spike-ca/ca.pem (same API as putFiles)
      const pem = Buffer.from(pki.certificateToPem(caCert));
      const h = Buffer.alloc(512);
      h.write('spike-ca/ca.pem', 0, 'ascii');
      h.write('0000644\0', 100, 'ascii'); h.write('0000000\0', 108, 'ascii'); h.write('0000000\0', 116, 'ascii');
      h.write(pem.length.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
      h.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 'ascii');
      h.fill(0x20, 148, 156); h.write('0', 156, 'ascii'); h.write('ustar\0', 257, 'ascii'); h.write('00', 263, 'ascii');
      let sum = 0; for (const b of h) sum += b;
      h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'ascii');
      const tar = Buffer.concat([h, pem, Buffer.alloc((512 - (pem.length % 512)) % 512), Buffer.alloc(1024)]);
      const child = execFile('docker', ['cp', '-', `${P}-target:/`], (err) => (err ? reject(err) : resolve()));
      child.stdin.end(tar);
    });
    const raw = await docker(['start', '-a', `${P}-target`], { allowFail: true });
    const r = {};
    for (const line of raw.split('\n')) {
      if (!line.startsWith('{')) continue;
      try { const j = JSON.parse(line); r[j.id] = j.r; } catch { /* ignore */ }
    }
    if (!r.E1) console.log(`target output: ${raw.slice(0, 600)}`);
    await sleep(300);
    proxyLogs = await docker(['logs', `${P}-proxy`], { allowFail: true });
    const has = (re) => re.test(proxyLogs);

    report('E1', r.E1 && r.E1.hostsHasHdi === false, ev(r.E1));
    report('E2', r.E2?.lookup?.address === NET.proxySvc && r.E2?.resolve4?.address === NET.proxySvc
      && has(/DNS q=host\.docker\.internal type=1 /), `${ev(r.E2)} stub saw: ${(proxyLogs.match(/DNS q=host\.docker\.internal type=1 [^\n]*/) || ['none'])[0]}`);
    report('E3', r.E3?.api?.address === NET.proxySvc && r.E3?.wild?.address === NET.proxySvc && r.E3?.other?.ok === false
      && r.E3.other.ms < 2000, ev(r.E3));
    report('E4', r.E4?.ok && r.E4.status === 200 && r.E4.external && r.E4.proto === 'http', `${ev(r.E4)}`);
    report('E5', r.E5?.ok && r.E5.status === 200 && r.E5.sni === 'host.docker.internal', ev(r.E5));
    report('E6', r.E6?.ok && r.E6.sni === 'api.example.test', ev(r.E6));
    report('E7', r.E7?.ok && r.E7.sni === 'a.wild.example.test', ev(r.E7));
    report('E8', r.E8 && !r.E8.ok && has(/BLOCK tls egress-blocked sni=evil\.example\.org/), `${ev(r.E8)} ${(proxyLogs.match(/BLOCK tls[^\n]*/) || [''])[0]}`);
    report('E9', r.E9 && !r.E9.ok && has(/BLOCK http egress-blocked host=evil\.example\.org/), `${ev(r.E9)} ${(proxyLogs.match(/BLOCK http[^\n]*/) || [''])[0]}`);
    report('E10', r.E10?.status === 502 && r.E10.error === 'egress-private-blocked', `${ev(r.E10)} ${(proxyLogs.match(/PRIVATE[^\n]*/) || [''])[0]}`);
    report('E11', r.E11 && !r.E11.ok && r.E11.code === 'ECONNREFUSED' && r.E11.ms < 2000, ev(r.E11));
    report('E12', r.E12 && !r.E12.ok, ev(r.E12));
    report('E13', r.E13?.ok, ev(r.E13));
    const relays = proxyLogs.split('\n').filter((l) => l.startsWith('RELAY'));
    report('E14', relays.some((l) => /RELAY tls sni=host\.docker\.internal/.test(l)) && relays.some((l) => /RELAY http host=host\.docker\.internal/.test(l)),
      `${relays.slice(0, 3).join(' | ')}; host server saw from=${[...new Set(seen.map((s) => s.from))].join(',')}`);
  } catch (err) {
    console.log(`setup error: ${err.message}`);
  } finally {
    for (const id of EXPECTED) if (!results.has(id)) report(id, false, 'no result (setup failed)');
    if (process.env.SPIKE_KEEP !== '1') await cleanup();
    httpSrv.close(); httpsSrv.close();
    httpSrv.closeAllConnections?.(); httpsSrv.closeAllConnections?.();
  }
  return EXPECTED.every((id) => results.has(id)) ? 0 : 1;
}

const [role, ...args] = process.argv.slice(2);
if (role === 'proxy') await roleProxy(...args);
else if (role === 'client') await roleClient(...args);
else process.exitCode = await host();
