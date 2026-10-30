// Slack notifications (docs/m4-contracts.md §S4). Stub until the server-notify task fills it in.

/**
 * Creates the notifier. start() subscribes to ctx.hub.on and maps hub frames to notification kinds
 * (`run-failed`, `conformance-failed`, `baseline-changed`, `protocol-update`); stop() unsubscribes.
 * @param {object} ctx Application context (hub, store, team, secrets, auth, config, log).
 * @returns {{ start: () => void | Promise<void>, stop: () => void | Promise<void>,
 *   notify: (kind: string, data: object) => Promise<void> }}
 */
export function createNotifier(ctx) {
  void ctx;

  /** Starts listening for hub frames. */
  function start() {}

  /** Stops listening and cancels pending retries. */
  function stop() {}

  /**
   * Sends one notification of the given kind (deduplicated, retried 1 s / 4 s / 16 s, audit notify.failed).
   * @param {string} kind
   * @param {object} data
   * @returns {Promise<void>}
   */
  async function notify(kind, data) {
    void kind;
    void data;
  }

  return { start, stop, notify };
}
