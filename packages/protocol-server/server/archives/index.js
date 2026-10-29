// Run archives (<archiveDir>/<runId>.tar.zst|.tar.gz, collection archives) (M3 §S12).
// Stub created by server-wiring-m3; the archives feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

const notImplemented = (what) => new HttpError(501, 'not-implemented', `${what} is not implemented yet`);

/**
 * Creates the archive service (config.archiveDir, archiveDays, archiveQuota).
 * @param {object} ctx Application context (db, store, bodies, hub, config, auth, log).
 * @returns {{
 *   start: () => Promise<void>,
 *   stop: () => Promise<void>,
 *   archiveRun: (runId: string) => Promise<{ file: string, sizeBytes: number } | null>,
 *   list: (q?: object) => Promise<{ items: Array<{ runId: string, file: string, sizeBytes: number, createdAt: Date,
 *     expiresAt: Date, runName: string|null, owner: object|null }> }>,
 *   open: (runId: string) => Promise<{ stream: import('node:stream').Readable, size: number, filename: string }>,
 *   importArchive: (runId: string, actor: object) => Promise<{ runId: string }>
 * }}
 */
export function createArchives(ctx) {
  return {
    async start() {},
    async stop() {},
    // No-op until implemented: nothing is archived.
    async archiveRun(runId) {
      return null;
    },
    async list(q) {
      throw notImplemented('archives');
    },
    async open(runId) {
      throw notImplemented('archives');
    },
    async importArchive(runId, actor) {
      throw notImplemented('archive import');
    },
  };
}
