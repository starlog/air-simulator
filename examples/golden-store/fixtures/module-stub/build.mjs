// Bundles server.js with esbuild and copies the Designer snapshots into dist/snapshots/.
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const dist = resolve(here, 'dist');
const snapDir = resolve(here, '../../../../packages/protocol-server/test/fixtures/designer');
const SNAPSHOTS = ['online-store-api@1.1.0.json', 'online-store-api@2.0.0.json'];

rmSync(dist, { recursive: true, force: true });
mkdirSync(resolve(dist, 'snapshots'), { recursive: true });
await build({
  entryPoints: [resolve(here, 'server.js')],
  outfile: resolve(dist, 'server.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
});
for (const f of SNAPSHOTS) copyFileSync(resolve(snapDir, f), resolve(dist, 'snapshots', f));
console.log('module-stub built:', dist);
