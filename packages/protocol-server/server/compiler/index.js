// Plan Compiler: resolves configs into per-service, per-operation decisions.

/**
 * Compiles a simulation plan.
 * @param {object} input { config, catalog, images metadata, overrides, ... }.
 * @returns {Promise<object>} Compiled plan { services, operations, decisions, warnings, errors, ... }.
 */
export async function compilePlan(input) {
  throw new Error('not implemented: compilePlan');
}

// classifyOperations(S, T, options) -> { relation, operations, globalCauses, warnings }.
// See ./classify.js for the full contract.
export { classifyOperations } from './classify.js';
