// Run lifecycle service: TTL / idle auto-stop and retention (stub until implemented).

/**
 * Creates the lifecycle service.
 * @param {object} ctx Application context (store, controller, config, ...).
 * @returns {{ start: () => void, stop: () => void, touch: (runId: string) => void, tick: (now?: Date) => Promise<void> }}
 */
export function createLifecycle(ctx) {
  return {
    start() {},
    stop() {},
    touch() {},
    tick: async () => {},
  };
}
