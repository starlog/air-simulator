// Protocol Server entry point. Full wiring (database, controller, listeners) is done by another task.
import { fileURLToPath } from 'node:url';
import { loadServerConfig } from './config.js';

/**
 * Starts the Protocol Server.
 * @returns {Promise<void>}
 */
export async function main() {
  const cfg = loadServerConfig();
  console.log(`[air-simulator] protocol-server not wired yet (admin ${cfg.host}:${cfg.port}, ingest ${cfg.ingestHost}:${cfg.ingestPort})`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
