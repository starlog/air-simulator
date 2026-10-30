// Decoder registry for tcp listeners with capture.decoder (docs/m4-contracts.md §X1, §X2, §V).
// createDecoder(name) wraps the protocol decoder and enforces the per-connection message cap; redactDocument masks
// decoded documents with the capture.redact path syntax.
import { createMongoDecoder } from './mongodb.js';
import { createRedisDecoder } from './redis.js';
import { createPostgresDecoder } from './postgres.js';
import { parseRedactPath, redactDecodedDocument } from '../capture.js';

/** Supported decoder names (serves[].capture.decoder). */
export const DECODERS = Object.freeze(['mongodb', 'redis', 'postgres']);

/** Default maximum number of messages decoded per connection (then status 'capped'). */
export const DEFAULT_MAX_MESSAGES = 1000;

const FACTORIES = Object.freeze({
  mongodb: createMongoDecoder,
  redis: createRedisDecoder,
  postgres: createPostgresDecoder,
});

const errText = (e) => String(e?.message || e);

/**
 * Creates a decoder for one tcp connection. Pure and incremental; never throws.
 * At most `opts.maxMessages` (default 1000) messages are returned over the connection's lifetime; the message
 * that would exceed it switches the decoder to status 'capped' and nothing more is decoded. An unknown name
 * gives a decoder that is in status 'fallback' from the start.
 * @param {string} name 'mongodb' | 'redis' | 'postgres'.
 * @param {{ maxMessages?: number, maxDocumentBytes?: number }} [opts] Passed on to the protocol decoder.
 * @returns {{ name: string, push(dir: 'in'|'out', buf: Buffer): object[], end(): object[],
 *   readonly status: 'ok'|'fallback'|'capped', readonly error: string|null, readonly messages: number }}
 *   Messages: `{ dir, command, summary, document?, rows?, error? }`.
 */
export function createDecoder(name, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const max = Number.isInteger(o.maxMessages) && o.maxMessages > 0 ? o.maxMessages : DEFAULT_MAX_MESSAGES;
  const factory = typeof name === 'string' && Object.prototype.hasOwnProperty.call(FACTORIES, name) ? FACTORIES[name] : null;
  let inner = null;
  let failed = false;
  let error = null;
  let capped = false;
  let count = 0;

  if (!factory) {
    failed = true;
    error = `unknown decoder ${JSON.stringify(name ?? null)}`;
  } else {
    try {
      inner = factory({ ...o, maxMessages: max });
    } catch (e) {
      failed = true;
      error = `decoder error: ${errText(e)}`;
    }
  }

  const status = () => {
    if (capped) return 'capped';
    if (failed) return 'fallback';
    const s = inner.status;
    return s === 'fallback' || s === 'capped' ? s : 'ok';
  };

  /** Applies the message cap to one batch of decoder output. */
  const take = (msgs) => {
    if (!Array.isArray(msgs) || msgs.length === 0) return [];
    let out = msgs;
    const room = max - count;
    if (out.length > room) {
      capped = true;
      out = out.slice(0, Math.max(0, room));
    }
    count += out.length;
    return out;
  };

  const run = (fn) => {
    if (status() !== 'ok') return [];
    try {
      return take(fn());
    } catch (e) {
      failed = true;
      error = `decoder error: ${errText(e)}`;
      return [];
    }
  };

  return {
    name: typeof name === 'string' ? name : String(name),
    push(dir, buf) {
      return run(() => inner.push(dir, buf));
    },
    end() {
      return run(() => inner.end());
    },
    get status() {
      return status();
    },
    get error() {
      if (failed) return error;
      const e = inner?.error;
      return e === undefined || e === null ? null : String(e);
    },
    get messages() {
      return count;
    },
  };
}

/**
 * Masks a decoded document with `capture.redact` paths (same syntax: `$.a.b`, `$..key`, `$.a[*]`, `$.a[0]`,
 * `$['k']`); masked values become "****". Returns a copy; the input is never mutated. For mongodb documents
 * (`opts.decoder === 'mongodb'`, shape `{ request, reply }`) the paths apply to the request and to the reply
 * separately. Truncated documents (`{ $truncated, bytes, preview }` / `{ truncated, preview }`) get their JSON
 * preview masked (or replaced by a placeholder when it cannot be). Strings and numbers are returned unchanged.
 * @param {*} doc Decoded document.
 * @param {string[]} paths capture.redact paths (invalid ones are ignored).
 * @param {{ decoder?: string|null }} [opts]
 * @returns {*}
 */
export function redactDocument(doc, paths, opts = {}) {
  const lists = (Array.isArray(paths) ? paths : []).map(parseRedactPath).filter(Boolean);
  return redactDecodedDocument(doc, lists, opts?.decoder ?? null);
}

export default createDecoder;
