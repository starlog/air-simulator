// Server-side compat registry (collection compat_rules) (M3 §S4).
// Stub created by server-wiring-m3; the compat feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

const notImplemented = (what) => new HttpError(501, 'not-implemented', `${what} is not implemented yet`);

/**
 * @typedef {object} CompatRule
 * @property {string} _id
 * @property {string} serverName
 * @property {string} releaseRange
 * @property {string} protocol
 * @property {string} protocolVersion
 * @property {string} [note]
 * @property {'registry'} source
 * @property {Date} createdAt
 * @property {Date} updatedAt
 * @property {string} createdBy
 */

/**
 * Creates the compat registry.
 * @param {object} ctx Application context (db, log).
 * @returns {{
 *   list: (filter?: { serverName?: string, protocol?: string }) => Promise<{ items: CompatRule[] }>,
 *   create: (input: object, user: object) => Promise<{ rule: CompatRule, warnings: Array<{ code: 'compat-overlap', ruleIds: string[] }> }>,
 *   update: (id: string, input: object, user: object) => Promise<{ rule: CompatRule, warnings: Array<{ code: 'compat-overlap', ruleIds: string[] }> }>,
 *   remove: (id: string, user: object) => Promise<void>,
 *   rulesFor: (input?: { serverName?: string }) => Promise<object[]>
 * }}
 *   rulesFor returns registry rules to append after the config rules (prepare.js, meta-verify.js).
 */
export function createCompat(ctx) {
  return {
    async list(filter) {
      throw notImplemented('compat.list');
    },
    async create(input, user) {
      throw notImplemented('compat.create');
    },
    async update(id, input, user) {
      throw notImplemented('compat.update');
    },
    async remove(id, user) {
      throw notImplemented('compat.remove');
    },
    // No-op until implemented: no registry rules.
    async rulesFor(input) {
      return [];
    },
  };
}
