// Image GC (lastUsedAt older than config.imageGcDays) and storage quota (config.imageStorageQuota) (M3 §S10).
// Stub created by server-wiring-m3; the image-gc feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

/**
 * Creates the image GC service. Disabled entirely when config.authMode !== 'google'.
 * @param {object} ctx Application context (team, images, docker, store, config, auth, log).
 * @returns {{
 *   start: () => Promise<void>,
 *   stop: () => Promise<void>,
 *   markUsed: (imageId: string) => Promise<void>,
 *   runOnce: () => Promise<{ removed: string[] }>,
 *   ensureQuota: (incomingBytes: number) => Promise<void>
 * }}
 *   ensureQuota deletes the oldest unused GC candidates, then throws HttpError 413 'storage-quota-exceeded'
 *   { quota, used } when the push still does not fit.
 */
export function createImageGc(ctx) {
  return {
    async start() {},
    async stop() {},
    async markUsed(imageId) {},
    async runOnce() {
      throw new HttpError(501, 'not-implemented', 'image GC is not implemented yet');
    },
    async ensureQuota(incomingBytes) {},
  };
}
