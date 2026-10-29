// Bundles server.js (and the ws package) with esbuild and copies the Fleet Dispatch snapshot into dist/snapshots/.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, 'dist');
const snapDir = resolve(here, '../../../../packages/protocol-server/test/fixtures/designer');
const SNAPSHOTS = ['fleet-dispatch-realtime-api@1.0.0.json'];

rmSync(dist, { recursive: true, force: true });
mkdirSync(resolve(dist, 'snapshots'), { recursive: true });
await build({
  entryPoints: [resolve(here, 'server.js')],
  outfile: resolve(dist, 'server.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // ws is CommonJS: give the bundled code a require() for node built-ins.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
for (const f of SNAPSHOTS) copyFileSync(resolve(snapDir, f), resolve(dist, 'snapshots', f));
console.log('ws-stub built:', dist);
