// Plan Compiler: resolves configs into per-service, per-operation decisions.

// compilePlan(input) -> Promise<Plan>. See ./plan.js for the input contract and docs/PRD.md §6.3.
export { compilePlan } from './plan.js';

// classifyOperations(S, T, options) -> { relation, operations, globalCauses, warnings }.
// See ./classify.js for the full contract.
export { classifyOperations } from './classify.js';
