// Scenario runs executed by the driver (control 'scenario.run', reports kind 'scenario') (M3 §S16).
// Stub created by server-wiring-m3; the scenarios feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

/**
 * Creates the scenario service.
 * @param {object} ctx Application context (store, ingest, hub, controller).
 * @returns {{
 *   runScenario: (runId: string, scenario: { name: string, steps: object[] }, opts?: { actor?: object }) =>
 *     Promise<{ reportId: string }>,
 *   stop: () => Promise<void>
 * }}
 */
export function createScenarios(ctx) {
  return {
    async runScenario(runId, scenario, opts) {
      throw new HttpError(501, 'not-implemented', 'scenarios are not implemented yet');
    },
    // Cancels pending scenario timers on shutdown.
    async stop() {},
  };
}
