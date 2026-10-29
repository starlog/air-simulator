// Designer watcher: polls protocols used by running runs for newer Target versions (M3 §S7).
// Stub created by server-wiring-m3; the designer-watch feature task replaces the bodies, keeping the export names.

/**
 * Creates the Designer watcher (interval config.designerPollMs).
 * On a newer version it publishes SSE `alert { kind: 'target-update', serviceId, protocolId, current, available }`
 * and stores services.targetUpdate.
 * @param {object} ctx Application context (catalog, store, hub, config.designerPollMs, log).
 * @returns {{ start: () => Promise<void>, stop: () => Promise<void>, checkOnce: () => Promise<{ alerts: object[] }> }}
 */
export function createDesignerWatch(ctx) {
  return {
    async start() {},
    async stop() {},
    async checkOnce() {
      return { alerts: [] };
    },
  };
}
