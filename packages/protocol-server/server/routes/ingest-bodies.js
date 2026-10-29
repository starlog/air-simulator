// Full body upload from air-proxy (M3 §S1, §X10).
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { BODY_PARTS, FULL_BODY_MAX_BYTES, createBodies } from '../bodies/index.js';

const SHA256_RE = /^[0-9a-f]{64}$/i;

/** Decodes the `x-air-chunks` header (base64 JSON `[{ offset, length, ts }]`); throws 400 when malformed. */
export function parseChunksHeader(value) {
  if (value === undefined || value === null || value === '') return undefined;
  try {
    const list = JSON.parse(Buffer.from(String(value), 'base64').toString('utf8'));
    if (!Array.isArray(list)) throw new Error('not an array');
    return list;
  } catch {
    throw new HttpError(400, 'invalid-chunks', 'x-air-chunks must be base64-encoded JSON [{ offset, length, ts }]');
  }
}

/**
 * Creates the ingest bodies router. Mounted at /ingest/v1 on the ingest app after the ingest router, whose
 * proxy-token middleware has already set req.proxy = { runId, serviceId, tokenHash } (unauthenticated requests
 * never reach this router). The request body is the raw, unparsed stream.
 * PUT /bodies/:eventId/:part (part = request|response|tcp-in|tcp-out; headers content-length, x-air-sha256,
 * x-air-chunks for tcp parts) → 201 { ok, fileId, size, sha256, chunks?, applied }.
 * Errors: 400 invalid-part / invalid-chunks / size-mismatch, 403 forbidden (event of another run/service),
 * 413 body-too-large (fullBodyMaxBytes, 100 MiB), 422 sha256-mismatch, 503 bodies-unavailable.
 * @param {object} ctx Application context (store, bodies, ingest).
 * @returns {import('express').Router}
 */
export function createIngestBodiesRouter(ctx) {
  const router = Router({ mergeParams: true });
  let own = null;
  const bodies = () => ctx.bodies || (own ??= createBodies(ctx));

  router.put('/bodies/:eventId/:part', async (req, res, next) => {
    try {
      const proxy = req.proxy;
      if (!proxy?.runId) throw new HttpError(401, 'unauthorized', 'missing bearer token');
      const { eventId, part } = req.params;
      if (!BODY_PARTS.includes(part)) {
        throw new HttpError(400, 'invalid-part', `part must be one of ${BODY_PARTS.join(', ')}`);
      }
      const configured = Number(ctx.config?.fullBodyMaxBytes);
      const maxBytes = configured > 0 ? Math.min(configured, FULL_BODY_MAX_BYTES) : FULL_BODY_MAX_BYTES;
      const rawLength = req.headers['content-length'];
      let size;
      if (rawLength !== undefined) {
        size = Number(rawLength);
        if (!Number.isInteger(size) || size < 0) throw new HttpError(400, 'bad_request', 'invalid content-length');
        if (size > maxBytes) throw new HttpError(413, 'body-too-large', `body exceeds ${maxBytes} bytes`, { maxBytes });
      }
      const sha = req.headers['x-air-sha256'];
      if (sha !== undefined && !SHA256_RE.test(String(sha))) {
        throw new HttpError(400, 'bad_request', 'x-air-sha256 must be a hex sha256');
      }
      const chunks = parseChunksHeader(req.headers['x-air-chunks']);
      const r = await bodies().put(proxy.runId, eventId, part, req, {
        size,
        sha256: sha,
        chunks,
        serviceId: proxy.serviceId,
        maxBytes,
      });
      res.status(201).json({ ok: true, ...r });
    } catch (err) {
      // Do not keep reading a body that will be thrown away.
      if (!req.complete) res.set('Connection', 'close');
      next(err);
    }
  });
  return router;
}
