// DNS stub (§X12): answers the run's service names with the proxy IP, NXDOMAIN (+ one dns event) for anything else.
import dgram from 'node:dgram';
import net from 'node:net';
import { uuidv7 } from '@airsim/shared/events';

/** TTL (seconds) of every positive answer. */
export const DNS_TTL = 5;

export const TYPE_A = 1;
export const TYPE_AAAA = 28;
const CLASS_IN = 1;

export const RCODE = Object.freeze({ NOERROR: 0, FORMERR: 1, SERVFAIL: 2, NXDOMAIN: 3, NOTIMP: 4 });
const RCODE_NAMES = Object.freeze(['NOERROR', 'FORMERR', 'SERVFAIL', 'NXDOMAIN', 'NOTIMP']);
const TYPE_NAMES = Object.freeze({ 1: 'A', 2: 'NS', 5: 'CNAME', 6: 'SOA', 12: 'PTR', 15: 'MX', 16: 'TXT', 28: 'AAAA', 33: 'SRV', 65: 'HTTPS', 255: 'ANY' });

const HEADER_BYTES = 12;
const FLAG_QR = 0x8000;
const FLAG_AA = 0x0400;
const FLAG_RD = 0x0100;

const resolve = (x) => (typeof x === 'function' ? x() : x);

/**
 * Human-readable name of a DNS record type ('A', 'AAAA', or 'TYPE<n>').
 * @param {number} type
 * @returns {string}
 */
export function typeName(type) {
  return TYPE_NAMES[type] || `TYPE${type}`;
}

/**
 * Normalizes a DNS name for lookup: lower case, no trailing dot.
 * @param {string} name
 * @returns {string}
 */
export function normalizeName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/\.+$/, '');
}

/**
 * Reads a (possibly compressed) domain name.
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {{ name: string, end: number }} `end` is the offset after the name in the original position.
 * @throws {Error} on malformed names.
 */
function readName(buf, offset) {
  const labels = [];
  let pos = offset;
  let end = -1;
  let jumps = 0;
  let total = 0;
  for (;;) {
    if (pos >= buf.length) throw new Error('name out of bounds');
    const len = buf[pos];
    if (len === 0) {
      if (end < 0) end = pos + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error('pointer out of bounds');
      if (++jumps > 16) throw new Error('compression loop');
      if (end < 0) end = pos + 2;
      pos = ((len & 0x3f) << 8) | buf[pos + 1];
      continue;
    }
    if ((len & 0xc0) !== 0) throw new Error('unsupported label type');
    if (pos + 1 + len > buf.length) throw new Error('label out of bounds');
    total += len + 1;
    if (total > 255) throw new Error('name too long');
    labels.push(buf.toString('latin1', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return { name: labels.join('.'), end };
}

/**
 * Parses the header and first question of a DNS query message.
 * @param {Buffer} buf
 * @returns {{ id: number, flags: number, opcode: number, isResponse: boolean, qdcount: number,
 *   question: { name: string, type: number, class: number, raw: Buffer } | null }}
 * @throws {Error} when the message is shorter than a header (cannot even be answered).
 */
export function parseQuery(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_BYTES) throw new Error('short message');
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qdcount = buf.readUInt16BE(4);
  const out = { id, flags, opcode: (flags >> 11) & 0x0f, isResponse: (flags & FLAG_QR) !== 0, qdcount, question: null };
  if (qdcount < 1) return out;
  try {
    const { name, end } = readName(buf, HEADER_BYTES);
    if (end + 4 > buf.length) return out;
    const type = buf.readUInt16BE(end);
    const klass = buf.readUInt16BE(end + 2);
    // Question bytes are echoed verbatim (keeps 0x20 case randomization intact).
    out.question = { name, type, class: klass, raw: Buffer.from(buf.subarray(HEADER_BYTES, end + 4)) };
  } catch {
    out.question = null;
  }
  return out;
}

/**
 * Encodes a DNS name without compression.
 * @param {string} name
 * @returns {Buffer}
 */
export function encodeName(name) {
  const parts = normalizeName(name).split('.').filter(Boolean);
  const chunks = [];
  for (const p of parts) {
    const b = Buffer.from(p, 'latin1');
    if (b.length > 63) throw new Error(`label too long: ${p}`);
    chunks.push(Buffer.from([b.length]), b);
  }
  chunks.push(Buffer.from([0]));
  return Buffer.concat(chunks);
}

/**
 * Builds a DNS response for a parsed query.
 * @param {object} query parseQuery() result.
 * @param {{ rcode?: number, answers?: Array<{ type: number, address: string, ttl?: number }> }} [opts]
 * @returns {Buffer}
 */
export function encodeResponse(query, { rcode = RCODE.NOERROR, answers = [] } = {}) {
  const q = query?.question || null;
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt16BE((query?.id ?? 0) & 0xffff, 0);
  const opcode = (query?.opcode ?? 0) & 0x0f;
  const rd = (query?.flags ?? 0) & FLAG_RD;
  header.writeUInt16BE(FLAG_QR | (opcode << 11) | FLAG_AA | rd | (rcode & 0x0f), 2);
  header.writeUInt16BE(q ? 1 : 0, 4);
  const records = [];
  if (q) {
    for (const a of answers) {
      let rdata;
      if (a.type === TYPE_A && net.isIPv4(a.address)) rdata = Buffer.from(a.address.split('.').map(Number));
      else if (a.type === TYPE_AAAA && net.isIPv6(a.address)) rdata = ipv6Bytes(a.address);
      else continue;
      const rr = Buffer.alloc(12);
      rr.writeUInt16BE(0xc000 | HEADER_BYTES, 0); // pointer to the question name
      rr.writeUInt16BE(a.type, 2);
      rr.writeUInt16BE(CLASS_IN, 4);
      rr.writeUInt32BE((a.ttl ?? DNS_TTL) >>> 0, 6);
      rr.writeUInt16BE(rdata.length, 10);
      records.push(rr, rdata);
    }
  }
  header.writeUInt16BE(records.length / 2, 6);
  return Buffer.concat([header, ...(q ? [q.raw] : []), ...records]);
}

function ipv6Bytes(address) {
  let a = address;
  const v4 = a.match(/(\d+\.\d+\.\d+\.\d+)$/);
  let tail = [];
  if (v4) {
    tail = v4[1].split('.').map(Number);
    a = `${a.slice(0, -v4[1].length)}0:0`;
  }
  const [head, rest] = a.split('::');
  const h = head ? head.split(':') : [];
  const r = rest !== undefined && rest !== '' ? rest.split(':') : [];
  const fill = a.includes('::') ? new Array(8 - h.length - r.length).fill('0') : [];
  const groups = [...h, ...fill, ...r].map((g) => parseInt(g || '0', 16));
  const out = Buffer.alloc(16);
  groups.forEach((g, i) => out.writeUInt16BE(g & 0xffff, i * 2));
  if (tail.length) Buffer.from(tail).copy(out, 12);
  return out;
}

/**
 * Lookup table of the plan's stub names (`plan.system.dnsStub.names`), normalized.
 * @param {object} plan
 * @returns {Map<string, string>} name -> IP
 */
export function namesOf(plan) {
  const names = plan?.system?.dnsStub?.names;
  const map = new Map();
  if (!names || typeof names !== 'object') return map;
  for (const [k, v] of Object.entries(names)) {
    const key = normalizeName(k);
    if (key && typeof v === 'string' && net.isIP(v)) map.set(key, v);
  }
  return map;
}

/**
 * IP of a name in a names table: the exact entry, else the closest wildcard entry `*.<suffix>` (M4 §X8: allowed
 * external hosts such as `*.example.com` cover every name below `example.com`, not `example.com` itself).
 * @param {Map<string, string>} names
 * @param {string} name normalized name.
 * @returns {string|undefined}
 */
export function lookupName(names, name) {
  const exact = names.get(name);
  if (exact) return exact;
  const labels = String(name || '').split('.');
  for (let i = 1; i < labels.length; i += 1) {
    const ip = names.get(`*.${labels.slice(i).join('.')}`);
    if (ip) return ip;
  }
  return undefined;
}

/**
 * Answers one query against a names table (exact names and `*.` wildcards, see lookupName).
 * @param {object} query parseQuery() result.
 * @param {Map<string, string>} names
 * @returns {{ rcode: number, answers: object[], name: string|null, known: boolean }}
 */
export function answerQuery(query, names) {
  if (query.opcode !== 0) return { rcode: RCODE.NOTIMP, answers: [], name: null, known: false };
  const q = query.question;
  if (!q) return { rcode: RCODE.FORMERR, answers: [], name: null, known: false };
  const name = normalizeName(q.name);
  const ip = lookupName(names, name);
  if (!ip) return { rcode: RCODE.NXDOMAIN, answers: [], name, known: false };
  const answers = [];
  if (q.class === CLASS_IN || q.class === 255) {
    if (q.type === TYPE_A && net.isIPv4(ip)) answers.push({ type: TYPE_A, address: ip, ttl: DNS_TTL });
    else if (q.type === TYPE_AAAA && net.isIPv6(ip)) answers.push({ type: TYPE_AAAA, address: ip, ttl: DNS_TTL });
  }
  // Other types (or an address family the IP does not have) → empty NOERROR.
  return { rcode: RCODE.NOERROR, answers, name, known: true };
}

/**
 * Builds the `kind: 'dns'` event of a blocked (unknown) name.
 * @param {object} info { runId, serviceId, name, type, client, planRevision }
 * @returns {object}
 */
export function blockedEvent({ runId, serviceId, name, type, client, planRevision = null }) {
  const now = new Date();
  return {
    _id: uuidv7(),
    phase: 'complete',
    runId,
    serviceId,
    ts: now,
    endTs: now,
    kind: 'dns',
    system: false,
    direction: 'egress',
    peer: { from: serviceId, to: name },
    traceId: uuidv7(),
    spanId: uuidv7(),
    protocolId: null,
    protocolType: 'dns',
    operationKey: null,
    routeKey: null,
    classification: 'unknown',
    decision: 'reject',
    decidedBy: 'policy',
    declared: false,
    decisionReason: 'egress-blocked',
    planRevision,
    dns: { name, type: typeName(type), rcode: 'NXDOMAIN', client: client ?? null },
    error: { code: 'egress-blocked', message: `name "${name}" is not a service of this run` },
    timing: { totalMs: 0, upstreamMs: 0, simulatedDelayMs: 0 },
  };
}

/**
 * Starts the UDP DNS stub (§X12).
 *
 * Names come from the current plan (`deps.plan`: a plan, a liveRef or a getter) on every query, so plan
 * updates apply immediately. Unknown names get NXDOMAIN and one `kind: 'dns'` event (enqueued to
 * `deps.ingest` and recorded in `deps.metrics`); repeated queries of the same unknown name within `dedupeMs`
 * (A + AAAA lookups, resolver retries) produce a single event.
 *
 * @param {object} deps { cfg: { runId, serviceId }, plan, ingest?, metrics?, log? }
 * @param {object} [options] { host (bind address, required), port = 53, dedupeMs = 2000 }
 * @returns {Promise<{ address: string, port: number, close: () => Promise<void>, stats: () => object }>}
 *   Rejects with the bind error (e.g. code EACCES / EADDRNOTAVAIL).
 */
export function startDnsStub(deps, options = {}) {
  const cfg = deps?.cfg || {};
  const host = options.host;
  const port = options.port ?? 53;
  const dedupeMs = options.dedupeMs ?? 2000;
  const log = deps?.log || (() => {});
  if (!host) return Promise.reject(Object.assign(new Error('dns stub needs a bind address'), { code: 'no-address' }));
  const family = net.isIPv6(host) ? 'udp6' : 'udp4';
  const socket = dgram.createSocket({ type: family });
  const recent = new Map(); // name -> last event ms
  const counts = { queries: 0, answered: 0, nxdomain: 0, events: 0, errors: 0 };
  let cachePlan;
  let cacheNames = new Map();

  function currentNames() {
    const plan = resolve(deps.plan);
    if (plan !== cachePlan) {
      cachePlan = plan;
      cacheNames = namesOf(plan);
    }
    return { plan, names: cacheNames };
  }

  function shouldEmit(name) {
    if (!(dedupeMs > 0)) return true;
    const now = Date.now();
    const last = recent.get(name);
    if (last !== undefined && now - last < dedupeMs) return false;
    recent.set(name, now);
    if (recent.size > 1024) {
      for (const [k, t] of recent) if (now - t >= dedupeMs) recent.delete(k);
    }
    return true;
  }

  function onMessage(msg, rinfo) {
    let query;
    try {
      query = parseQuery(msg);
    } catch {
      counts.errors += 1;
      return; // not even a header: nothing to answer
    }
    if (query.isResponse) return;
    counts.queries += 1;
    let reply;
    try {
      const { plan, names } = currentNames();
      const result = answerQuery(query, names);
      reply = encodeResponse(query, result);
      if (result.rcode === RCODE.NXDOMAIN) {
        counts.nxdomain += 1;
        if (result.name && shouldEmit(result.name)) {
          const ev = blockedEvent({
            runId: cfg.runId,
            serviceId: cfg.serviceId,
            name: result.name,
            type: query.question?.type,
            client: rinfo?.address,
            planRevision: plan?.revision ?? null,
          });
          counts.events += 1;
          try {
            deps.ingest?.enqueue?.(ev);
          } catch {
            // ingest failures never break DNS answers
          }
          try {
            deps.metrics?.record?.(ev);
          } catch {
            // ignore
          }
        }
      } else if (result.rcode === RCODE.NOERROR) {
        counts.answered += 1;
      }
    } catch (err) {
      counts.errors += 1;
      log(`dns-stub-error: ${err?.message || err}`);
      reply = encodeResponse(query, { rcode: RCODE.SERVFAIL });
    }
    socket.send(reply, rinfo.port, rinfo.address, () => {});
  }

  return new Promise((resolveStart, rejectStart) => {
    let started = false;
    socket.on('error', (err) => {
      if (!started) {
        rejectStart(err);
        try {
          socket.close();
        } catch {
          // already closed
        }
        return;
      }
      counts.errors += 1;
      log(`dns-stub-error: ${err?.code || err?.message || err}`);
    });
    socket.on('message', onMessage);
    socket.bind({ address: host, port, exclusive: true }, () => {
      started = true;
      const addr = socket.address();
      let closing = null;
      resolveStart({
        address: addr.address,
        port: addr.port,
        stats: () => ({ ...counts }),
        close() {
          if (!closing) {
            closing = new Promise((done) => {
              try {
                socket.close(() => done());
              } catch {
                done();
              }
            });
          }
          return closing;
        },
      });
    });
  });
}

/** Name of an rcode (for logs/tests). */
export function rcodeName(rcode) {
  return RCODE_NAMES[rcode] || `RCODE${rcode}`;
}
