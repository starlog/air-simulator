// Host memory capacity check for runs (M3 §S9).
// Stub created by server-wiring-m3; the capacity feature task replaces the bodies, keeping the export names.
import { HttpError } from '../errors.js';

const MiB = 1024 * 1024;
/** Default memory reservation of a Target without resources.memoryReservation. */
export const DEFAULT_TARGET_RESERVATION = 256 * MiB;
/** Reservation per proxy and for the driver. */
export const PROXY_RESERVATION = 128 * MiB;
export const DRIVER_RESERVATION = 128 * MiB;

/**
 * Creates the capacity service. limit = docker.info().memTotal × config.memoryHeadroom.
 * @param {object} ctx Application context (store, docker, config.memoryHeadroom).
 * @returns {{
 *   check: (config: object, user?: object) => Promise<void>,
 *   reservationOf: (config: object) => number,
 *   summary: () => Promise<{ memTotal: number, limit: number, reserved: number,
 *     runs: Array<{ runId: string, owner: object|null, reservationBytes: number, status: string }>,
 *     usage: { memBytes: number|null, cpuPercent: number|null } }>
 * }}
 *   check throws HttpError 429 'capacity-exceeded' { requested, reserved, limit } when the run does not fit.
 */
export function createCapacity(ctx) {
  return {
    // No-op until implemented: every run fits.
    async check(config, user) {},
    reservationOf(config) {
      return 0;
    },
    async summary() {
      throw new HttpError(501, 'not-implemented', 'capacity is not implemented yet');
    },
  };
}
