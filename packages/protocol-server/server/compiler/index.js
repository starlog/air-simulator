// Plan Compiler: resolves configs into per-service, per-operation decisions.

/**
 * Compiles a simulation plan.
 * @param {object} input { config, catalog, images metadata, overrides, ... }.
 * @returns {Promise<object>} Compiled plan { services, operations, decisions, warnings, errors, ... }.
 */
export async function compilePlan(input) {
  throw new Error('not implemented: compilePlan');
}

/**
 * Classifies every operation of S (implemented) against T (target).
 * @param {object} S Protocol version snapshot implemented by the module.
 * @param {object} T Target protocol version snapshot.
 * @param {object} [options] Classification options (e.g. cosmetic rules).
 * @returns {Array<{ key: string, routeKey: string, classification: string, reasons: object[] }>}
 *   classification is one of CLASSIFICATIONS from @airsim/shared/plan.
 */
export function classifyOperations(S, T, options) {
  throw new Error('not implemented: classifyOperations');
}
