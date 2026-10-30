// TLS support of the proxy (docs/m4-contracts.md §X7/§X9, §K2, spikes/m4-network/RESULTS.md A and D):
// TLS files from AIRSIM_TLS_DIR, SNI → certificate contexts, ClientHello / ServerHello parsing (reused by the
// external egress, §X8), and TLS terminators that hand decrypted sockets to the normal HTTP servers.
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';

/** Run CA certificate file name in the TLS directory. */
export const CA_FILE = 'ca.pem';
/** Size of a TLS record header (type, legacy version, length). */
export const TLS_RECORD_HEADER = 5;
/** TLS record content type of handshake messages (first byte of every ClientHello). */
export const TLS_HANDSHAKE = 0x16;
/** Largest first record accepted while waiting for a ClientHello (2^14 payload + header, RFC 8446 §5.1). */
export const MAX_CLIENT_HELLO_BYTES = TLS_RECORD_HEADER + 16384;
/** A connection that sent no complete ClientHello within this time is decided with what it sent. */
export const HELLO_TIMEOUT_MS = 10000;
/** TLS info `{ sni, version, mode }` of a terminated socket (set on the TLSSocket by the terminators). */
export const TLS_INFO = Symbol.for('airsim.tlsInfo');
/** Remote address recorded on the raw socket (a TLSSocket may have none when its handshake fails, §K2 D). */
export const PEER_ADDRESS = Symbol.for('airsim.peerAddress');

const VERSION_NAMES = new Map([
  [0x0300, 'SSLv3'],
  [0x0301, 'TLSv1'],
  [0x0302, 'TLSv1.1'],
  [0x0303, 'TLSv1.2'],
  [0x0304, 'TLSv1.3'],
]);

/** Protocol name of a TLS version code ('TLSv1.3' for 0x0304), null when unknown. */
export function tlsVersionName(code) {
  return VERSION_NAMES.get(code) ?? null;
}

/** Bounds-checked reader over one buffer (throws RangeError past `end`). */
function reader(buf, start, end) {
  let o = start;
  const need = (n) => {
    if (o + n > end) throw new RangeError('truncated');
  };
  return {
    get offset() {
      return o;
    },
    u8() {
      need(1);
      return buf[o++];
    },
    u16() {
      need(2);
      const v = buf.readUInt16BE(o);
      o += 2;
      return v;
    },
    u24() {
      need(3);
      const v = (buf[o] << 16) | (buf[o + 1] << 8) | buf[o + 2];
      o += 3;
      return v;
    },
    skip(n) {
      need(n);
      o += n;
    },
    bytes(n) {
      need(n);
      const b = buf.subarray(o, o + n);
      o += n;
      return b;
    },
  };
}

/**
 * Parses the server_name of a TLS ClientHello (§X7 passthrough, §X8 external egress). The whole first TLS record is
 * needed (a Node 22 ClientHello is ~1.6 KB, more than one TCP segment, §K2): until then the result is
 * `{ complete: false }`. Never throws.
 * @param {Buffer} buf Bytes received from the client so far.
 * @returns {{ complete: boolean, tls: boolean, sni: string|null, helloBytes?: number, error?: string }}
 *   `tls` false when the first byte is not a TLS handshake record (plain protocol, decided after one byte);
 *   `sni` lower-cased host name or null (no SNI extension, or an error); `helloBytes` = 5 + record length.
 */
export function parseClientHelloSni(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length < 1) return { complete: false, tls: false, sni: null };
  if (b[0] !== TLS_HANDSHAKE) return { complete: true, tls: false, sni: null, error: 'not-handshake' };
  if (b.length < TLS_RECORD_HEADER) return { complete: false, tls: true, sni: null };
  const recLen = b.readUInt16BE(3);
  const helloBytes = TLS_RECORD_HEADER + recLen;
  if (helloBytes > MAX_CLIENT_HELLO_BYTES) return { complete: true, tls: true, sni: null, error: 'record-too-large' };
  if (b.length < helloBytes) return { complete: false, tls: true, sni: null };
  try {
    const r = reader(b, TLS_RECORD_HEADER, helloBytes);
    if (r.u8() !== 0x01) return { complete: true, tls: true, sni: null, helloBytes, error: 'not-client-hello' };
    r.u24(); // handshake length (a ClientHello split over records is parsed as far as the first record goes)
    r.skip(2 + 32); // legacy_version + random
    r.skip(r.u8()); // legacy_session_id
    r.skip(r.u16()); // cipher_suites
    r.skip(r.u8()); // legacy_compression_methods
    if (r.offset >= helloBytes) return { complete: true, tls: true, sni: null, helloBytes };
    const extLen = r.u16();
    const extEnd = Math.min(r.offset + extLen, helloBytes);
    while (r.offset + 4 <= extEnd) {
      const type = r.u16();
      const len = r.u16();
      if (type !== 0x0000) {
        r.skip(len);
        continue;
      }
      // server_name: ServerNameList { NameType name_type; opaque HostName<1..2^16-1> }
      const ext = reader(b, r.offset, r.offset + len);
      const listEnd = ext.offset + 2 + ext.u16();
      while (ext.offset + 3 <= listEnd) {
        const nameType = ext.u8();
        const name = ext.bytes(ext.u16());
        if (nameType === 0) {
          const sni = name.toString('latin1').toLowerCase();
          // eslint-disable-next-line no-control-regex
          if (!sni || /[^\x21-\x7e]/.test(sni)) return { complete: true, tls: true, sni: null, helloBytes, error: 'bad-sni' };
          return { complete: true, tls: true, sni, helloBytes };
        }
      }
      return { complete: true, tls: true, sni: null, helloBytes };
    }
    return { complete: true, tls: true, sni: null, helloBytes };
  } catch (err) {
    return { complete: true, tls: true, sni: null, helloBytes, error: `bad-hello: ${err.message}` };
  }
}

/**
 * Negotiated TLS version from the first server record (ServerHello): the supported_versions extension (TLS 1.3) or
 * the legacy version. `{ complete: false }` until the record is buffered. Never throws.
 * @param {Buffer} buf Bytes received from the server so far.
 * @returns {{ complete: boolean, version: string|null }}
 */
export function parseServerHelloVersion(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length < 1) return { complete: false, version: null };
  if (b[0] !== TLS_HANDSHAKE) return { complete: true, version: null };
  if (b.length < TLS_RECORD_HEADER) return { complete: false, version: null };
  const end = TLS_RECORD_HEADER + b.readUInt16BE(3);
  if (end > MAX_CLIENT_HELLO_BYTES) return { complete: true, version: null };
  if (b.length < end) return { complete: false, version: null };
  try {
    const r = reader(b, TLS_RECORD_HEADER, end);
    if (r.u8() !== 0x02) return { complete: true, version: null };
    r.u24();
    const legacy = r.u16();
    r.skip(32);
    r.skip(r.u8());
    r.skip(2 + 1); // cipher_suite + compression
    if (r.offset + 2 <= end) {
      const extEnd = Math.min(r.offset + 2 + r.u16(), end);
      while (r.offset + 4 <= extEnd) {
        const type = r.u16();
        const len = r.u16();
        if (type === 0x002b && len === 2) return { complete: true, version: tlsVersionName(r.u16()) };
        r.skip(len);
      }
    }
    return { complete: true, version: tlsVersionName(legacy) };
  } catch {
    return { complete: true, version: null };
  }
}

/**
 * Waits for the first TLS record of a client (§X7/§X8). The socket ends paused with every byte read so far
 * unshifted, ready for `emit('connection')` (+ resume() for node:http) or an L4 relay.
 * @param {import('node:net').Socket} sock
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<{ closed: boolean, hello: ReturnType<typeof parseClientHelloSni>|null, bytes: number }>}
 *   `closed` when the client went away first (the caller destroys the socket); on timeout `hello.error 'timeout'`.
 */
export function peekClientHello(sock, options = {}) {
  const timeoutMs = options.timeoutMs ?? HELLO_TIMEOUT_MS;
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    let done = false;
    let timer = null;
    const onError = () => {};
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('end', onEnd);
      sock.removeListener('close', onEnd);
      sock.removeListener('error', onError);
      if (!result.closed) {
        sock.pause();
        if (buf.length) sock.unshift(buf);
      }
      resolve({ closed: !!result.closed, hello: result.hello ?? null, bytes: buf.length });
    };
    function onData(chunk) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      const hello = parseClientHelloSni(buf);
      if (hello.complete) finish({ hello });
      else if (buf.length >= MAX_CLIENT_HELLO_BYTES) finish({ hello: { complete: true, tls: true, sni: null, error: 'record-too-large' } });
    }
    function onEnd() {
      finish({ closed: true });
    }
    timer = setTimeout(() => {
      finish({ hello: { complete: false, tls: buf.length > 0 && buf[0] === TLS_HANDSHAKE, sni: null, error: 'timeout' } });
    }, timeoutMs);
    timer.unref?.();
    sock.on('data', onData);
    sock.on('end', onEnd);
    sock.on('close', onEnd);
    sock.on('error', onError);
  });
}

const SAFE_ID = /^[a-z0-9][a-z0-9._-]{0,252}$/i;

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/**
 * TLS material of one proxy (§X7): `ca.pem` and `<serviceId>.pem` + `<serviceId>-key.pem` for every terminate
 * service the proxy fronts (written by the controller into the TLS volume, §K2 A).
 * @param {string|{ caPem?: string, certs?: Record<string, { certPem: string, keyPem: string }> }} source A directory
 *   (AIRSIM_TLS_DIR) or in-memory material (tests). Files of names not listed at start are looked up lazily.
 * @returns {{ dir: string|null, caPem: string|null, ids: () => string[], has: (id: string) => boolean,
 *   materialFor: (id: string) => { certPem: string, keyPem: string }|null,
 *   contextFor: (id: string) => import('node:tls').SecureContext|null }}
 */
export function createTlsStore(source) {
  const dir = typeof source === 'string' && source ? source : null;
  const material = new Map(); // lower-cased id -> { id, certPem, keyPem } | null (missing)
  const contexts = new Map();
  let caPem = null;
  const order = [];

  const remember = (id, m) => {
    const key = String(id).toLowerCase();
    if (m && !order.includes(key)) order.push(key);
    material.set(key, m ? { id, ...m } : null);
  };

  if (dir) {
    caPem = readText(path.join(dir, CA_FILE));
    let names = [];
    try {
      names = fs.readdirSync(dir).sort();
    } catch {
      names = [];
    }
    for (const f of names) {
      const m = /^(.+)-key\.pem$/.exec(f);
      if (!m) continue;
      const certPem = readText(path.join(dir, `${m[1]}.pem`));
      const keyPem = readText(path.join(dir, f));
      if (certPem && keyPem) remember(m[1], { certPem, keyPem });
    }
  } else if (source && typeof source === 'object') {
    caPem = typeof source.caPem === 'string' ? source.caPem : null;
    for (const [id, m] of Object.entries(source.certs || {})) {
      if (m && typeof m.certPem === 'string' && typeof m.keyPem === 'string') remember(id, { certPem: m.certPem, keyPem: m.keyPem });
    }
  }

  function materialFor(id) {
    if (typeof id !== 'string' || !id) return null;
    const key = id.toLowerCase();
    if (material.has(key)) return material.get(key);
    // Lazily look up files written after start (only safe names; misses are cached).
    if (!dir || !SAFE_ID.test(id)) return null;
    const certPem = readText(path.join(dir, `${id}.pem`));
    const keyPem = certPem ? readText(path.join(dir, `${id}-key.pem`)) : null;
    remember(id, certPem && keyPem ? { certPem, keyPem } : null);
    return material.get(key);
  }

  function contextFor(id) {
    const m = materialFor(id);
    if (!m) return null;
    const key = String(id).toLowerCase();
    if (!contexts.has(key)) {
      try {
        contexts.set(key, tls.createSecureContext({ cert: m.certPem, key: m.keyPem }));
      } catch {
        contexts.set(key, null);
      }
    }
    return contexts.get(key);
  }

  return {
    dir,
    caPem,
    ids: () => order.filter((k) => material.get(k)).map((k) => material.get(k).id),
    has: (id) => !!materialFor(id),
    materialFor,
    contextFor,
  };
}

const storeCache = new Map(); // dir -> store (ingress and egress of one proxy share it)

/**
 * TLS store of a proxy: `deps.tls` (a store or in-memory material) or the files of `cfg.tlsDir` (AIRSIM_TLS_DIR);
 * null without either (no TLS termination possible).
 * @param {object} deps { tls?, cfg? }
 */
export function tlsStoreOf(deps) {
  const t = deps?.tls;
  if (t && typeof t.contextFor === 'function') return t;
  if (t && typeof t === 'object') return createTlsStore(t);
  const dir = deps?.cfg?.tlsDir;
  if (typeof dir !== 'string' || !dir) return null;
  if (!storeCache.has(dir)) storeCache.set(dir, createTlsStore(dir));
  return storeCache.get(dir);
}

/** `{ sni, version, mode }` of a secured TLSSocket. */
export function tlsInfoOfSocket(tlsSocket, mode = 'terminate') {
  let version = null;
  try {
    version = tlsSocket.getProtocol?.() || null;
  } catch {
    version = null;
  }
  const sni = typeof tlsSocket?.servername === 'string' && tlsSocket.servername ? tlsSocket.servername.toLowerCase() : null;
  return { sni, version, mode };
}

/**
 * TLS info of an HTTP request that arrived on a terminated socket (HTTP/1.1 req.socket, or the HTTP/2 session socket
 * behind the compat proxy), null for plain requests.
 * @param {import('node:http').IncomingMessage|import('node:http2').Http2ServerRequest} req
 */
export function tlsInfoOfRequest(req) {
  try {
    const direct = req?.socket?.[TLS_INFO];
    if (direct) return direct;
  } catch {
    // compat socket proxies may refuse some properties
  }
  try {
    return req?.stream?.session?.socket?.[TLS_INFO] || null;
  } catch {
    return null;
  }
}

/** Remote address of a TLSSocket whose handshake failed (taken from the raw socket, §K2 D). */
export function peerAddressOf(tlsSocket) {
  return tlsSocket?.remoteAddress || tlsSocket?._parent?.[PEER_ADDRESS] || tlsSocket?._parent?.remoteAddress || null;
}

/**
 * A TLS terminator (§X7): a tls.Server whose certificate is chosen by SNI among `candidates()` service ids (then any
 * id of the store), defaulting to the first candidate with material. It either listens itself (expose listener) or
 * gets raw sockets through `emit('connection', sock)` (egress sniffer).
 * @param {{ store: ReturnType<typeof createTlsStore>|null, candidates: () => string[], alpn?: string[],
 *   onSecure: (tlsSocket: import('node:tls').TLSSocket) => void,
 *   onError: (err: Error, info: { address: string|null, sni: string|null }) => void }} o
 *   onSecure gets the socket with `TLS_INFO` set; onError is called once per failed handshake (`tlsClientError`).
 * @returns {import('node:tls').Server}
 */
export function createTlsTerminator(o) {
  const store = o.store;
  const candidates = () => {
    try {
      return (o.candidates?.() || []).filter((id) => typeof id === 'string' && id);
    } catch {
      return [];
    }
  };
  const defaultId = () => candidates().find((id) => store?.has(id)) || store?.ids?.()[0] || null;
  const contextOf = (name) => {
    if (!store) return null;
    const n = typeof name === 'string' ? name.toLowerCase() : '';
    const id = (n && candidates().find((c) => c.toLowerCase() === n)) || (n && store.has(n) ? n : null) || defaultId();
    return id ? store.contextFor(id) : null;
  };
  const first = defaultId();
  const m = first ? store.materialFor(first) : null;
  const server = tls.createServer({
    ...(m ? { cert: m.certPem, key: m.keyPem } : {}),
    ...(o.alpn ? { ALPNProtocols: o.alpn } : {}),
    SNICallback: (name, cb) => {
      const ctx = contextOf(name);
      if (ctx) cb(null, ctx);
      else cb(new Error(`no TLS certificate for "${name}"`));
    },
  });
  server.on('connection', (raw) => {
    if (raw && raw[PEER_ADDRESS] === undefined) raw[PEER_ADDRESS] = raw.remoteAddress || null;
  });
  server.on('secureConnection', (ts) => {
    ts[TLS_INFO] = tlsInfoOfSocket(ts, 'terminate');
    ts.on('error', () => {});
    o.onSecure(ts);
  });
  server.on('tlsClientError', (err, ts) => {
    try {
      o.onError(err, { address: peerAddressOf(ts), sni: typeof ts?.servername === 'string' && ts.servername ? ts.servername.toLowerCase() : null });
    } finally {
      ts?.destroy?.();
    }
  });
  return server;
}

/**
 * Enqueues the `tls-handshake-failed` tcp event of a TLS listener (M4 §V/§X7, §K2 D) and records it in the metrics.
 * Never throws.
 * @param {object} deps { ingest, metrics }
 * @param {object} capture createCapture() result (needs tlsHandshakeFailed).
 * @param {{ direction: string, peer: object, sni?: string|null, mode?: string, error?: Error }} info
 * @returns {object|null} The event.
 */
export function emitTlsHandshakeFailure(deps, capture, info) {
  try {
    if (!capture || typeof capture.tlsHandshakeFailed !== 'function') return null;
    const ev = capture.tlsHandshakeFailed({
      direction: info.direction,
      peer: info.peer,
      tls: { sni: info.sni ?? null, version: null, mode: info.mode || 'terminate' },
      error: info.error,
    });
    try {
      deps?.ingest?.enqueue?.(ev);
    } catch {
      // ingest never breaks traffic
    }
    try {
      deps?.metrics?.record?.(ev);
    } catch {
      // ignore
    }
    return ev;
  } catch {
    return null;
  }
}
