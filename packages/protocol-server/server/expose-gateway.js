// Expose gateway: HTTP/WS reverse proxy for Host <serviceId>--<runId>.<domain> (M3 §S18).
// Off when config.exposeGatewayPort is unset. Stub created by server-wiring-m3; the expose-gateway feature task
// replaces the bodies, keeping the export names.

/**
 * Creates the expose gateway (config.exposeGatewayPort, config.exposeDomain).
 * @param {object} ctx Application context (config, store, auth, log).
 * @returns {{ start: () => Promise<void>, stop: () => Promise<void>, url: () => string|null }}
 */
export function createExposeGateway(ctx) {
  return {
    async start() {},
    async stop() {},
    url() {
      return null;
    },
  };
}
