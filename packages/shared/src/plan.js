// Plan enumerations shared by the compiler, proxy, CLI and GUI.

/** Per-operation decisions. */
export const DECISIONS = Object.freeze(['bypass', 'simulate', 'reject', 'adapt', 'passthrough']);

/** Operation classifications when comparing S (implemented) to T (target). */
export const CLASSIFICATIONS = Object.freeze(['unchanged', 'cosmetic', 'added', 'changed', 'removed', 'unknown']);

/** What determined a decision. */
export const DECIDED_BY = Object.freeze(['classification', 'policy', 'declared', 'override']);
