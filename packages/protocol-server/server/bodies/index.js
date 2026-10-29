// Full request/response bodies and TCP payloads stored in the GridFS bucket `event_bodies` (M3 §S1).
//
// A body is uploaded by air-proxy after its event was queued (§X10), so it may arrive before or after the
// event itself. Every stored file carries `metadata = { runId, serviceId, eventId, part, size, sha256,
// chunks?, contentType?, complete }`; that metadata is the pending record: when the event is ingested later,
// applyPending() copies the reference onto it, and when the event already exists put() updates it directly.
// Both sides look at the other only after their own write, so a ref is never lost to a race.
import { createHash } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { GridFSBucket } from 'mongodb';
import { HttpError } from '../errors.js';

/** Body parts accepted by the ingest route. */
export const BODY_PARTS = Object.freeze(['request', 'response', 'tcp-in', 'tcp-out']);
/** GridFS bucket name. */
export const BODY_BUCKET = 'event_bodies';
/** Hard upper bound of one stored body (fullBodyMaxBytes, 100 MiB). */
export const FULL_BODY_MAX_BYTES = 104857600;

const SHA256_RE = /^[0-9a-f]{64}$/;

/** Event field that receives the reference of a part. */
export function refField(part) {
  switch (part) {
    case 'request':
      return 'request.bodyRef';
    case 'response':
      return 'response.bodyRef';
    case 'tcp-in':
      return 'tcp.payload.in';
    case 'tcp-out':
      return 'tcp.payload.out';
    default:
      return null;
  }
}

/** Event reference built from a stored file document. */
export function refOf(file) {
  const m = file.metadata || {};
  const ref = { fileId: String(file._id), size: Number(m.size ?? file.length ?? 0), sha256: m.sha256 ?? null };
  if (m.part === 'tcp-in' || m.part === 'tcp-out') ref.chunks = Array.isArray(m.chunks) ? m.chunks : [];
  return ref;
}

/** Normalizes TCP chunk descriptors `[{ offset, length, ts }]`; throws 400 on malformed input. */
export function normalizeChunks(chunks) {
  if (chunks === undefined || chunks === null) return undefined;
  if (!Array.isArray(chunks)) throw new HttpError(400, 'invalid-chunks', 'chunks must be an array');
  return chunks.map((c) => {
    if (!c || typeof c !== 'object') throw new HttpError(400, 'invalid-chunks', 'chunk must be an object');
    const offset = Number(c.offset);
    const length = Number(c.length);
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 0) {
      throw new HttpError(400, 'invalid-chunks', 'chunk offset/length must be non-negative integers');
    }
    return { offset, length, ts: c.ts === undefined || c.ts === null ? null : String(c.ts) };
  });
}

/** True when the event (as sent by the proxy) announces at least one uploaded body. */
export function hasPendingBody(e) {
  return !!(
    e?.request?.bodyRef?.pending ||
    e?.response?.bodyRef?.pending ||
    e?.tcp?.payload?.in?.pending ||
    e?.tcp?.payload?.out?.pending
  );
}

function headerOf(headers, name) {
  if (!headers) return undefined;
  if (Array.isArray(headers)) {
    const h = headers.find((x) => String(x?.name ?? x?.[0] ?? '').toLowerCase() === name);
    return h ? String(h.value ?? h[1] ?? '') : undefined;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name) return Array.isArray(v) ? String(v[0]) : v === undefined || v === null ? undefined : String(v);
  }
  return undefined;
}

/**
 * Creates the bodies service. The bucket is opened lazily on first use (ctx.db); without a database every
 * call fails with 503 `bodies-unavailable`.
 * @param {object} ctx Application context (db, store, config, log).
 * @returns {{
 *   put: (runId: string, eventId: string, part: string, readable: import('node:stream').Readable,
 *     meta: { size?: number, sha256?: string, chunks?: Array<{ offset: number, length: number, ts: string }>,
 *       serviceId?: string, contentType?: string, maxBytes?: number }) =>
 *     Promise<{ fileId: string, size: number, sha256: string, chunks?: object[], applied: boolean }>,
 *   open: (runId: string, eventId: string, part: string) =>
 *     Promise<{ stream: import('node:stream').Readable, size: number, sha256: string, contentType: string,
 *       fileId: string, chunks?: object[] }>,
 *   read: (runId: string, eventId: string, part: string) => Promise<Buffer|null>,
 *   applyPending: (runId: string, serviceId: string|null, eventIds: string[]) => Promise<number>,
 *   remove: (runId: string) => Promise<void>
 * }}
 */
export function createBodies(ctx) {
  let bucketCache = null;
  let bucketDb = null;
  let indexed = null;

  function db() {
    if (!ctx.db) throw new HttpError(503, 'bodies-unavailable', 'body storage is not available');
    return ctx.db;
  }
  function bucket() {
    const d = db();
    if (!bucketCache || bucketDb !== d) {
      bucketCache = new GridFSBucket(d, { bucketName: BODY_BUCKET });
      bucketDb = d;
      indexed = null;
    }
    return bucketCache;
  }
  const files = () => db().collection(`${BODY_BUCKET}.files`);
  const chunksCol = () => db().collection(`${BODY_BUCKET}.chunks`);
  const events = () => db().collection('events');

  function ensureIndexes() {
    if (!indexed) {
      indexed = files()
        .createIndex({ 'metadata.runId': 1, 'metadata.eventId': 1, 'metadata.part': 1, uploadDate: -1 })
        .catch((err) => ctx.log?.warn?.({ err: err?.message }, 'event_bodies index failed'));
    }
    return indexed;
  }

  async function deleteFile(id) {
    try {
      await bucket().delete(id);
    } catch {
      // Already gone (or only partially written): clean both collections.
      await files().deleteOne({ _id: id }).catch(() => {});
      await chunksCol().deleteMany({ files_id: id }).catch(() => {});
    }
  }

  /** Newest complete file of a part, or null. */
  function findFile(runId, eventId, part) {
    return files().findOne(
      { 'metadata.runId': runId, 'metadata.eventId': eventId, 'metadata.part': part, 'metadata.complete': true },
      { sort: { uploadDate: -1, _id: -1 } },
    );
  }

  async function put(runId, eventId, part, readable, meta = {}) {
    const field = refField(part);
    if (!field) throw new HttpError(400, 'invalid-part', `part must be one of ${BODY_PARTS.join(', ')}`);
    if (!runId || !eventId) throw new HttpError(400, 'bad_request', 'runId and eventId are required');
    const maxBytes = Math.min(Number(meta.maxBytes) > 0 ? Number(meta.maxBytes) : FULL_BODY_MAX_BYTES, FULL_BODY_MAX_BYTES);
    const declaredSize = meta.size === undefined || meta.size === null || meta.size === '' ? null : Number(meta.size);
    if (declaredSize !== null && (!Number.isInteger(declaredSize) || declaredSize < 0)) {
      throw new HttpError(400, 'bad_request', 'invalid size');
    }
    if (declaredSize !== null && declaredSize > maxBytes) {
      throw new HttpError(413, 'body-too-large', `body exceeds ${maxBytes} bytes`, { maxBytes });
    }
    const declaredSha = meta.sha256 ? String(meta.sha256).toLowerCase() : null;
    if (declaredSha && !SHA256_RE.test(declaredSha)) throw new HttpError(400, 'bad_request', 'invalid sha256');
    const chunks = part.startsWith('tcp-') ? normalizeChunks(meta.chunks) ?? [] : undefined;
    const serviceId = meta.serviceId ?? null;

    // The event, when already stored, must belong to the caller's run (and service).
    const existing = await events().findOne({ _id: eventId }, { projection: { runId: 1, serviceId: 1 } });
    if (existing && (existing.runId !== runId || (serviceId && existing.serviceId !== serviceId))) {
      throw new HttpError(403, 'forbidden', 'event belongs to another run or service');
    }
    await ensureIndexes();

    const hash = createHash('sha256');
    let size = 0;
    let overflow = false;
    // Past maxBytes the rest of the stream is drained and discarded (an error here would destroy the
    // request socket and the client would see a reset instead of the 413).
    const meter = new Transform({
      transform(chunk, enc, cb) {
        size += chunk.length;
        if (overflow || size > maxBytes) {
          overflow = true;
          cb();
          return;
        }
        hash.update(chunk);
        cb(null, chunk);
      },
    });
    const upload = bucket().openUploadStream(`${eventId}.${part}`, {
      metadata: {
        runId,
        serviceId,
        eventId,
        part,
        ...(chunks ? { chunks } : {}),
        ...(meta.contentType ? { contentType: String(meta.contentType) } : {}),
        complete: false,
      },
    });
    try {
      await pipeline(readable, meter, upload);
    } catch (err) {
      await upload.abort().catch(() => {});
      await deleteFile(upload.id);
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'upload-failed', `body upload failed: ${err?.message || err}`);
    }
    if (overflow) {
      await deleteFile(upload.id);
      throw new HttpError(413, 'body-too-large', `body exceeds ${maxBytes} bytes`, { maxBytes });
    }
    const sha256 = hash.digest('hex');
    if (declaredSize !== null && declaredSize !== size) {
      await deleteFile(upload.id);
      throw new HttpError(400, 'size-mismatch', `received ${size} bytes, expected ${declaredSize}`, { size });
    }
    if (declaredSha && declaredSha !== sha256) {
      await deleteFile(upload.id);
      throw new HttpError(422, 'sha256-mismatch', 'body sha256 does not match x-air-sha256', { sha256 });
    }
    await files().updateOne({ _id: upload.id }, { $set: { 'metadata.size': size, 'metadata.sha256': sha256, 'metadata.complete': true } });
    // A retried upload replaces the previous copy of the same part.
    const older = await files()
      .find({ 'metadata.runId': runId, 'metadata.eventId': eventId, 'metadata.part': part, _id: { $ne: upload.id } }, { projection: { _id: 1 } })
      .toArray();
    for (const f of older) await deleteFile(f._id);

    const ref = refOf({ _id: upload.id, length: size, metadata: { size, sha256, part, chunks } });
    const filter = { _id: eventId, runId, ...(serviceId ? { serviceId } : {}) };
    let applied = false;
    try {
      const r = await events().updateOne(filter, { $set: { [field]: ref } });
      applied = r.matchedCount > 0;
    } catch (err) {
      ctx.log?.warn?.({ err: err?.message, runId, eventId, part }, 'body ref update failed');
    }
    return { ...ref, applied };
  }

  async function applyPending(runId, serviceId, eventIds) {
    const ids = [...new Set((eventIds || []).filter((x) => x !== undefined && x !== null).map(String))];
    if (!ids.length) return 0;
    const list = await files()
      .find(
        { 'metadata.runId': runId, 'metadata.eventId': { $in: ids }, 'metadata.complete': true },
        { sort: { uploadDate: 1, _id: 1 } },
      )
      .toArray();
    if (!list.length) return 0;
    // Newest file per (event, part) wins.
    const latest = new Map();
    for (const f of list) {
      const m = f.metadata || {};
      if (serviceId && m.serviceId && m.serviceId !== serviceId) continue;
      latest.set(`${m.eventId}\u0000${m.part}`, f);
    }
    const byEvent = new Map();
    for (const f of latest.values()) {
      const m = f.metadata;
      const field = refField(m.part);
      if (!field) continue;
      if (!byEvent.has(m.eventId)) byEvent.set(m.eventId, {});
      byEvent.get(m.eventId)[field] = refOf(f);
    }
    if (!byEvent.size) return 0;
    const ops = [...byEvent].map(([eventId, set]) => ({
      updateOne: { filter: { _id: eventId, runId, ...(serviceId ? { serviceId } : {}) }, update: { $set: set } },
    }));
    const r = await events().bulkWrite(ops, { ordered: false });
    return r.matchedCount ?? 0;
  }

  async function open(runId, eventId, part) {
    if (!refField(part)) throw new HttpError(400, 'invalid-part', `part must be one of ${BODY_PARTS.join(', ')}`);
    const file = await findFile(runId, eventId, part);
    if (!file) throw new HttpError(404, 'body-not-found', 'no stored body for this event part');
    const m = file.metadata || {};
    let contentType = m.contentType || null;
    if (!contentType && (part === 'request' || part === 'response')) {
      const e = await events().findOne({ _id: eventId, runId }, { projection: { [`${part}.headers`]: 1 } });
      contentType = headerOf(e?.[part]?.headers, 'content-type') || null;
    }
    return {
      stream: bucket().openDownloadStream(file._id),
      size: Number(m.size ?? file.length ?? 0),
      sha256: m.sha256 ?? null,
      contentType: contentType || 'application/octet-stream',
      fileId: String(file._id),
      ...(Array.isArray(m.chunks) ? { chunks: m.chunks } : {}),
    };
  }

  async function read(runId, eventId, part) {
    let o;
    try {
      o = await open(runId, eventId, part);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
    const parts = [];
    for await (const c of o.stream) parts.push(c);
    return Buffer.concat(parts);
  }

  async function remove(runId) {
    if (!ctx.db) return;
    for (;;) {
      const batch = await files().find({ 'metadata.runId': runId }, { projection: { _id: 1 }, limit: 1000 }).toArray();
      if (!batch.length) return;
      const ids = batch.map((f) => f._id);
      await chunksCol().deleteMany({ files_id: { $in: ids } });
      await files().deleteMany({ _id: { $in: ids } });
    }
  }

  return { put, open, read, applyPending, remove };
}
