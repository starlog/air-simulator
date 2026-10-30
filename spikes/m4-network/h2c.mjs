#!/usr/bin/env node
// Spike §K(1): HTTP/1.1 + h2c (prior knowledge) on ONE port inside the proxy image, preface sniffing,
// and h2c upstream (proxy -> Target via http2.connect).
//
//   node h2c.mjs            host orchestrator: builds throwaway containers, prints PASS/FAIL lines, cleans up
//   node h2c.mjs sniff ...  (in the proxy image) sniffing listener + upstream forwarder
//   node h2c.mjs target ... (in the proxy image) h2c-only upstream server
//   node h2c.mjs client ... (in node:22-alpine) client checks, prints one JSON line per check
//
// Every resource is labelled io.aircode.sim.spike=m4 and named airsim-spike4-h2c-*; only those are removed.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'latin1');
const sha = (buf) => createHash('sha256').update(buf).digest('hex').slice(0, 16);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------------
// container role: sniffing listener (what ingress.js would do per listener)
// ---------------------------------------------------------------------------------------------------------------
async function roleSniff(host, port, upstream) {
  const stats = { h1: 0, h2: 0, garbage: 0 };
  let upSession = null;
  const upstreamSession = () => {
    if (upSession && !upSession.closed && !upSession.destroyed) return upSession;
    upSession = http2.connect(`http://${upstream}`);
    upSession.on('error', () => { upSession = null; });
    return upSession;
  };
  const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'host',
    'http2-settings']);

  // ONE handler for both servers (http2 compat API gives the same req/res surface).
  async function handler(req, res) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/stats') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify(stats));
    }
    if (url.pathname.startsWith('/up')) {
      const naive = url.pathname === '/up-naive';
      let headers;
      if (naive) {
        headers = { ...req.headers, ':method': req.method, ':path': req.url };
      } else {
        headers = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (k.startsWith(':') || HOP.has(k)) continue;
          headers[k] = v;
        }
        headers[':method'] = req.method;
        headers[':path'] = req.url;
        headers[':authority'] = req.headers[':authority'] || req.headers.host || upstream;
      }
      let stream;
      try {
        stream = upstreamSession().request(headers, { endStream: body.length === 0 });
      } catch (err) {
        res.writeHead(502, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ upstreamError: err.code || err.message }));
      }
      stream.on('error', (err) => {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ upstreamError: err.code || err.message }));
      });
      stream.on('response', (h) => {
        const out = {};
        for (const [k, v] of Object.entries(h)) if (!k.startsWith(':')) out[k] = v;
        res.writeHead(h[':status'], out);
        stream.pipe(res);
      });
      if (body.length) stream.end(body);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      handler: 'shared', httpVersion: req.httpVersion, method: req.method, path: req.url,
      authority: req.headers[':authority'] || req.headers.host, bodyLen: body.length, bodySha: sha(body),
      remotePort: req.socket?.remotePort ?? null, remoteAddress: req.socket?.remoteAddress ?? null,
    }));
  }

  const h1 = http.createServer({ keepAlive: true }, handler);
  h1.on('upgrade', (req, socket) => {
    socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Accept: spike\r\n\r\n');
  });
  h1.on('clientError', (err, socket) => {
    stats.garbage++;
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    else socket.destroy();
  });
  const h2 = http2.createServer({}, handler);
  h2.on('sessionError', () => {});

  // variant 'resume' (recommended): unshift + emit('connection') + resume() for HTTP/1.1.
  // variant 'naive': unshift + emit('connection') only (the commonly copied snippet).
  const makeSniffer = (variant) => net.createServer({ allowHalfOpen: false }, (sock) => {
    let buf = Buffer.alloc(0);
    const timer = setTimeout(() => sock.destroy(), 10000);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const n = Math.min(buf.length, PREFACE.length);
      const prefix = buf.subarray(0, n).equals(PREFACE.subarray(0, n));
      if (prefix && buf.length < PREFACE.length) return; // undecided: wait for more bytes
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.pause();
      sock.unshift(buf);
      if (prefix) {
        stats.h2++;
        h2.emit('connection', sock);
      } else {
        stats.h1++;
        h1.emit('connection', sock);
        // node:http consumes socket._handle directly (parser.consume): bytes already read into the JS stream
        // are only delivered when the stream flows again.
        if (variant === 'resume') sock.resume();
      }
    };
    sock.on('data', onData);
    sock.on('error', () => {});
  });
  for (const [p, variant] of [[Number(port), 'resume'], [Number(port) - 1, 'naive']]) {
    const sniffer = makeSniffer(variant);
    await new Promise((resolve, reject) => {
      sniffer.once('error', reject);
      sniffer.listen({ host, port: p }, resolve);
    });
  }
  console.log(`READY sniff ${host}:${port} (resume) ${host}:${Number(port) - 1} (naive) uid=${process.getuid()} node=${process.version}`);
}

// ---------------------------------------------------------------------------------------------------------------
// container role: h2c-only upstream (stands in for a Target that speaks h2c)
// ---------------------------------------------------------------------------------------------------------------
async function roleTarget(host, port) {
  const server = http2.createServer({}, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'h2c-target' });
    res.end(JSON.stringify({
      upstream: true, httpVersion: req.httpVersion, method: req.method, path: req.url,
      authority: req.headers[':authority'], bodyLen: body.length, bodySha: sha(body),
    }));
  });
  await new Promise((resolve) => server.listen({ host, port }, resolve));
  console.log(`READY target ${host}:${port}`);
}

// ---------------------------------------------------------------------------------------------------------------
// container role: client checks (a Target / web-client in node:22-alpine)
// ---------------------------------------------------------------------------------------------------------------
function h1Request({ host, port, method = 'GET', path: p, body, agent }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, method, path: p, agent, headers: body ? { 'content-type': 'application/octet-stream' } : {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.setTimeout(8000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(body);
  });
}

function h2Request(session, { method = 'GET', path: p, body }) {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':method': method, ':path': p }, { endStream: !body });
    const chunks = [];
    let status = 0;
    stream.setTimeout(8000, () => stream.close(http2.constants.NGHTTP2_CANCEL));
    stream.on('response', (h) => { status = h[':status']; });
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve({ status, text: Buffer.concat(chunks).toString() }));
    stream.on('error', reject);
    if (body) stream.end(body);
  });
}

function connectH2(host, port, { trickle = false } = {}) {
  return new Promise((resolve, reject) => {
    const opts = {};
    if (trickle) {
      // Duplex wrapper that splits the first 24 bytes (the preface) into 3 TCP writes 60 ms apart.
      opts.createConnection = () => {
        const raw = net.connect({ host, port, noDelay: true });
        let sent = 0;
        const d = new Duplex({
          write(chunk, enc, cb) {
            if (sent >= PREFACE.length) { sent += chunk.length; return raw.write(chunk, cb); }
            const pieces = [chunk.subarray(0, 5), chunk.subarray(5, 14), chunk.subarray(14)];
            sent += chunk.length;
            (async () => {
              for (const p of pieces) { if (p.length) { raw.write(p); await sleep(60); } }
              cb();
            })();
          },
          read() {},
          final(cb) { raw.end(); cb(); },
          destroy(err, cb) { raw.destroy(); cb(err); },
        });
        raw.on('data', (c) => d.push(c));
        raw.on('end', () => d.push(null));
        raw.on('error', (e) => d.destroy(e));
        return d;
      };
    }
    const s = http2.connect(`http://${host}:${port}`, opts);
    s.once('connect', () => resolve(s));
    s.once('error', reject);
    setTimeout(() => reject(new Error('h2 connect timeout')), 8000);
  });
}

function rawExchange(host, port, pieces, { delayMs = 40, waitMs = 1500 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port, noDelay: true });
    const chunks = [];
    sock.on('data', (c) => chunks.push(c));
    sock.on('error', () => {});
    sock.on('connect', async () => {
      for (const p of pieces) { sock.write(p); await sleep(delayMs); }
      setTimeout(() => { sock.destroy(); resolve(Buffer.concat(chunks).toString('latin1')); }, waitMs);
    });
    sock.on('close', () => resolve(Buffer.concat(chunks).toString('latin1')));
  });
}

async function roleClient(host, portStr) {
  const port = Number(portStr);
  const out = (id, ok, evidence) => console.log(JSON.stringify({ id, ok, evidence }));
  const big = Buffer.alloc(256 * 1024, 7);
  const bigSha = sha(big);
  const tryCheck = async (id, fn) => {
    try { await fn(); } catch (err) { out(id, false, `error ${err.code || ''} ${err.message}`); }
  };

  await tryCheck('H1', async () => {
    const r = await h1Request({ host, port, path: '/h1' });
    const j = JSON.parse(r.text);
    out('H1', r.status === 200 && j.httpVersion === '1.1' && j.handler === 'shared', `status=${r.status} httpVersion=${j.httpVersion} remoteAddress=${j.remoteAddress}`);
  });

  await tryCheck('H2', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const ports = [];
    for (let i = 0; i < 3; i++) {
      const r = await h1Request({ host, port, path: `/ka/${i}`, agent, method: i === 1 ? 'POST' : 'GET', body: i === 1 ? big : undefined });
      const j = JSON.parse(r.text);
      if (i === 1 && j.bodySha !== bigSha) throw new Error(`body sha mismatch ${j.bodySha}`);
      ports.push(j.remotePort);
    }
    agent.destroy();
    out('H2', new Set(ports).size === 1, `3 requests (1 POST 256KiB) on remotePorts=${ports.join(',')}`);
  });

  await tryCheck('H3', async () => {
    // "POST" shares its first byte with "PRI": the sniffer must wait, then fall back to HTTP/1.1.
    const head = `POST /trickle HTTP/1.1\r\nHost: ${host}\r\nContent-Length: 5\r\nConnection: close\r\n\r\n`;
    const text = await rawExchange(host, port, ['P', 'O', head.slice(2), 'hello']);
    const ok = /^HTTP\/1\.1 200/.test(text) && /"httpVersion":"1\.1"/.test(text) && /"bodyLen":5/.test(text);
    out('H3', ok, `bytes P|O|rest|body -> ${text.split('\r\n')[0]} ${(text.match(/"bodyLen":\d+/) || [''])[0]}`);
  });

  await tryCheck('H4', async () => {
    const s = await connectH2(host, port);
    const r = await h2Request(s, { path: '/h2?x=1' });
    const j = JSON.parse(r.text);
    s.close();
    out('H4', r.status === 200 && j.httpVersion === '2.0' && j.handler === 'shared',
      `status=${r.status} httpVersion=${j.httpVersion} authority=${j.authority} path=${j.path} remoteAddress=${j.remoteAddress}`);
  });

  await tryCheck('H5', async () => {
    const s = await connectH2(host, port);
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => h2Request(s, { method: 'POST', path: `/multi/${i}`, body: big })));
    s.close();
    const good = rs.filter((r) => r.status === 200 && JSON.parse(r.text).bodySha === bigSha).length;
    out('H5', good === 10, `${good}/10 concurrent streams on one session with 256KiB bodies intact`);
  });

  await tryCheck('H6', async () => {
    const s = await connectH2(host, port, { trickle: true });
    const r = await h2Request(s, { path: '/trickled' });
    s.close();
    out('H6', r.status === 200 && JSON.parse(r.text).httpVersion === '2.0', `preface split 5|9|10 bytes -> status=${r.status}`);
  });

  await tryCheck('H7', async () => {
    const text = await rawExchange(host, port, [`GET /ws HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n`
      + 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n'], { waitMs: 800 });
    out('H7', /^HTTP\/1\.1 101/.test(text), `upgrade -> ${text.split('\r\n')[0] || '(nothing)'}`);
  });

  await tryCheck('H8', async () => {
    const r = await h1Request({ host, port, method: 'POST', path: '/up/h1-to-h2', body: big });
    const j = JSON.parse(r.text);
    out('H8', r.status === 200 && j.upstream === true && j.httpVersion === '2.0' && j.bodySha === bigSha,
      `status=${r.status} upstream httpVersion=${j.httpVersion} authority=${j.authority} bodyLen=${j.bodyLen} x-upstream=${r.headers['x-upstream']}`);
  });

  await tryCheck('H9', async () => {
    const s = await connectH2(host, port);
    const r = await h2Request(s, { method: 'POST', path: '/up/h2-to-h2', body: big });
    s.close();
    const j = JSON.parse(r.text);
    out('H9', r.status === 200 && j.upstream === true && j.httpVersion === '2.0' && j.bodySha === bigSha,
      `status=${r.status} upstream httpVersion=${j.httpVersion} authority=${j.authority}`);
  });

  await tryCheck('H10', async () => {
    const agent = new http.Agent({ keepAlive: true });
    const r = await h1Request({ host, port, path: '/up-naive', agent });
    agent.destroy();
    let code = '';
    try { code = JSON.parse(r.text).upstreamError || ''; } catch { /* not json */ }
    out('H10', r.status === 502 && /CONNECTION_HEADERS|INVALID/.test(code), `naive copy of HTTP/1.1 headers -> status=${r.status} ${code}`);
  });

  await tryCheck('H11', async () => {
    const text = await rawExchange(host, port, [Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 1, 2, 3, 4, 5])], { waitMs: 800 });
    const after = await h1Request({ host, port, path: '/after-garbage' });
    out('H11', after.status === 200, `TLS bytes on plain port -> "${text.split('\r\n')[0] || '(closed)'}"; next request status=${after.status}`);
  });

  await tryCheck('H13', async () => {
    let res;
    try {
      const r = await h1Request({ host, port: port - 1, path: '/naive' });
      res = `status=${r.status}`;
    } catch (err) { res = err.message; }
    out('H13', res === 'timeout', `naive variant (no resume) -> ${res}`);
  });

  await tryCheck('H12', async () => {
    const r = await h1Request({ host, port, path: '/stats' });
    const j = JSON.parse(r.text);
    out('H12', j.h1 >= 5 && j.h2 >= 4, `sniff decisions h1=${j.h1} h2=${j.h2} garbage=${j.garbage}`);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// host orchestrator
// ---------------------------------------------------------------------------------------------------------------
const LABEL = 'io.aircode.sim.spike=m4';
const P = 'airsim-spike4-h2c';
const PROXY_IMAGE = process.env.SPIKE_PROXY_IMAGE || 'aircode/air-proxy:0.1.0';
const NODE_IMAGE = process.env.SPIKE_NODE_IMAGE || 'node:22-alpine';
const NET = { name: `${P}-net`, subnet: '10.247.4.0/26', proxy: '10.247.4.10', target: '10.247.4.11', client: '10.247.4.12' };
const HARDEN = ['--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true'];

function docker(args, { allowFail = false, input } = {}) {
  try {
    return execFileSync('docker', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input, timeout: 120000 }).trim();
  } catch (err) {
    if (allowFail) return `ERR ${(err.stderr || err.message || '').toString().trim()}`;
    throw new Error(`docker ${args.join(' ')}: ${(err.stderr || err.message).toString().trim()}`);
  }
}

function cleanup() {
  const ids = docker(['ps', '-aq', '--filter', `label=${LABEL}`, '--filter', `name=${P}`], { allowFail: true });
  if (ids && !ids.startsWith('ERR')) docker(['rm', '-f', ...ids.split(/\s+/)], { allowFail: true });
  const nets = docker(['network', 'ls', '-q', '--filter', `label=${LABEL}`, '--filter', `name=${P}`], { allowFail: true });
  if (nets && !nets.startsWith('ERR')) docker(['network', 'rm', ...nets.split(/\s+/)], { allowFail: true });
}

async function waitReady(name, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const logs = docker(['logs', name], { allowFail: true });
    const m = logs.match(/READY.*/);
    if (m) return m[0];
    const state = docker(['inspect', '-f', '{{.State.Status}}', name], { allowFail: true });
    if (state === 'exited') throw new Error(`${name} exited: ${logs.slice(-500)}`);
    await sleep(250);
  }
  throw new Error(`${name} not ready`);
}

async function host() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const EXPECTED = ['H0', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'H7', 'H8', 'H9', 'H10', 'H11', 'H12', 'H13'];
  const DESC = {
    H0: 'sniffing listener (net.Server) starts inside the proxy image with the proxy hardening flags',
    H1: 'HTTP/1.1 GET on the sniffed port reaches the shared handler (httpVersion 1.1)',
    H2: 'HTTP/1.1 keep-alive: 3 requests incl. 256 KiB POST on one socket',
    H3: 'HTTP/1.1 request trickled byte-wise ("P","O",...) is not mistaken for the h2 preface',
    H4: 'h2c prior knowledge (http2.connect) on the same port reaches the same handler (httpVersion 2.0)',
    H5: 'h2c: 10 concurrent streams with 256 KiB bodies on one session',
    H6: 'h2c preface split across 3 TCP segments is still detected',
    H7: 'WebSocket upgrade still works through the sniffer (http "upgrade" event)',
    H8: 'HTTP/1.1 client -> proxy -> h2c upstream (http2.connect, hop-by-hop stripped)',
    H9: 'h2c client -> proxy -> h2c upstream',
    H10: 'copying HTTP/1.1 headers verbatim into an http2 request fails (hop-by-hop must be stripped)',
    H11: 'non-HTTP bytes on the port: clientError path, the listener keeps serving',
    H12: 'sniff decision counters (h1/h2) match the traffic',
    H13: 'pitfall confirmed: unshift + emit(\'connection\') WITHOUT resume() stalls HTTP/1.1 (bytes lost to parser.consume)',
  };
  const results = new Map();
  const report = (id, ok, evidence) => {
    if (results.has(id)) return;
    results.set(id, ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${DESC[id]} :: ${String(evidence).replace(/\s+/g, ' ').slice(0, 300)}`);
  };
  cleanup();
  try {
    docker(['network', 'create', '--label', LABEL, '--internal', '--subnet', NET.subnet, NET.name]);
    const mount = ['-v', `${dir}:/spike:ro`];
    docker(['run', '-d', '--name', `${P}-proxy`, '--label', LABEL, '--network', NET.name, '--ip', NET.proxy, ...HARDEN, ...mount,
      '--entrypoint', 'node', PROXY_IMAGE, '/spike/h2c.mjs', 'sniff', NET.proxy, '8080', `${NET.target}:9090`]);
    docker(['run', '-d', '--name', `${P}-target`, '--label', LABEL, '--network', NET.name, '--ip', NET.target, ...HARDEN, ...mount,
      '--entrypoint', 'node', PROXY_IMAGE, '/spike/h2c.mjs', 'target', NET.target, '9090']);
    try {
      const ready = await waitReady(`${P}-proxy`);
      await waitReady(`${P}-target`);
      report('H0', true, ready);
    } catch (err) {
      report('H0', false, err.message);
    }
    if (results.get('H0')) {
      const raw = docker(['run', '--rm', '--name', `${P}-client`, '--label', LABEL, '--network', NET.name, '--ip', NET.client, ...mount,
        NODE_IMAGE, 'node', '/spike/h2c.mjs', 'client', NET.proxy, '8080'], { allowFail: true });
      for (const line of raw.split('\n')) {
        if (!line.startsWith('{')) continue;
        try { const j = JSON.parse(line); report(j.id, j.ok, j.evidence); } catch { /* ignore */ }
      }
      if (!results.has('H1')) console.log(`client output: ${raw.slice(0, 1000)}`);
    }
    for (const id of EXPECTED) if (!results.has(id)) report(id, false, 'no result (setup failed)');
  } finally {
    if (process.env.SPIKE_KEEP !== '1') cleanup();
  }
  const missing = EXPECTED.filter((id) => !results.has(id));
  return missing.length ? 1 : 0;
}

const [role, ...args] = process.argv.slice(2);
if (role === 'sniff') await roleSniff(...args);
else if (role === 'target') await roleTarget(...args);
else if (role === 'client') await roleClient(...args);
else process.exitCode = await host();
