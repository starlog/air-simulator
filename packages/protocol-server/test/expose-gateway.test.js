import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { createExposeGateway } from '../server/expose-gateway.js';

let upstream;
let gateway;
let gwPort;
const RUN = 'run-20260101-abc';

before(async () => {
  upstream = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain', 'x-seen-host': String(req.headers.host) });
    res.end(`hello ${req.method} ${req.url}`);
  });
  upstream.on('upgrade', (req, socket) => {
    const accept = crypto.createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', (d) => socket.write(Buffer.concat([Buffer.from('echo:'), d])));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const ctx = {
    config: { exposeGatewayPort: 0, exposeDomain: 'sim.test', host: '127.0.0.1' },
    auth: { verifyRequest: async (req) => (req.get('cookie') === 'ok' ? { id: 'u1' } : null) },
    store: {
      runs: {
        get: async (id) => (id === RUN ? { _id: RUN, expose: [{ serviceId: 'api', url: `http://127.0.0.1:${upPort}` }] } : null),
      },
    },
  };
  gateway = createExposeGateway(ctx);
  await gateway.start();
  gwPort = Number(new URL(gateway.url()).port);
});

after(async () => {
  await gateway.stop();
  await new Promise((r) => upstream.close(r));
});

function get(host, headers = {}, path = '/x?y=1') {
  return new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: gwPort, path, headers: { host, ...headers } }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, body: b, headers: res.headers }));
    }).on('error', reject);
  });
}

test('proxies HTTP for an authenticated session', async () => {
  const r = await get(`api--${RUN}.sim.test`, { cookie: 'ok' });
  assert.equal(r.status, 200);
  assert.equal(r.body, 'hello GET /x?y=1');
});

test('401 without session', async () => {
  const r = await get(`api--${RUN}.sim.test`);
  assert.equal(r.status, 401);
});

test('404 for unknown run, service, or foreign host', async () => {
  assert.equal((await get('api--run-nope.sim.test', { cookie: 'ok' })).status, 404);
  assert.equal((await get(`web--${RUN}.sim.test`, { cookie: 'ok' })).status, 404);
  assert.equal((await get('example.com', { cookie: 'ok' })).status, 404);
});

function upgrade(host, cookie) {
  return new Promise((resolve, reject) => {
    const s = net.connect(gwPort, '127.0.0.1');
    let buf = '';
    let sent = false;
    s.on('connect', () => {
      s.write(
        `GET /ws HTTP/1.1\r\nHost: ${host}\r\n${cookie ? `Cookie: ${cookie}\r\n` : ''}Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    s.on('data', (d) => {
      buf += d.toString('latin1');
      if (/^HTTP\/1.1 101/.test(buf) && buf.includes('\r\n\r\n') && !sent) {
        sent = true;
        s.write('ping');
      }
      if (buf.includes('echo:ping') || (!/^HTTP\/1.1 101/.test(buf) && buf.includes('\r\n\r\n'))) {
        s.destroy();
        resolve(buf);
      }
    });
    s.on('error', reject);
  });
}

test('pipes WebSocket upgrades', async () => {
  const buf = await upgrade(`api--${RUN}.sim.test`, 'ok');
  assert.match(buf, /^HTTP\/1.1 101/);
  assert.match(buf, /echo:ping/);
});

test('upgrade 401 and 404', async () => {
  assert.match(await upgrade(`api--${RUN}.sim.test`), /^HTTP\/1.1 401/);
  assert.match(await upgrade('web--' + RUN + '.sim.test', 'ok'), /^HTTP\/1.1 404/);
});

test('off when exposeGatewayPort is unset', async () => {
  const g = createExposeGateway({ config: {} });
  await g.start();
  assert.equal(g.url(), null);
  await g.stop();
});
