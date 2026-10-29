// Generic module stand-in: serves every REST endpoint of a Designer snapshot with sample responses.
import http from 'node:http';
import net from 'node:net';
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

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  const method = (req.method || 'GET').toUpperCase();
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
