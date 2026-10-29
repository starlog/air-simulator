// JSON-RPC 2.0 stand-in for Wallet Ledger RPC: answers every snapshot method with its result sample.
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sampleValue } from '../../../../packages/shared/src/sample.js';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 7000);
const file = process.env.SNAPSHOT_FILE;
const snapPath = isAbsolute(file) ? file : resolve(here, 'snapshots', file);
const spec = JSON.parse(readFileSync(snapPath, 'utf8')).spec || {};
const models = spec.models || [];
const methods = new Map((spec.methods || []).map((m) => [m.name, m]));
const urlPath = (u) => { try { return new URL(u).pathname.replace(/\/$/, ''); } catch { return ''; } };
const RPC_PATH = process.env.RPC_PATH || urlPath(spec.servers?.[0]?.url) || '/rpc';

const requests = [];

function answer(msg) {
  const isObj = msg && typeof msg === 'object' && !Array.isArray(msg);
  const hasId = isObj && Object.prototype.hasOwnProperty.call(msg, 'id');
  const id = hasId ? msg.id : null;
  if (!isObj || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
  }
  const m = methods.get(msg.method);
  if (!hasId) return null; // notification: no response
  if (!m) return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
  const result = m.result?.schema ? sampleValue(m.result.schema, models) : null;
  return { jsonrpc: '2.0', id, result };
}

function send(res, status, type, body) {
  res.writeHead(status, type ? { 'content-type': type } : {});
  res.end(body ?? undefined);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname.replace(/\/$/, '') || '/';
  const method = (req.method || 'GET').toUpperCase();
  if (path === '/health') { req.resume(); return send(res, 200, 'text/plain', 'ok'); }
  if (path === '/__requests') {
    req.resume();
    if (method === 'DELETE') { requests.length = 0; return send(res, 204); }
    return send(res, 200, 'application/json', JSON.stringify(requests));
  }
  if (path !== RPC_PATH || method !== 'POST') { req.resume(); return send(res, 404, 'application/json', JSON.stringify({ code: 'not_found' })); }
  const parts = [];
  req.on('data', (c) => parts.push(c));
  req.on('end', () => {
    const text = Buffer.concat(parts).toString('utf8');
    let body;
    try { body = JSON.parse(text); } catch {
      return send(res, 200, 'application/json', JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }));
    }
    requests.push({ method, path, headers: req.headers, body, time: new Date().toISOString() });
    if (Array.isArray(body)) {
      if (body.length === 0) return send(res, 200, 'application/json', JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }));
      const out = body.map(answer).filter((x) => x !== null);
      return out.length ? send(res, 200, 'application/json', JSON.stringify(out)) : send(res, 204);
    }
    const out = answer(body);
    return out ? send(res, 200, 'application/json', JSON.stringify(out)) : send(res, 204);
  });
});

server.listen(PORT, () => console.log(`rpc-stub listening on ${PORT} path=${RPC_PATH} methods=${methods.size}`));

// Exit promptly on docker stop (PID 1 gets no default SIGTERM handling).
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
