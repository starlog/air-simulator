// Generic module stand-in: serves every REST endpoint of a Designer snapshot with sample responses.
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import { BSON, ObjectId } from 'bson';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sampleValue } from '../../../../packages/shared/src/sample.js';

const here = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const MODE = process.env.FIXTURE_MODE || '';
// When set, protocol routes answer 401 unless Authorization is "Bearer <REQUIRE_BEARER>".
const REQUIRE_BEARER = process.env.REQUIRE_BEARER || '';

function loadSnapshot(file) {
  const p = isAbsolute(file) ? file : resolve(here, 'snapshots', file);
  return JSON.parse(readFileSync(p, 'utf8'));
}

/** Same shape as the protocol-designer normalizePath: "{id}" params, no trailing slash. */
function normPath(p) {
  let s = String(p || '/').replace(/:([A-Za-z0-9_]+)/g, '{$1}').replace(/\/+/g, '/');
  if (s.length > 1) s = s.replace(/\/$/, '');
  return s.startsWith('/') ? s : `/${s}`;
}

function globToRegex(sel) {
  const esc = sel.replace(/[.+?^$()|[\]\\]/g, '\\$&').replace(/\{/g, '\\{').replace(/\}/g, '\\}');
  return new RegExp(`^${esc.replace(/\*/g, '[^/]+')}$`);
}

function pathRegex(path) {
  const parts = path.split('/').map((seg) => (/^\{[^}]+\}$/.test(seg) ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  return new RegExp(`^${parts.join('/')}$`);
}

function buildRoutes(snap, filter) {
  const models = snap.spec?.models || [];
  const routes = [];
  for (const ep of snap.spec?.endpoints || []) {
    const key = `${String(ep.method).toUpperCase()} ${normPath(ep.path)}`;
    if (filter && !filter.some((re) => re.test(key))) continue;
    routes.push({ key, method: String(ep.method).toUpperCase(), path: normPath(ep.path), re: pathRegex(normPath(ep.path)), ep, models });
  }
  return routes;
}

const primary = loadSnapshot(process.env.SNAPSHOT_FILE);
let selectors = [];
try { selectors = JSON.parse(process.env.EXTRA_SELECTORS || '[]'); } catch { selectors = []; }
const extra = process.env.EXTRA_SNAPSHOT_FILE ? loadSnapshot(process.env.EXTRA_SNAPSHOT_FILE) : null;

let routes = buildRoutes(primary);
if (extra) {
  const extraRoutes = buildRoutes(extra, selectors.map(globToRegex));
  const keys = new Set(extraRoutes.map((r) => r.key));
  routes = [...extraRoutes, ...routes.filter((r) => !keys.has(r.key))];
}
routes.sort((a, b) => (a.path.match(/\{/g) || []).length - (b.path.match(/\{/g) || []).length);

const urlPath = (u) => { try { return new URL(u).pathname.replace(/\/$/, ''); } catch { return ''; } };
const BASE_PATH = (process.env.BASE_PATH ?? urlPath(primary.spec?.servers?.[0]?.url)).replace(/\/$/, '');

const requests = [];

function resolveRef(node, models) {
  let n = node;
  for (let i = 0; n && n.type === 'ref' && i < 10; i++) n = models.find((m) => m.name === n.ref)?.schema;
  return n;
}

function firstRequired(schema, models) {
  const s = resolveRef(schema, models);
  if (!s) return null;
  if (s.type === 'array') return firstRequired(s.items, models);
  if (s.type === 'object') return (s.properties || []).find((p) => p.required)?.name ?? null;
  return null;
}

function dropRequired(value, schema, models) {
  const s = resolveRef(schema, models);
  if (Array.isArray(value)) return value.map((v) => dropRequired(v, s?.items, models));
  if (value && typeof value === 'object') {
    const name = firstRequired(s, models);
    if (name !== null) { const out = { ...value }; delete out[name]; return out; }
  }
  return value;
}

function wrongType(value, schema, models) {
  const s = resolveRef(schema, models);
  if (Array.isArray(value)) return value.map((v, i) => (i === 0 ? wrongType(v, s?.items, models) : v));
  if (value && typeof value === 'object') {
    const prop = (s?.properties || []).find((p) => ['number', 'integer'].includes(resolveRef(p.schema, models)?.type) && typeof value[p.name] === 'number');
    if (prop) return { ...value, [prop.name]: String(value[prop.name]) };
  }
  return value;
}

function buildResponse(route) {
  const responses = route.ep.responses || [];
  const r = responses.find((x) => /^2\d\d$/.test(String(x.status))) || { status: '200' };
  const status = Number(r.status) || 200;
  if (status === 204 || !r.schema) return { status, type: null, body: null };
  let value = sampleValue(r.schema, route.models);
  if (MODE === 'drop-required') value = dropRequired(value, r.schema, route.models);
  else if (MODE === 'wrong-type') value = wrongType(value, r.schema, route.models);
  return { status, type: r.contentType || 'application/json', body: JSON.stringify(value) };
}

function send(res, status, type, body) {
  res.writeHead(status, type ? { 'content-type': type } : {});
  res.end(body ?? undefined);
}

// ---- Minimal protocol clients for the M4 decoder fixtures (/__mongo, /__redis, /__pg) ----

function splitAddr(value, defPort) {
  const raw = String(value || '').replace(/^[a-z]+:\/\//i, '').replace(/^[^@/]*@/, '').split('/')[0];
  const i = raw.lastIndexOf(':');
  if (i < 0) return { host: raw, port: defPort };
  return { host: raw.slice(0, i), port: Number(raw.slice(i + 1)) || defPort };
}

/** Buffered socket with promise based exact reads. */
function openSocket(host, port, timeoutMs = 5000) {
  return new Promise((resolveConn, rejectConn) => {
    const sock = net.connect({ host, port });
    let buf = Buffer.alloc(0);
    let failure = null;
    let waiter = null;
    const wake = () => { if (waiter) { const w = waiter; waiter = null; w(); } };
    sock.on('data', (c) => { buf = Buffer.concat([buf, c]); wake(); });
    sock.on('error', (e) => { failure = e; wake(); rejectConn(e); });
    sock.on('close', () => { failure ||= new Error('connection closed'); wake(); });
    sock.setTimeout(timeoutMs, () => sock.destroy(new Error('timeout')));
    sock.on('connect', () => resolveConn({
      write: (b) => sock.write(b),
      close: () => sock.destroy(),
      async need(n) {
        while (buf.length < n) {
          if (failure) throw failure;
          await new Promise((r) => { waiter = r; });
        }
      },
      async read(n) {
        await this.need(n);
        const out = buf.subarray(0, n);
        buf = buf.subarray(n);
        return out;
      },
      async readLine() {
        for (;;) {
          const i = buf.indexOf('\r\n');
          if (i >= 0) { const out = buf.subarray(0, i).toString('utf8'); buf = buf.subarray(i + 2); return out; }
          if (failure) throw failure;
          await new Promise((r) => { waiter = r; });
        }
      },
    }));
  });
}

let mongoReq = 1;
async function mongoCommand(cmd) {
  const url = new URL(process.env.MONGO_URL || 'mongodb://store-db:27017/store');
  const { host, port } = splitAddr(process.env.MONGO_URL || 'store-db:27017', 27017);
  const db = decodeURIComponent(url.pathname.replace(/^\//, '')) || 'test';
  const body = BSON.serialize({ ...cmd, $db: db });
  const header = Buffer.alloc(20);
  header.writeInt32LE(header.length + 1 + body.length, 0);
  header.writeInt32LE(mongoReq++, 4);
  header.writeInt32LE(0, 8);
  header.writeInt32LE(2013, 12); // OP_MSG
  header.writeUInt32LE(0, 16); // flagBits
  const sock = await openSocket(host, port);
  try {
    sock.write(Buffer.concat([header, Buffer.from([0]), body]));
    const head = await sock.read(16);
    const len = head.readInt32LE(0);
    const rest = await sock.read(len - 16);
    // flagBits (4) + kind-0 section: 1 byte kind + BSON document
    let off = 4;
    if (rest[off] !== 0) throw new Error(`unexpected OP_MSG section kind ${rest[off]}`);
    off += 1;
    const doc = BSON.deserialize(rest.subarray(off, off + rest.readInt32LE(off)));
    return BSON.EJSON.serialize(doc, { relaxed: true });
  } finally {
    sock.close();
  }
}

async function handleMongo(body) {
  const collection = String(body.collection || '');
  if (!collection) throw new Error('collection required');
  if (body.op === 'insert') {
    const docs = (Array.isArray(body.docs) ? body.docs : []).map((d) => ({ _id: new ObjectId(), ...d }));
    return mongoCommand({ insert: collection, documents: docs });
  }
  if (body.op === 'find') {
    const out = await mongoCommand({ find: collection, filter: body.filter || {} });
    return { ...out, docs: out.cursor?.firstBatch ?? [] };
  }
  throw new Error('op must be find or insert');
}

function respBulk(v) {
  const b = Buffer.from(String(v), 'utf8');
  return Buffer.concat([Buffer.from(`$${b.length}\r\n`), b, Buffer.from('\r\n')]);
}

async function respRead(sock) {
  const line = await sock.readLine();
  const t = line[0];
  const rest = line.slice(1);
  if (t === '+') return rest;
  if (t === '-') return { error: rest };
  if (t === ':') return Number(rest);
  if (t === '$') {
    const n = Number(rest);
    if (n < 0) return null;
    const data = await sock.read(n + 2);
    return data.subarray(0, n).toString('utf8');
  }
  if (t === '*') {
    const n = Number(rest);
    if (n < 0) return null;
    const out = [];
    for (let i = 0; i < n; i++) out.push(await respRead(sock));
    return out;
  }
  throw new Error(`bad RESP type ${t}`);
}

async function handleRedis(body) {
  const cmd = body.cmd;
  if (!Array.isArray(cmd) || cmd.length === 0) throw new Error('cmd must be a non-empty array');
  const { host, port } = splitAddr(process.env.REDIS_ADDR || 'cache:6379', 6379);
  const sock = await openSocket(host, port);
  try {
    sock.write(Buffer.concat([Buffer.from(`*${cmd.length}\r\n`), ...cmd.map(respBulk)]));
    return { reply: await respRead(sock) };
  } finally {
    sock.close();
  }
}

function pgMsg(type, payload) {
  const head = Buffer.alloc(type ? 5 : 4);
  let o = 0;
  if (type) { head.write(type, 0, 'latin1'); o = 1; }
  head.writeInt32BE(payload.length + 4, o);
  return Buffer.concat([head, payload]);
}

async function pgReadMsg(sock) {
  const head = await sock.read(5);
  const len = head.readInt32BE(1);
  return { type: String.fromCharCode(head[0]), data: await sock.read(len - 4) };
}

function pgError(data) {
  const fields = {};
  let i = 0;
  while (i < data.length && data[i] !== 0) {
    const end = data.indexOf(0, i + 1);
    fields[String.fromCharCode(data[i])] = data.subarray(i + 1, end).toString('utf8');
    i = end + 1;
  }
  return fields.M || 'postgres error';
}

async function handlePg(body) {
  const sql = String(body.sql || '');
  if (!sql) throw new Error('sql required');
  const { host, port } = splitAddr(process.env.PG_ADDR || 'pg:5432', 5432);
  const user = process.env.PG_USER || 'postgres';
  const database = process.env.PG_DATABASE || user;
  const sock = await openSocket(host, port);
  try {
    const ver = Buffer.alloc(4);
    ver.writeInt32BE(196608, 0);
    const params = Buffer.from(`user\0${user}\0database\0${database}\0\0`, 'utf8');
    sock.write(pgMsg('', Buffer.concat([ver, params])));
    for (;;) {
      const m = await pgReadMsg(sock);
      if (m.type === 'E') throw new Error(pgError(m.data));
      if (m.type === 'R' && m.data.readInt32BE(0) !== 0) throw new Error(`unsupported auth request ${m.data.readInt32BE(0)} (trust auth only)`);
      if (m.type === 'Z') break;
    }
    sock.write(pgMsg('Q', Buffer.from(`${sql}\0`, 'utf8')));
    let columns = [];
    const rows = [];
    let command = null;
    for (;;) {
      const m = await pgReadMsg(sock);
      if (m.type === 'E') throw new Error(pgError(m.data));
      if (m.type === 'T') {
        const n = m.data.readInt16BE(0);
        columns = [];
        let o = 2;
        for (let i = 0; i < n; i++) {
          const end = m.data.indexOf(0, o);
          columns.push(m.data.subarray(o, end).toString('utf8'));
          o = end + 1 + 18;
        }
      } else if (m.type === 'D') {
        const n = m.data.readInt16BE(0);
        const row = {};
        let o = 2;
        for (let i = 0; i < n; i++) {
          const len = m.data.readInt32BE(o);
          o += 4;
          if (len < 0) row[columns[i]] = null;
          else { row[columns[i]] = m.data.subarray(o, o + len).toString('utf8'); o += len; }
        }
        rows.push(row);
      } else if (m.type === 'C') {
        command = m.data.subarray(0, m.data.length - 1).toString('utf8');
      } else if (m.type === 'Z') break;
    }
    sock.write(pgMsg('X', Buffer.alloc(0)));
    return { columns, rows, command };
  } finally {
    sock.close();
  }
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

const PROBES = { '/__mongo': handleMongo, '/__redis': handleRedis, '/__pg': handlePg };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  const method = (req.method || 'GET').toUpperCase();
  if (PROBES[path] && method === 'POST') {
    try {
      const out = await PROBES[path](await readJson(req));
      send(res, 200, 'application/json', JSON.stringify(out));
    } catch (e) {
      send(res, 502, 'application/json', JSON.stringify({ code: 'probe_failed', message: String(e.message || e) }));
    }
    return;
  }
  if (path === '/__whoami' && method === 'GET') return send(res, 200, 'application/json', JSON.stringify({ hostname: os.hostname() }));
  req.resume();
  if (path === '/__requests') {
    if (method === 'DELETE') { requests.length = 0; return send(res, 204); }
    return send(res, 200, 'application/json', JSON.stringify(requests));
  }
  if (path === '/__crash' && method === 'POST') {
    // Self-inflicted crash (AC-13): answer first, then exit so Docker's on-failure policy applies.
    const n = Number.parseInt(url.searchParams.get('code') ?? '1', 10);
    const code = Number.isInteger(n) && n >= 0 && n <= 255 ? n : 1;
    send(res, 202, 'application/json', JSON.stringify({ crashing: true, code }));
    setTimeout(() => process.exit(code), 50);
    return;
  }
  if (path === '/__tcp' && method === 'POST') {
    // TCP probe: connect to target=host:port, write data, report what was read before close/timeout.
    const target = String(url.searchParams.get('target') || '');
    const i = target.lastIndexOf(':');
    const host = target.slice(0, i);
    const port = Number(target.slice(i + 1));
    if (i <= 0 || !Number.isInteger(port) || port < 1 || port > 65535) {
      return send(res, 400, 'application/json', JSON.stringify({ code: 'bad_target', message: 'target must be host:port' }));
    }
    const data = Buffer.from(url.searchParams.get('data') ?? '', 'utf8');
    const timeoutMs = Math.max(1, Number(url.searchParams.get('timeoutMs')) || 2000);
    const chunks = [];
    let done = false;
    const sock = net.connect({ host, port });
    const finish = (error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      const buf = Buffer.concat(chunks);
      const out = { bytesOut: data.length, bytesIn: buf.length, hex: buf.toString('hex') };
      if (error) out.error = String(error.message || error);
      send(res, 200, 'application/json', JSON.stringify(out));
    };
    const timer = setTimeout(() => finish(), timeoutMs);
    sock.on('connect', () => { sock.write(data); });
    sock.on('data', (c) => chunks.push(c));
    sock.on('end', () => finish());
    sock.on('close', () => finish());
    sock.on('error', (e) => finish(e));
    return;
  }
  if (path === '/health') return send(res, 200, 'text/plain', 'ok');
  if (path === '/.well-known/air-meta' && process.env.META_JSON) return send(res, 200, 'application/json', process.env.META_JSON);
  requests.push({ method, path, headers: req.headers, time: new Date().toISOString() });
  const rel = BASE_PATH && path.startsWith(BASE_PATH) ? path.slice(BASE_PATH.length) || '/' : BASE_PATH ? null : path;
  const route = rel === null ? null : routes.find((x) => x.method === method && x.re.test(rel.length > 1 ? rel.replace(/\/$/, '') : rel));
  if (!route) return send(res, 404, 'application/json', JSON.stringify({ code: 'not_found', message: `no route for ${method} ${path}` }));
  if (REQUIRE_BEARER && req.headers.authorization !== `Bearer ${REQUIRE_BEARER}`) {
    return send(res, 401, 'application/json', JSON.stringify({ code: 'unauthorized', message: 'missing or invalid bearer token' }));
  }
  const out = buildResponse(route);
  send(res, out.status, out.type, out.body);
});

server.listen(PORT, () => console.log(`module-stub listening on ${PORT} base=${BASE_PATH || '/'} routes=${routes.length} mode=${MODE || 'normal'}`));

// Exit promptly on docker stop (PID 1 gets no default SIGTERM handling).
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => process.exit(0));
