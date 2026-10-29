// Container log collector (collection container_logs, polled every 2 s) and query (M3 §S3).
// Stub created by server-wiring-m3; the logs feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

/** Poll interval of the collector in ms. */
export const LOG_POLL_MS = 2000;

/**
 * Creates the container logs service.
 * @param {object} ctx Application context (db, store, docker, config.retentionDays, log).
 * @returns {{
 *   start: () => Promise<void>,
 *   stop: () => Promise<void>,
 *   list: (runId: string, serviceId: string, opts?: { tail?: number, since?: string,
 *     container?: 'target'|'proxy' }) => Promise<{ items: Array<{ ts: string, stream: string, line: string }> }>
 * }}
 */
export function createLogs(ctx) {
  return {
    async start() {},
    async stop() {},
    async list(runId, serviceId, opts) {
      throw new HttpError(501, 'not-implemented', 'container logs are not implemented yet');
    },
  };
}
