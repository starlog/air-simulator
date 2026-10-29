#!/usr/bin/env node
// Usage: node scripts/check-syntax.mjs <file...>
// Parses each file with esbuild's transform (loader derived from the extension) and
// reports syntax errors. Exits 1 on any error, 0 otherwise (or when esbuild is unavailable).
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(path.join(scriptDir, 'check-syntax.mjs'));

let esbuild;
try {
  esbuild = require('esbuild');
} catch {
  console.log('esbuild unavailable, skipped');
  process.exit(0);
}

const LOADERS = { '.js': 'js', '.mjs': 'js', '.cjs': 'js', '.jsx': 'jsx' };

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error('usage: node scripts/check-syntax.mjs <file...>');
  process.exit(2);
}

let failed = 0;
for (const file of files) {
  const ext = path.extname(file).toLowerCase();
  const loader = LOADERS[ext] || 'js';
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch (err) {
    console.error(`${file}: cannot read (${err.message})`);
    failed++;
    continue;
  }
  try {
    esbuild.transformSync(source, { loader, sourcefile: file, format: 'esm', logLevel: 'silent' });
  } catch (err) {
    failed++;
    const errors = Array.isArray(err.errors) && err.errors.length ? err.errors : [{ text: err.message }];
    for (const e of errors) {
      const loc = e.location ? `:${e.location.line}:${e.location.column + 1}` : '';
      console.error(`${file}${loc}: ${e.text}`);
    }
  }
}

if (failed) {
  console.error(`${failed} file(s) with syntax errors`);
  process.exit(1);
}
console.log(`syntax ok (${files.length} file(s))`);
