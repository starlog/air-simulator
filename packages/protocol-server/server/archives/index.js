// Run archives (<archiveDir>/<runId>.tar.zst|.tar.gz, collection archives) (M3 §S12).
//
// When a run reaches stopped|failed (and its config does not set run.archive: false) the whole run is written
// to one compressed tar file: run.json (run, services, plans), events.ndjson.gz, bodies/<eventId>.<part> (full
// bodies from GridFS, described by bodies.json), metrics.ndjson.gz, conformance.json (conformance + scenario
// reports) and audit.ndjson. Documents are serialized as relaxed EJSON so dates and ObjectIds round-trip.
// The index lives in collection `archives { _id: runId, file, sizeBytes, createdAt, expiresAt, runName, owner }`;
// expired archives and archives over the quota (oldest first) are removed by cleanup(). importArchive() restores
// an archive as a read-only run (runs.archived = true).
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline, finished } from 'node:stream/promises';
import { BSON, GridFSBucket } from 'mongodb';
import { HttpError } from '../errors.js';
import { BODY_BUCKET, BODY_PARTS, createBodies } from '../bodies/index.js';

const { EJSON } = BSON;
const BLOCK = 512;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const GiB = 1024 ** 3;
/** Archive format marker stored in run.json. */
export const ARCHIVE_FORMAT = 'airsim-run-archive';
export const ARCHIVE_VERSION = 1;
/** Run statuses that trigger an archive. */
const FINAL_STATUSES = new Set(['stopped', 'failed']);
/** Run ids are used as file names: keep them to a safe alphabet. */
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const INSERT_BATCH = 1000;
/** Upper bound of the small JSON entries buffered in memory on import (run.json, conformance.json, bodies.json). */
const MAX_JSON_ENTRY = 256 * 1024 * 1024;

/** True when node:zlib provides zstd (Node 22.15+ / 23.8+). */
export const zstdAvailable = typeof zlib.createZstdCompress === 'function' && typeof zlib.createZstdDecompress === 'function';

/** True when a run id can be used as an archive file name. */
export function isSafeRunId(runId) {
  return typeof runId === 'string' && RUN_ID_RE.test(runId) && !runId.includes('..');
}

const ejsonLine = (doc) => Buffer.from(`${EJSON.stringify(doc, { relaxed: true })}\n`, 'utf8');
const ejsonText = (value) => Buffer.from(EJSON.stringify(value, null, 2, { relaxed: true }), 'utf8');
const parseEjson = (text) => EJSON.parse(text, { relaxed: true });

// ── tar writer ────────────────────────────────────────────────────────────────

function writeOctal(buf, off, len, value) {
  const s = Math.floor(value).toString(8).padStart(len - 1, '0');
  buf.write(`${s.slice(-(len - 1))}\0`, off, len, 'ascii');
}

function ustarHeader(name, size, type, mtime) {
  const h = Buffer.alloc(BLOCK);
  h.write(name, 0, 100, 'utf8');
  writeOctal(h, 100, 8, 0o644);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, size);
  writeOctal(h, 136, 12, mtime);
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += h[i];
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return h;
}

const padOf = (size) => (BLOCK - (size % BLOCK)) % BLOCK;

/** PAX record "<len> key=value\n" (len counts itself). */
function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let len = Buffer.byteLength(body) + 1;
  while (String(len).length + Buffer.byteLength(body) !== len) len = String(len).length + Buffer.byteLength(body);
  return Buffer.from(`${len}${body}`, 'utf8');
}

/** Largest size an octal ustar size field holds (8 GiB - 1). */
const MAX_USTAR_SIZE = 0o77777777777;

/** Header block(s) of one regular file; long/non-ASCII names and sizes >= 8 GiB get PAX records. */
function headerBlocks(name, size, mtime) {
  const longName = Buffer.byteLength(name) > 100 || !/^[\x20-\x7e]+$/.test(name);
  const bigSize = size > MAX_USTAR_SIZE;
  if (!longName && !bigSize) return [ustarHeader(name, size, '0', mtime)];
  const pax = Buffer.concat([
    ...(longName ? [paxRecord('path', name)] : []),
    ...(bigSize ? [paxRecord('size', String(size))] : []),
  ]);
  const short = longName ? name.replace(/[^\x20-\x7e]/g, '_').slice(-100) : name;
  return [
    ustarHeader('PaxHeader', pax.length, 'x', mtime),
    pax,
    Buffer.alloc(padOf(pax.length)),
    ustarHeader(short, bigSize ? 0 : size, '0', mtime),
  ];
}

/**
 * Streams a ustar archive. Each entry is `{ name, size, data: Buffer }` or `{ name, size, open: () => Readable }`;
 * a source that yields fewer bytes than announced fails the archive.
 * @param {Iterable<object>|AsyncIterable<object>} entries
 */
export async function* tarStream(entries, mtime = Math.floor(Date.now() / 1000)) {
  for await (const e of entries) {
    for (const b of headerBlocks(e.name, e.size, mtime)) if (b.length) yield b;
    let written = 0;
    if (e.data) {
      if (e.data.length !== e.size) throw new Error(`archive entry ${e.name}: size mismatch`);
      if (e.size) yield e.data;
      written = e.size;
    } else if (e.size > 0) {
      const src = await e.open();
      for await (const chunk of src) {
        let b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (written + b.length > e.size) b = b.subarray(0, e.size - written);
        if (b.length) yield b;
        written += b.length;
        if (written >= e.size) break;
      }
    }
    if (written !== e.size) throw new Error(`archive entry ${e.name} is shorter than announced (${written}/${e.size})`);
    const pad = padOf(e.size);
    if (pad) yield Buffer.alloc(pad);
  }
  yield Buffer.alloc(BLOCK * 2);
}

// ── tar reader ────────────────────────────────────────────────────────────────

function readString(buf, off, len) {
  const end = buf.indexOf(0, off);
  return buf.toString('utf8', off, end < 0 || end > off + len ? off + len : end);
}

function readNumber(buf, off, len) {
  if (buf[off] & 0x80) {
    let v = buf[off] & 0x7f;
    for (let i = 1; i < len; i++) v = v * 256 + buf[off + i];
    return v;
  }
  const s = buf.toString('ascii', off, off + len).replace(/\0.*$/s, '').trim();
  if (!s) return 0;
  const v = parseInt(s, 8);
  if (!Number.isFinite(v)) throw new Error('invalid tar header');
  return v;
}

function checksumOk(h) {
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
  return readNumber(h, 148, 8) === sum;
}

function parsePax(data) {
  const out = {};
  let off = 0;
  while (off < data.length) {
    const sp = data.indexOf(0x20, off);
    if (sp < 0) break;
    const len = parseInt(data.toString('ascii', off, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const rec = data.toString('utf8', sp + 1, off + len - 1);
    const eq = rec.indexOf('=');
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    off += len;
  }
  return out;
}

/**
 * Reads a tar stream; for every regular file calls `openEntry({ name, size })`, which returns a Writable that
 * receives the bytes (awaited until finished) or null to skip the entry.
 * @param {AsyncIterable<Buffer>} source
 * @param {(entry: { name: string, size: number }) => Promise<import('node:stream').Writable|null>} openEntry
 */
export async function readTar(source, openEntry) {
  let buf = Buffer.alloc(0);
  let state = 'header';
  let remaining = 0;
  let pad = 0;
  let cur = null;
  let pax = null;

  async function step() {
    for (;;) {
      if (state === 'end') return;
      if (state === 'header') {
        if (buf.length < BLOCK) return;
        const h = buf.subarray(0, BLOCK);
        buf = buf.subarray(BLOCK);
        if (h.every((b) => b === 0)) {
          state = 'end';
          return;
        }
        if (!checksumOk(h)) throw new Error('invalid tar header checksum');
        const type = String.fromCharCode(h[156] || 0x30);
        let size = readNumber(h, 124, 12);
        const magic = h.toString('ascii', 257, 262);
        let name = readString(h, 0, 100);
        const prefix = magic === 'ustar' ? readString(h, 345, 155) : '';
        if (prefix) name = `${prefix}/${name}`;
        if (pax && type !== 'x' && type !== 'g') {
          if (pax.path) name = pax.path;
          if (pax.size !== undefined && /^\d+$/.test(pax.size)) size = Number(pax.size);
          pax = null;
        }
        remaining = size;
        pad = padOf(size);
        if (type === 'x') {
          if (size > 1024 * 1024) throw new Error('tar pax header too large');
          cur = { kind: 'pax', chunks: [] };
        } else if (type === '0' || type === '\0' || type === '7') {
          cur = { kind: 'file', sink: await openEntry({ name, size }) };
        } else {
          cur = { kind: 'skip' };
        }
        state = 'data';
      }
      if (state === 'data') {
        if (remaining > 0) {
          if (!buf.length) return;
          const n = Math.min(remaining, buf.length);
          const part = buf.subarray(0, n);
          buf = buf.subarray(n);
          remaining -= n;
          if (cur.kind === 'pax') cur.chunks.push(Buffer.from(part));
          else if (cur.kind === 'file' && cur.sink && !cur.sink.write(Buffer.from(part))) await once(cur.sink, 'drain');
          continue;
        }
        if (cur.kind === 'pax') {
          pax = parsePax(Buffer.concat(cur.chunks));
        } else if (cur.kind === 'file' && cur.sink) {
          cur.sink.end();
          await finished(cur.sink);
        }
        cur = null;
        state = 'pad';
      }
      if (state === 'pad') {
        if (buf.length < pad) {
          pad -= buf.length;
          buf = Buffer.alloc(0);
          return;
        }
        buf = buf.subarray(pad);
        pad = 0;
        state = 'header';
      }
    }
  }

  try {
    for await (const chunk of source) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buf = buf.length ? Buffer.concat([buf, b]) : b;
      await step();
      if (state === 'end') break;
    }
    await step();
    if (state === 'data' && remaining > 0) throw new Error('truncated archive');
  } finally {
    if (cur?.sink && !cur.sink.writableFinished) cur.sink.destroy();
  }
}

// ── helpers ───────────────────────────────────────────────────────────────────

function bodyEntryName(eventId, part) {
  return `bodies/${encodeURIComponent(eventId)}.${part}`;
}

/** Inverse of bodyEntryName (null when the name is not a body entry). */
export function parseBodyEntryName(name) {
  const m = /^bodies\/([^/]+)\.(request|response|tcp-in|tcp-out)$/.exec(String(name));
  if (!m) return null;
  try {
    return { eventId: decodeURIComponent(m[1]), part: m[2] };
  } catch {
    return null;
  }
}

async function writeNdjsonGz(cursor, file) {
  let count = 0;
  async function* lines() {
    for await (const doc of cursor) {
      count += 1;
      yield ejsonLine(doc);
    }
  }
  await pipeline(Readable.from(lines()), zlib.createGzip(), fs.createWriteStream(file));
  return count;
}

/** `file` piped through a decompressor; read errors are forwarded to the returned stream. */
function decompressed(file, createDecompressor) {
  const input = fs.createReadStream(file);
  const out = createDecompressor();
  input.on('error', (err) => out.destroy(err));
  out.on('close', () => input.destroy());
  return input.pipe(out);
}

/** Calls onBatch(docs[]) for the EJSON lines of an .ndjson.gz file. */
async function readNdjsonGz(file, onBatch) {
  const rl = readline.createInterface({ input: decompressed(file, zlib.createGunzip), crlfDelay: Infinity });
  let batch = [];
  let total = 0;
  for await (const line of rl) {
    if (!line.trim()) continue;
    batch.push(parseEjson(line));
    if (batch.length >= INSERT_BATCH) {
      total += batch.length;
      await onBatch(batch);
      batch = [];
    }
  }
  if (batch.length) {
    total += batch.length;
    await onBatch(batch);
  }
  return total;
}

async function exists(file) {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

const toPublic = (d, imported) => ({
  runId: d._id,
  file: d.file,
  sizeBytes: d.sizeBytes,
  createdAt: d.createdAt,
  expiresAt: d.expiresAt ?? null,
  runName: d.runName ?? null,
  owner: d.owner ?? null,
  imported: !!imported,
});

/**
 * Creates the archive service (config.archiveDir, archiveDays, archiveQuota).
 * @param {object} ctx Application context (db, store, bodies, hub, config, auth, log).
 * @param {{ compression?: 'zstd'|'gzip', cleanupIntervalMs?: number }} [options]
 * @returns {{
 *   start: () => Promise<void>,
 *   stop: () => Promise<void>,
 *   archiveRun: (runId: string) => Promise<{ file: string, sizeBytes: number } | null>,
 *   ensureArchived: (runId: string) => Promise<{ file: string, sizeBytes: number } | null>,
 *   list: (q?: object) => Promise<{ items: Array<{ runId: string, file: string, sizeBytes: number, createdAt: Date,
 *     expiresAt: Date, runName: string|null, owner: object|null, imported: boolean }> }>,
 *   get: (runId: string) => Promise<object|null>,
 *   open: (runId: string) => Promise<{ stream: import('node:stream').Readable, size: number, filename: string,
 *     contentType: string }>,
 *   importArchive: (runId: string, actor: object) => Promise<{ runId: string, events: number, metrics: number,
 *     reports: number, bodies: number }>,
 *   cleanup: () => Promise<{ expired: string[], overQuota: string[] }>,
 *   attach: () => boolean, detach: () => void, idle: () => Promise<void>
 * }}
 */
export function createArchives(ctx, options = {}) {
  const log = ctx.log || {};
  const cfg = () => ctx.config || {};
  const dir = () => path.resolve(cfg().archiveDir || path.join(process.cwd(), '.airsim', 'archives'));
  const days = () => {
    const d = Number(cfg().archiveDays ?? 90);
    return Number.isFinite(d) ? d : 90;
  };
  const quota = () => {
    const q = Number(cfg().archiveQuota ?? 500 * GiB);
    return Number.isFinite(q) && q >= 0 ? q : 500 * GiB;
  };
  const compression = () => {
    const want = options.compression ?? (zstdAvailable ? 'zstd' : 'gzip');
    return want === 'zstd' && zstdAvailable ? 'zstd' : 'gzip';
  };

  function db() {
    if (!ctx.db) throw new HttpError(503, 'archives-unavailable', 'archive storage is not available');
    return ctx.db;
  }
  const col = (name) => db().collection(name);
  const index = () => col('archives');
  let indexed = null;
  function ensureIndexes() {
    if (!indexed) {
      indexed = index()
        .createIndexes([{ key: { createdAt: -1 } }, { key: { 'owner.id': 1, createdAt: -1 } }])
        .catch((err) => log.warn?.({ err: err?.message }, 'archives index failed'));
    }
    return indexed;
  }

  function requireRunId(runId) {
    if (!isSafeRunId(runId)) throw new HttpError(400, 'invalid-run-id', `invalid run id: ${runId}`);
  }

  /** runId -> promise of the archive being written (writes of one run are serialized). */
  const inflight = new Map();
  let ownBodies = null;
  const bodiesSvc = () => ctx.bodies ?? (ownBodies ??= createBodies(ctx));
  const pending = new Set();
  let timer = null;
  let detachFn = null;

  function track(p) {
    pending.add(p);
    p.finally(() => pending.delete(p)).catch(() => {});
    return p;
  }

  async function bodyFiles(runId) {
    const list = await col(`${BODY_BUCKET}.files`)
      .find({ 'metadata.runId': runId, 'metadata.complete': true }, { sort: { uploadDate: 1, _id: 1 } })
      .toArray();
    const latest = new Map();
    for (const f of list) {
      const m = f.metadata || {};
      if (!m.eventId || !BODY_PARTS.includes(m.part)) continue;
      latest.set(`${m.eventId}\u0000${m.part}`, f);
    }
    return [...latest.values()];
  }

  async function writeArchive(run) {
    const runId = run._id;
    const base = dir();
    await fsp.mkdir(base, { recursive: true });
    const work = await fsp.mkdtemp(path.join(base, `.tmp-${runId}-`));
    const ext = compression() === 'zstd' ? 'tar.zst' : 'tar.gz';
    const fileName = `${runId}.${ext}`;
    const target = path.join(base, fileName);
    const partial = path.join(work, fileName);
    try {
      const [services, plans, reports, audit, files] = await Promise.all([
        col('services').find({ runId }).sort({ serviceId: 1 }).toArray(),
        col('plans').find({ runId }).sort({ serviceId: 1, revision: 1 }).toArray(),
        col('reports').find({ runId }).sort({ createdAt: 1, _id: 1 }).toArray(),
        col('sim_audit').find({ 'target.id': runId }).sort({ at: 1, _id: 1 }).toArray(),
        bodyFiles(runId),
      ]);
      // Proxy tokens never leave the server.
      const svcDocs = services.map(({ tokenHash, ...rest }) => rest);
      const eventsFile = path.join(work, 'events.ndjson.gz');
      const metricsFile = path.join(work, 'metrics.ndjson.gz');
      const eventCount = await writeNdjsonGz(col('events').find({ runId }).sort({ ts: 1, _id: 1 }), eventsFile);
      const metricCount = await writeNdjsonGz(col('metrics').find({ 'meta.runId': runId }).sort({ ts: 1 }), metricsFile);
      const bucket = new GridFSBucket(db(), { bucketName: BODY_BUCKET });
      const bodyIndex = files.map((f) => {
        const m = f.metadata || {};
        return {
          name: bodyEntryName(m.eventId, m.part),
          eventId: m.eventId,
          part: m.part,
          serviceId: m.serviceId ?? null,
          size: Number(f.length ?? 0),
          sha256: m.sha256 ?? null,
          ...(Array.isArray(m.chunks) ? { chunks: m.chunks } : {}),
          ...(m.contentType ? { contentType: m.contentType } : {}),
        };
      });
      const runJson = ejsonText({
        format: ARCHIVE_FORMAT,
        version: ARCHIVE_VERSION,
        archivedAt: new Date(),
        counts: { events: eventCount, metrics: metricCount, reports: reports.length, bodies: bodyIndex.length, audit: audit.length },
        run,
        services: svcDocs,
        plans,
      });
      const conformance = ejsonText(reports);
      const bodiesJson = ejsonText(bodyIndex);
      const auditNd = Buffer.concat(audit.map((a) => ejsonLine(a)));
      const fileEntry = async (name, file) => ({ name, size: (await fsp.stat(file)).size, open: () => fs.createReadStream(file) });
      async function* entries() {
        yield { name: 'run.json', size: runJson.length, data: runJson };
        yield await fileEntry('events.ndjson.gz', eventsFile);
        yield { name: 'bodies.json', size: bodiesJson.length, data: bodiesJson };
        for (let i = 0; i < files.length; i++) {
          const f = files[i];
          yield { name: bodyIndex[i].name, size: bodyIndex[i].size, open: () => bucket.openDownloadStream(f._id) };
        }
        yield await fileEntry('metrics.ndjson.gz', metricsFile);
        yield { name: 'conformance.json', size: conformance.length, data: conformance };
        yield { name: 'audit.ndjson', size: auditNd.length, data: auditNd };
      }
      const compressor = compression() === 'zstd' ? zlib.createZstdCompress() : zlib.createGzip();
      await pipeline(Readable.from(tarStream(entries())), compressor, fs.createWriteStream(partial));
      await fsp.rename(partial, target);
      // A previous archive of the run with the other compression is superseded.
      for (const other of [`${runId}.tar.zst`, `${runId}.tar.gz`]) {
        if (other !== fileName) await fsp.rm(path.join(base, other), { force: true });
      }
      const { size } = await fsp.stat(target);
      const createdAt = new Date();
      const d = days();
      const doc = {
        _id: runId,
        file: fileName,
        sizeBytes: size,
        createdAt,
        expiresAt: d > 0 ? new Date(createdAt.getTime() + d * DAY_MS) : null,
        runName: run.name ?? run.config?.name ?? null,
        owner: run.owner ?? null,
        status: run.status ?? null,
        compression: compression(),
        counts: { events: eventCount, metrics: metricCount, reports: reports.length, bodies: bodyIndex.length },
      };
      await ensureIndexes();
      await index().replaceOne({ _id: runId }, doc, { upsert: true });
      log.info?.({ runId, file: fileName, sizeBytes: size }, 'run archived');
      await cleanup({ keep: runId }).catch((err) => log.warn?.({ err: err?.message }, 'archive cleanup failed'));
      return { file: fileName, sizeBytes: size };
    } finally {
      await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Writes (or rewrites) the archive of a run; null when the run is unknown or opted out (run.archive: false). */
  function archiveRun(runId) {
    if (!isSafeRunId(runId)) return Promise.reject(new HttpError(400, 'invalid-run-id', `invalid run id: ${runId}`));
    const prev = inflight.get(runId) ?? Promise.resolve();
    const p = prev
      .catch(() => {})
      .then(async () => {
        const run = ctx.store?.runs?.get ? await ctx.store.runs.get(runId) : await col('runs').findOne({ _id: runId });
        if (!run) return null;
        if (run.config?.run?.archive === false) return null;
        // An imported run is a restored archive: keep its archive as is.
        if (run.archived) {
          const existing = await index().findOne({ _id: runId });
          if (existing) return { file: existing.file, sizeBytes: existing.sizeBytes };
        }
        return writeArchive(run);
      });
    inflight.set(runId, p);
    const cleanupInflight = () => {
      if (inflight.get(runId) === p) inflight.delete(runId);
    };
    p.then(cleanupInflight, cleanupInflight);
    return track(p);
  }

  /** Archives the run unless an archive file already exists (waits for an archive being written). */
  async function ensureArchived(runId) {
    requireRunId(runId);
    const running = inflight.get(runId);
    if (running) {
      try {
        const r = await running;
        if (r) return r;
      } catch {
        // retry below
      }
    }
    const existing = await index().findOne({ _id: runId });
    if (existing && (await exists(path.join(dir(), existing.file)))) return { file: existing.file, sizeBytes: existing.sizeBytes };
    return archiveRun(runId);
  }

  async function removeArchive(doc) {
    await fsp.rm(path.join(dir(), path.basename(doc.file)), { force: true }).catch(() => {});
    await index().deleteOne({ _id: doc._id });
  }

  /** Deletes expired archives, then the oldest ones while the total size exceeds the quota. */
  async function cleanup({ keep } = {}) {
    const out = { expired: [], overQuota: [] };
    if (!ctx.db) return out;
    const now = new Date();
    const expired = await index().find({ expiresAt: { $ne: null, $lte: now } }).toArray();
    for (const d of expired) {
      if (d._id === keep) continue;
      await removeArchive(d);
      out.expired.push(d._id);
    }
    const limit = quota();
    const all = await index().find({}, { projection: { _id: 1, file: 1, sizeBytes: 1, createdAt: 1 } }).sort({ createdAt: 1, _id: 1 }).toArray();
    let total = all.reduce((s, d) => s + (Number(d.sizeBytes) || 0), 0);
    for (const d of all) {
      if (total <= limit) break;
      if (d._id === keep) continue;
      await removeArchive(d);
      total -= Number(d.sizeBytes) || 0;
      out.overQuota.push(d._id);
    }
    if (total > limit) log.warn?.({ total, quota: limit }, 'archive quota still exceeded');
    if (out.expired.length || out.overQuota.length) log.info?.(out, 'archives removed');
    return out;
  }

  async function list(q = {}) {
    await ensureIndexes();
    const filter = {};
    if (q.owner !== undefined && q.owner !== null && q.owner !== '') filter['owner.id'] = String(q.owner);
    const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 1000);
    const docs = await index().find(filter).sort({ createdAt: -1, _id: -1 }).limit(limit).toArray();
    const ids = docs.map((d) => d._id);
    const imported = new Set(
      ids.length ? (await col('runs').find({ _id: { $in: ids }, archived: true }, { projection: { _id: 1 } }).toArray()).map((r) => r._id) : [],
    );
    return { items: docs.map((d) => toPublic(d, imported.has(d._id))) };
  }

  async function get(runId) {
    if (!isSafeRunId(runId)) return null;
    const d = await index().findOne({ _id: runId });
    if (!d) return null;
    const run = await col('runs').findOne({ _id: runId }, { projection: { archived: 1 } });
    return toPublic(d, run?.archived === true);
  }

  async function requireArchiveFile(runId) {
    requireRunId(runId);
    const d = await index().findOne({ _id: runId });
    if (!d) throw new HttpError(404, 'archive-not-found', `no archive for run ${runId}`);
    const file = path.join(dir(), path.basename(d.file));
    let st;
    try {
      st = await fsp.stat(file);
    } catch {
      throw new HttpError(404, 'archive-not-found', `archive file of run ${runId} is missing`);
    }
    return { doc: d, file, size: st.size };
  }

  async function open(runId) {
    const { doc, file, size } = await requireArchiveFile(runId);
    return {
      stream: fs.createReadStream(file),
      size,
      filename: path.basename(doc.file),
      contentType: doc.file.endsWith('.zst') ? 'application/zstd' : 'application/gzip',
    };
  }

  /** Extracts the known entries of an archive into `work`; returns { bodies: Map<localFile, { eventId, part }> }. */
  async function extract(file, work) {
    const decompress = file.endsWith('.zst') ? zlib.createZstdDecompress : zlib.createGunzip;
    if (typeof decompress !== 'function') throw new HttpError(422, 'archive-unsupported', 'zstd is not available in this Node.js');
    await fsp.mkdir(path.join(work, 'bodies'), { recursive: true });
    const bodies = new Map();
    const top = new Set(['run.json', 'events.ndjson.gz', 'metrics.ndjson.gz', 'conformance.json', 'audit.ndjson', 'bodies.json']);
    let n = 0;
    const src = decompressed(file, decompress);
    try {
      await readTar(src, async ({ name, size }) => {
        if (top.has(name)) {
          if (name.endsWith('.json') && size > MAX_JSON_ENTRY) throw new HttpError(422, 'archive-invalid', `${name} is too large`);
          return fs.createWriteStream(path.join(work, name));
        }
        const body = parseBodyEntryName(name);
        if (!body) return null;
        n += 1;
        const local = path.join(work, 'bodies', String(n));
        bodies.set(`${body.eventId}\u0000${body.part}`, { ...body, file: local, size });
        return fs.createWriteStream(local);
      });
    } catch (err) {
      src.destroy();
      if (err instanceof HttpError) throw err;
      throw new HttpError(422, 'archive-invalid', `archive cannot be read: ${err?.message || err}`);
    }
    return { bodies };
  }

  async function readJsonEntry(work, name, fallback) {
    const file = path.join(work, name);
    if (!(await exists(file))) return fallback;
    try {
      return parseEjson(await fsp.readFile(file, 'utf8'));
    } catch (err) {
      throw new HttpError(422, 'archive-invalid', `${name} is not valid JSON: ${err?.message}`);
    }
  }

  async function restore(runId, work, bodies, manifest) {
    const counts = { events: 0, metrics: 0, reports: 0, bodies: 0 };
    for (const s of manifest.services || []) {
      const { _id, tokenHash, ...rest } = s || {};
      if (!rest.serviceId) continue;
      await col('services').replaceOne({ _id: `${runId}:${rest.serviceId}` }, { _id: `${runId}:${rest.serviceId}`, ...rest, runId }, { upsert: true });
    }
    for (const p of manifest.plans || []) {
      if (!p?.serviceId || p.revision === undefined) continue;
      const id = `${runId}:${p.serviceId}:${p.revision}`;
      await col('plans').replaceOne({ _id: id }, { ...p, _id: id, runId }, { upsert: true });
    }
    const eventsFile = path.join(work, 'events.ndjson.gz');
    if (await exists(eventsFile)) {
      counts.events = await readNdjsonGz(eventsFile, async (docs) => {
        await ctx.store.events.insertBatch(docs.map((d) => ({ ...d, runId })));
      });
    }
    const metricsFile = path.join(work, 'metrics.ndjson.gz');
    if (await exists(metricsFile)) {
      counts.metrics = await readNdjsonGz(metricsFile, async (docs) => {
        await ctx.store.metrics.insertDeltas(docs.map(({ _id, ...d }) => ({ ...d, meta: { ...(d.meta || {}), runId } })));
      });
    }
    const reports = await readJsonEntry(work, 'conformance.json', []);
    for (const r of Array.isArray(reports) ? reports : []) {
      await ctx.store.reports.save({ ...r, runId });
      counts.reports += 1;
    }
    const index = await readJsonEntry(work, 'bodies.json', []);
    const meta = new Map((Array.isArray(index) ? index : []).map((b) => [`${b.eventId}\u0000${b.part}`, b]));
    for (const [key, b] of bodies) {
      const m = meta.get(key) || {};
      await bodiesSvc().put(runId, b.eventId, b.part, fs.createReadStream(b.file), {
        size: b.size,
        ...(m.sha256 ? { sha256: m.sha256 } : {}),
        ...(Array.isArray(m.chunks) ? { chunks: m.chunks } : {}),
        ...(m.serviceId ? { serviceId: m.serviceId } : {}),
        ...(m.contentType ? { contentType: m.contentType } : {}),
      });
      counts.bodies += 1;
    }
    return counts;
  }

  /** Restores an archive as a read-only run (runs.archived = true, status kept). 409 when the run exists. */
  async function importArchive(runId, actor) {
    const { file } = await requireArchiveFile(runId);
    if (await col('runs').findOne({ _id: runId }, { projection: { _id: 1 } })) {
      throw new HttpError(409, 'run-exists', `run ${runId} already exists`);
    }
    const work = await fsp.mkdtemp(path.join(dir(), `.import-${runId}-`));
    let inserted = false;
    try {
      const { bodies } = await extract(file, work);
      const manifest = await readJsonEntry(work, 'run.json', null);
      if (!manifest || manifest.format !== ARCHIVE_FORMAT || !manifest.run || manifest.run._id !== runId) {
        throw new HttpError(422, 'archive-invalid', 'run.json is missing or belongs to another run');
      }
      const { run } = manifest;
      const doc = {
        ...run,
        _id: runId,
        archived: true,
        importedAt: new Date(),
        importedBy: actor ? { id: actor.id ?? null, email: actor.email ?? null, name: actor.name ?? null } : null,
        // Restored runs own no Docker resources and never count against quotas.
        ...(run.cleanup === 'skipped' ? { cleanup: 'done', leftovers: [] } : {}),
      };
      try {
        await col('runs').insertOne(doc);
      } catch (err) {
        if (err?.code === 11000) throw new HttpError(409, 'run-exists', `run ${runId} already exists`);
        throw err;
      }
      inserted = true;
      const counts = await restore(runId, work, bodies, manifest);
      return { runId, ...counts };
    } catch (err) {
      if (inserted) {
        try {
          await ctx.store.runs.delete(runId);
          await bodiesSvc().remove(runId);
        } catch (e) {
          log.warn?.({ err: e?.message, runId }, 'archive import rollback failed');
        }
      }
      throw err;
    } finally {
      await fsp.rm(work, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Wraps the hub publish: run.status stopped|failed (not a cleanup progress frame) archives the run. */
  function attach() {
    const hub = ctx.hub;
    if (detachFn) return true;
    if (!hub || typeof hub.publish !== 'function') return false;
    const original = hub.publish;
    const wrapped = function publish(runId, type, data) {
      const out = original.call(this, runId, type, data);
      if (
        runId && runId !== '*' && type === 'run.status' && data && typeof data === 'object' &&
        FINAL_STATUSES.has(data.status) && !Object.hasOwn(data, 'leftovers') && ctx.db && isSafeRunId(runId)
      ) {
        archiveRun(runId).catch((err) => log.warn?.({ err: err?.message, runId }, 'run archive failed'));
      }
      return out;
    };
    hub.publish = wrapped;
    detachFn = () => {
      if (hub.publish === wrapped) hub.publish = original;
      detachFn = null;
    };
    return true;
  }

  function detach() {
    detachFn?.();
  }

  /** Resolves once every queued archive write finished. */
  async function idle() {
    while (pending.size) await Promise.allSettled([...pending]);
  }

  return {
    async start() {
      attach();
      if (!timer && ctx.db) {
        const every = Number(options.cleanupIntervalMs) > 0 ? Number(options.cleanupIntervalMs) : HOUR_MS;
        timer = setInterval(() => {
          cleanup().catch((err) => log.warn?.({ err: err?.message }, 'archive cleanup failed'));
        }, every);
        timer.unref?.();
      }
    },
    async stop() {
      detach();
      if (timer) clearInterval(timer);
      timer = null;
      await idle();
    },
    archiveRun,
    ensureArchived,
    list,
    get,
    open,
    importArchive,
    cleanup,
    attach,
    detach,
    idle,
  };
}
