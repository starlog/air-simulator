// Protocol kinds of the topology diagrams (components/Topology.jsx, components/ContainerTopology.jsx).
//
// Peers metrics have no protocol dimension, so a link's protocol is derived from its CALLEE: the type of the serve(s)
// of the service the link points to. Pure module (no JSX, no CSS import): the colours are the CSS variables
// --proto-* of topology.css, the pill text is a short tag so colour is never the only signal.

const arr = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v));

const kind = (id, tag, ko, en) => ({ id, tag, ko, en, cssVar: `--proto-${id}`, cssClass: `proto-${id}` });

/** Every kind a link can have, in legend order. */
export const PROTOCOL_KINDS = {
  rest: kind('rest', 'REST', 'REST', 'REST'),
  jsonrpc: kind('jsonrpc', 'RPC', 'JSON-RPC', 'JSON-RPC'),
  websocket: kind('websocket', 'WS', 'WebSocket', 'WebSocket'),
  http: kind('http', 'HTTP', 'HTTP', 'HTTP'),
  tcp: kind('tcp', 'TCP', 'TCP', 'TCP'),
  mixed: kind('mixed', 'MIX', '복합', 'Mixed'),
  unknown: kind('unknown', 'ETC', '기타', 'Other'),
};
export const KIND_IDS = Object.keys(PROTOCOL_KINDS);

const langOf = (lang) => (lang === 'en' ? 'en' : 'ko');
const known = (k) => (PROTOCOL_KINDS[k] ? k : 'unknown');

/** Label of a kind in the given language ('ko' | 'en'). */
export const kindLabel = (k, lang) => PROTOCOL_KINDS[known(k)][langOf(lang)];
/** Short text tag of a kind ('REST', 'RPC', 'WS', ...). */
export const kindTag = (k) => PROTOCOL_KINDS[known(k)].tag;

/** Canonical form of a protocol type: spellings of the Designer / plans merge, any other type stays itself. */
function normType(type) {
  const v = str(type).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (v === 'rest' || v === 'openapi') return 'rest';
  if (v === 'jsonrpc' || v === 'rpc') return 'jsonrpc';
  if (v === 'websocket' || v === 'ws' || v === 'asyncapi') return 'websocket';
  return v;
}

/** Kind of a protocol type string; a type without a kind of its own is 'unknown' (shown as 기타 / Other). */
export function kindOfType(type) {
  const v = normType(type);
  return ['rest', 'jsonrpc', 'websocket', 'http', 'tcp'].includes(v) ? v : 'unknown';
}

/**
 * Protocols a service serves: [{ name, type, kind, resolved }], from the run's service document, else the run config,
 * else the layout node. `resolved` is false when the type of a named protocol could not be determined.
 */
export function protocolsOfService(run, serviceId, layout) {
  const id = str(serviceId);
  const doc = arr(run?.services).find((s) => str(s?.serviceId) === id);
  const cfg = arr(run?.config?.services).find((s) => str(s?.id) === id);
  const node = arr(layout?.topology?.nodes).find((n) => str(n?.serviceId) === id);
  const items = [arr(doc?.serves), arr(cfg?.serves), arr(node?.protocols)].find((list) => list.length) || [];
  const catalog = arr(run?.protocols);
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const rec = typeof item === 'string' ? { protocol: item } : item || {};
    const name = str(rec.name) || str(rec.protocol);
    const ref = catalog.find((p) => (rec.protocolId && p?.protocolId === rec.protocolId) || (name && p?.name === name));
    const plain = ['http', 'tcp'].includes(name.toLowerCase()) ? name.toLowerCase() : '';
    const type = str(rec.type) || str(ref?.type) || plain;
    if (!name && !type) continue;
    const key = `${name}\u0000${normType(type)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, type, kind: type ? kindOfType(type) : 'unknown', resolved: !!type });
  }
  return out;
}

/**
 * Kind of a service as a callee: its single protocol type, 'mixed' when it serves several different types (or a known
 * type next to a protocol whose type cannot be determined), 'unknown' when there is no data.
 */
export function kindOfService(run, serviceId, layout) {
  const list = protocolsOfService(run, serviceId, layout);
  const types = new Set(list.filter((p) => p.resolved).map((p) => normType(p.type)));
  if (!types.size) return 'unknown';
  if (types.size > 1 || list.some((p) => !p.resolved)) return 'mixed';
  return list[0].kind;
}

/** 'Order API (REST), Payment RPC (JSON-RPC)'; a plain serve is just 'HTTP'; no data gives the label of the kind. */
export function protocolText(list, k, lang) {
  const parts = arr(list).map((p) => {
    if (!p.resolved) return p.name;
    const label = p.kind === 'unknown' ? str(p.type) : kindLabel(p.kind, lang);
    return !p.name || p.name.toLowerCase() === str(p.type).toLowerCase() ? label : `${p.name} (${label})`;
  });
  const unique = [...new Set(parts.filter(Boolean))];
  return unique.length ? unique.join(', ') : kindLabel(k, lang);
}

/** Hash of the page of a protocol version (pages/ProtocolPage.jsx). */
export const protocolHref = (ref, version) => `#/protocols/${encodeURIComponent(ref)}/versions/${encodeURIComponent(version)}`;

/** Services of a run: the layout nodes, the run's service documents and its topology (never the driver). */
function serviceIds(run, layout) {
  const ids = new Set();
  for (const n of arr(layout?.topology?.nodes)) ids.add(str(n?.serviceId));
  for (const s of arr(run?.services)) if (s?.role !== 'driver') ids.add(str(s?.serviceId));
  for (const s of arr(run?.topology?.services)) ids.add(str(s?.serviceId));
  ids.delete('');
  ids.delete('driver');
  return [...ids];
}

/**
 * Legend rows: the kinds present in this run, in PROTOCOL_KINDS order. A kind present is the kind of one of the
 * services, so every colour a link can have is listed. [{ kind, label, names, text }], text = 'REST · Order API'.
 */
export function protocolLegend(run, layout, lang) {
  const names = new Map();
  for (const id of serviceIds(run, layout)) {
    const k = kindOfService(run, id, layout);
    if (!names.has(k)) names.set(k, new Set());
    for (const p of protocolsOfService(run, id, layout)) {
      if (p.name && p.name.toLowerCase() !== str(p.type).toLowerCase()) names.get(k).add(p.name);
    }
  }
  return KIND_IDS.filter((k) => names.has(k)).map((k) => {
    const label = kindLabel(k, lang);
    const list = [...names.get(k)];
    return { kind: k, label, names: list, text: list.length ? `${label} · ${list.join(', ')}` : label };
  });
}

/** Error rate of a pill ('5.1%', '<0.1%'). */
export function errorRateText(rate) {
  const pct = (Number(rate) || 0) * 100;
  if (pct > 0 && pct < 0.1) return '<0.1%';
  return `${Math.round(pct * 10) / 10}%`;
}

/** Pill text without the markup: 'REST 59', with errors 'REST 59 · 5.1%'. */
export function pillText(k, count, errorRate = 0) {
  const base = `${kindTag(k)} ${count}`;
  return errorRate > 0 ? `${base} · ${errorRateText(errorRate)}` : base;
}

export const PILL_H = 17;

/** Width (px) of a pill: the 11px semi-bold tag is wider than the tabular digits. Used for every collision check. */
export function pillWidth(k, count, errorRate = 0) {
  const tag = kindTag(k).length;
  return Math.ceil(tag * 7.6 + (pillText(k, count, errorRate).length - tag) * 6.4 + 14);
}
