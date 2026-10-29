// Service tokens (sim_tokens with userId null, kind 'service') for CI / shared automation (M3 §S9).
// Stub created by server-wiring-m3; the service-tokens feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

/** Raw service token format. */
export const SERVICE_TOKEN_RE = /^airsim_svc_[A-Za-z0-9_-]{43}$/;

const notImplemented = (what) => new HttpError(501, 'not-implemented', `${what} is not implemented yet`);

/**
 * Creates the service token service.
 * @param {object} ctx Application context (team, db, config.serviceMaxRuns).
 * @returns {{
 *   list: () => Promise<{ items: Array<{ id: string, name: string, maintainers: string[], createdAt: Date,
 *     lastUsedAt: Date|null, revokedAt: Date|null }> }>,
 *   create: (input: { name: string, maintainers: string[] }, actor: object) => Promise<{ id: string, name: string,
 *     maintainers: string[], token: string }>,
 *   revoke: (id: string, actor: object) => Promise<void>,
 *   authenticate: (rawToken: string) => Promise<{ id: string, kind: 'service', name: string, role: 'member',
 *     maintainers: string[] } | null>
 * }}
 *   authenticate returns req.user for a valid token (id 'svc:<tokenId>') or null.
 */
export function createServiceTokens(ctx) {
  return {
    async list() {
      throw notImplemented('service tokens');
    },
    async create(input, actor) {
      throw notImplemented('service tokens');
    },
    async revoke(id, actor) {
      throw notImplemented('service tokens');
    },
    // No-op until implemented: no token is a service token.
    async authenticate(rawToken) {
      return null;
    },
  };
}
