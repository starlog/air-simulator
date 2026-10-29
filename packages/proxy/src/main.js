// air-proxy entry point. Full wiring is done by another task.
import { fileURLToPath } from 'node:url';

/**
 * Starts the proxy.
 * @returns {Promise<void>}
 */
export async function main() {
  console.log('[air-proxy] not wired yet');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
