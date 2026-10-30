// Fleet Dispatch Realtime API (S 1.0.0) stand-in: a WebSocket server for every channel of a Designer snapshot.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { wrapEnvelope, wireSettings } from 'protocol-designer/wire';
import { sampleValue } from '../../../../packages/shared/src/sample.js';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 9000);
// When set, `hello` must carry this token; unset accepts any token.
const EXPECTED_TOKEN = process.env.WS_EXPECTED_TOKEN || undefined;
const file = process.env.SNAPSHOT_FILE || 'fleet-dispatch-realtime-api@1.0.0.json';
const snap = JSON.parse(readFileSync(isAbsolute(file) ? file : resolve(here, 'snapshots', file), 'utf8'));
const models = snap.spec?.models || [];
const wire = wireSettings(snap.spec);
const urlPath = (u) => { try { return new URL(u).pathname.replace(/\/$/, ''); } catch { return ''; } };
const BASE_PATH = (process.env.BASE_PATH ?? urlPath(snap.spec?.servers?.[0]?.url)).replace(/\/$/, '');

const channels = (snap.spec?.channels || []).map((c) => {
  const parts = c.address.split('/').map((seg) => (/^\{[^}]+\}$/.test(seg) ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  return { ...c, re: new RegExp(`^${BASE_PATH}${parts.join('/')}$`) };
});

/** Recorded client messages: [{ channel, type, data }]. */
const messages = [];

function send(res, status, type, body) {
  res.writeHead(status, type ? { 'content-type': type } : {});
  res.end(body ?? undefined);
}

const server = http.createServer((req, res) => {
  const path = new URL(req.url, 'http://x').pathname;
  req.resume();
  if (path === '/__messages') {
    if (req.method === 'DELETE') { messages.length = 0; return send(res, 204); }
    return send(res, 200, 'application/json', JSON.stringify(messages));
  }
  if (path === '/health') return send(res, 200, 'text/plain', 'ok');
  return send(res, 404, 'application/json', JSON.stringify({ code: 'not_found', message: `no route for ${req.method} ${path}` }));
});

const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const path = new URL(req.url, 'http://x').pathname;
  const channel = channels.find((c) => c.re.test(path));
  if (!channel) {
    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    return socket.destroy();
  }
  wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, channel));
});

function frame(channel, name, payload) {
  return JSON.stringify(wrapEnvelope(name, payload, wire));
}

function onConnection(ws, channel) {
  const byName = (name) => channel.messages.find((m) => m.name === name);
  const push = (name, payload) => { if (ws.readyState === ws.OPEN) ws.send(frame(channel, name, payload)); };

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    const type = msg?.[wire.typeField];
    const data = msg?.[wire.dataField];
    messages.push({ channel: channel.address, type, data });
    // Token enforcement (opt-in): a `hello` (on any channel) with a wrong or missing token is answered with the
    // protocol's `connectionError` (UNAUTHORIZED) and the socket is closed with 4401 'invalid-token'.
    if (EXPECTED_TOKEN !== undefined && type === 'hello' && data?.token !== EXPECTED_TOKEN) {
      const errDef = byName('connectionError');
      if (errDef) push('connectionError', { code: 'UNAUTHORIZED', message: 'invalid token', requestId: typeof data?.requestId === 'string' ? data.requestId : null });
      ws.close(4401, 'invalid-token');
      return;
    }
    const def = byName(type);
    if (!def || def.direction !== 'client') return;
    if (def.reply) {
      const reply = byName(def.reply);
      if (reply) {
        const payload = sampleValue(reply.payload, models);
        // Echo the correlation id of the request when the reply carries one.
        if (payload && typeof payload === 'object' && 'requestId' in payload && data && typeof data.requestId === 'string') payload.requestId = data.requestId;
        push(def.reply, payload);
      }
    }
    if (channel.address === '/trips/{tripId}' && type === 'watchTrip') {
      const loc = byName('driverLocation');
      if (loc) {
        const payload = sampleValue(loc.payload, models);
        if (payload?.position && typeof payload.position === 'object') payload.position.accuracyM = 12.7;
        push('driverLocation', payload);
      }
    }
  });
}

server.listen(PORT, () => console.log(`ws-stub listening on ${PORT} base=${BASE_PATH || '/'} channels=${channels.length}`));

// Exit promptly on docker stop (PID 1 gets no default SIGTERM handling).
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
