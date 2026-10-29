// Streaming rewrite of `docker save` archives before `docker load`: the image names recorded in the
// archive (manifest.json RepoTags, OCI index.json name annotations, legacy `repositories`) are removed
// so a load never (re)tags anything on the server docker. Tags are applied afterwards, only after the
// ownership / immutability checks passed. Uses node:zlib and node:stream only.
import { createGunzip } from 'node:zlib';
import { Readable, pipeline } from 'node:stream';
import path from 'node:path';

const BLOCK = 512;
/** Upper bound for the JSON control files we buffer and rewrite. */
const MAX_CONTROL_FILE = 16 * 1024 * 1024;
/** OCI index.json annotations that docker/containerd turn into image names on load. */
const NAME_ANNOTATIONS = ['io.containerd.image.name', 'org.opencontainers.image.ref.name'];
const CONTROL_FILES = new Set(['manifest.json', 'index.json', 'repositories']);

function toBuf(chunk) {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
}

/** Normalized archive path ('./a/../manifest.json' -> 'manifest.json'). */
export function normalizeEntryName(name) {
  let n = path.posix.normalize(String(name || '').replace(/\\/g, '/'));
  while (n.startsWith('./')) n = n.slice(2);
  n = n.replace(/^\/+/, '');
  if (n.endsWith('/')) n = n.slice(0, -1);
  return n;
}

function readString(buf, off, len) {
  const end = buf.indexOf(0, off);
  return buf.toString('utf8', off, end < 0 || end > off + len ? off + len : end);
}

/** Numeric tar field: octal text or GNU base-256 (high bit set). */
function readNumber(buf, off, len) {
  if (buf[off] & 0x80) {
    let v = buf[off] & 0x7f;
    for (let i = 1; i < len; i++) v = v * 256 + buf[off + i];
    return v;
  }
  const s = buf.toString('ascii', off, off + len).replace(/\0.*$/s, '').trim();
  if (!s) return 0;
  const v = parseInt(s, 8);
  if (!Number.isFinite(v)) throw new Error('invalid tar header (numeric field)');
  return v;
}

function verifyChecksum(h) {
  const stored = readNumber(h, 148, 8);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
  return stored === sum;
}

function writeChecksum(h) {
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
}

function parsePax(data) {
  const out = {};
  let off = 0;
  while (off < data.length) {
    const sp = data.indexOf(0x20, off);
    if (sp < 0) break;
    const len = parseInt(data.toString('ascii', off, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = data.toString('utf8', sp + 1, off + len - 1); // drop trailing \n
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    off += len;
  }
  return out;
}

function padLength(size) {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

/**
 * Yields the raw tar bytes of a gzip-compressed or plain tar input.
 * @param {AsyncIterable<Buffer>|import('node:stream').Readable} input
 */
async function* tarBytes(input) {
  const it = input[Symbol.asyncIterator]();
  let head = Buffer.alloc(0);
  let done = false;
  while (head.length < 2) {
    const r = await it.next();
    if (r.done) {
      done = true;
      break;
    }
    head = Buffer.concat([head, toBuf(r.value)]);
  }
  async function* rest() {
    if (head.length) yield head;
    if (done) return;
    for (;;) {
      const r = await it.next();
      if (r.done) return;
      yield toBuf(r.value);
    }
  }
  if (head.length >= 2 && head[0] === 0x1f && head[1] === 0x8b) {
    const gunzip = createGunzip();
    pipeline(Readable.from(rest()), gunzip, () => {});
    for await (const chunk of gunzip) yield chunk;
  } else {
    yield* rest();
  }
}

/**
 * Minimal streaming tar walker. For every entry calls onEntry(info) and, depending on the answer,
 * either passes the entry through unchanged or buffers it and lets replace(info, data) produce new
 * content. Unknown bytes after the end-of-archive marker are passed through unchanged.
 */
async function* walkTar(bytes, { wantBuffer, replace }) {
  let buf = Buffer.alloc(0);
  const chunks = bytes[Symbol.asyncIterator]();
  let ended = false;

  async function fill(n) {
    while (buf.length < n && !ended) {
      const r = await chunks.next();
      if (r.done) ended = true;
      else buf = buf.length ? Buffer.concat([buf, r.value]) : r.value;
    }
    return buf.length >= n;
  }

  let paxNext = {};
  let paxGlobal = {};
  let longName = null;

  for (;;) {
    if (!(await fill(BLOCK))) {
      if (buf.length) throw new Error('truncated tar archive');
      break;
    }
    const header = buf.subarray(0, BLOCK);
    buf = buf.subarray(BLOCK);
    if (header.every((b) => b === 0)) {
      // End-of-archive: pass the marker and anything after it through.
      yield Buffer.from(header);
      if (buf.length) yield buf;
      buf = Buffer.alloc(0);
      for (;;) {
        const r = await chunks.next();
        if (r.done) break;
        yield r.value;
      }
      break;
    }
    if (!verifyChecksum(header)) throw new Error('invalid tar header checksum');
    const type = String.fromCharCode(header[156] || 0x30);
    let size = readNumber(header, 124, 12);

    // Metadata entries (pax / GNU long names) affect the following entry.
    if (type === 'x' || type === 'g' || type === 'L') {
      if (size > MAX_CONTROL_FILE) throw new Error('tar metadata entry too large');
      const total = size + padLength(size);
      if (!(await fill(total))) throw new Error('truncated tar archive');
      const data = buf.subarray(0, size);
      const block = buf.subarray(0, total);
      buf = buf.subarray(total);
      if (type === 'x') paxNext = { ...paxNext, ...parsePax(data) };
      else if (type === 'g') paxGlobal = { ...paxGlobal, ...parsePax(data) };
      else longName = readString(data, 0, data.length);
      yield Buffer.from(header);
      if (total) yield Buffer.from(block);
      continue;
    }

    const pax = { ...paxGlobal, ...paxNext };
    paxNext = {};
    let rawName = readString(header, 0, 100);
    const magic = header.toString('ascii', 257, 262);
    if (magic === 'ustar') {
      const prefix = readString(header, 345, 155);
      if (prefix) rawName = `${prefix}/${rawName}`;
    }
    if (longName !== null) rawName = longName;
    longName = null;
    if (pax.path !== undefined) rawName = pax.path;
    if (pax.size !== undefined) {
      const s = Number(pax.size);
      if (!Number.isSafeInteger(s) || s < 0) throw new Error('invalid pax size');
      size = s;
    }
    const info = { name: normalizeEntryName(rawName), rawName, type, size, header, pax };
    const total = size + padLength(size);

    if (wantBuffer(info)) {
      if (size > MAX_CONTROL_FILE) throw new Error(`${info.name} is too large`);
      if (!(await fill(total))) throw new Error('truncated tar archive');
      const data = Buffer.from(buf.subarray(0, size));
      buf = buf.subarray(total);
      const replaced = replace ? replace(info, data) : null;
      if (replaced) {
        if (pax.size !== undefined || pax.path !== undefined) throw new Error(`${info.name}: pax overrides are not supported for control files`);
        const h = Buffer.from(header);
        const digits = replaced.length.toString(8).padStart(11, '0');
        h.write(digits + '\0', 124, 12, 'ascii');
        writeChecksum(h);
        yield h;
        yield replaced;
        const pad = padLength(replaced.length);
        if (pad) yield Buffer.alloc(pad);
      } else {
        yield Buffer.from(header);
        yield data;
        const pad = padLength(size);
        if (pad) yield Buffer.alloc(pad);
      }
      continue;
    }

    // Pass-through: header then exactly `total` bytes, streamed.
    yield Buffer.from(header);
    let left = total;
    while (left > 0) {
      if (!buf.length && !(await fill(1))) throw new Error('truncated tar archive');
      const n = Math.min(left, buf.length);
      yield buf.subarray(0, n);
      buf = buf.subarray(n);
      left -= n;
    }
  }
}

function isRegular(type) {
  return type === '0' || type === '\0' || type === '7';
}

function stripJson(info, data) {
  let doc;
  try {
    doc = JSON.parse(data.toString('utf8'));
  } catch {
    throw new Error(`${info.name} is not valid JSON`);
  }
  if (info.name === 'manifest.json') {
    if (!Array.isArray(doc)) throw new Error('manifest.json must be a JSON array');
    for (const m of doc) if (m && typeof m === 'object') m.RepoTags = null;
    return doc;
  }
  if (info.name === 'index.json') {
    for (const m of Array.isArray(doc?.manifests) ? doc.manifests : []) {
      if (m?.annotations && typeof m.annotations === 'object') {
        for (const k of NAME_ANNOTATIONS) delete m.annotations[k];
      }
    }
    return doc;
  }
  // legacy `repositories`: { repo: { tag: layerId } }
  return {};
}

/**
 * Returns a readable tar stream equal to the input archive except that every manifest.json entry has
 * RepoTags set to null (OCI index.json name annotations and the legacy `repositories` file are cleared
 * too). Gzip input is detected by its magic bytes and decompressed; the output is an uncompressed tar.
 * Control files that are not regular files (symlinks, hard links, directories) are rejected.
 * The stream errors when the archive has no manifest.json.
 * @param {import('node:stream').Readable|AsyncIterable<Buffer>} input gzip or tar bytes.
 * @param {{ onManifest?: (manifest: object[]) => void }} [opts] onManifest receives the original manifest.
 * @returns {import('node:stream').Readable}
 */
export function stripRepoTags(input, { onManifest } = {}) {
  let sawManifest = false;
  async function* gen() {
    const walker = walkTar(tarBytes(input), {
      wantBuffer(info) {
        if (!CONTROL_FILES.has(info.name)) return false;
        if (!isRegular(info.type)) throw new Error(`${info.name} must be a regular file in an image archive`);
        return true;
      },
      replace(info, data) {
        const doc = stripJson(info, data);
        if (info.name === 'manifest.json') {
          sawManifest = true;
          if (onManifest) onManifest(JSON.parse(data.toString('utf8')));
        }
        return Buffer.from(JSON.stringify(doc));
      },
    });
    for await (const chunk of walker) yield chunk;
    if (!sawManifest) throw new Error('manifest.json not found: not a docker save archive');
  }
  return Readable.from(gen(), { objectMode: false });
}

/**
 * Reads manifest.json (the last one, as an extractor would) from a gzip or tar archive.
 * @param {import('node:stream').Readable|AsyncIterable<Buffer>|Buffer} input
 * @returns {Promise<object[]|null>} Parsed manifest or null when absent.
 */
export async function readManifest(input) {
  const src = Buffer.isBuffer(input) ? Readable.from([input]) : input;
  let manifest = null;
  const walker = walkTar(tarBytes(src), {
    wantBuffer: (info) => info.name === 'manifest.json' && isRegular(info.type),
    replace(info, data) {
      manifest = JSON.parse(data.toString('utf8'));
      return null;
    },
  });
  // eslint-disable-next-line no-unused-vars
  for await (const _ of walker) { /* drain */ }
  return manifest;
}

/**
 * Image id (sha256:…) of a manifest entry from its Config path ('<hex>.json' or 'blobs/sha256/<hex>').
 * @param {object} entry manifest.json entry.
 * @returns {string|null}
 */
export function configImageId(entry) {
  const m = /([a-f0-9]{64})(?:\.json)?$/.exec(String(entry?.Config || ''));
  return m ? `sha256:${m[1]}` : null;
}
