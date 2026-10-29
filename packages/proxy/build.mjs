import { build } from 'esbuild';
import { statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const outfile = join(here, 'dist', 'air-proxy.mjs');

await build({
  entryPoints: [join(here, 'src', 'entry.js')],
  platform: 'node',
  target: 'node22',
  format: 'esm',
  bundle: true,
  outfile,
  logLevel: 'warning',
  banner: {
    js: "import { createRequire as __airCreateRequire } from 'node:module';\nconst require = __airCreateRequire(import.meta.url);",
  },
});

const size = statSync(outfile).size;
console.log(`air-proxy bundle: ${outfile} (${(size / 1024).toFixed(1)} KiB)`);
