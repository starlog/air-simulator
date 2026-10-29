#!/usr/bin/env node
// Creates (or replaces) the symlink node_modules/protocol-designer pointing at the
// Protocol Designer checkout. The target is PROTOCOL_DESIGNER_DIR or <repo root>/../protocol.
// Never fails the install: a missing checkout only prints a warning.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const target = process.env.PROTOCOL_DESIGNER_DIR
  ? path.resolve(repoRoot, process.env.PROTOCOL_DESIGNER_DIR)
  : path.resolve(repoRoot, '..', 'protocol');
const linkPath = path.join(repoRoot, 'node_modules', 'protocol-designer');

function warn(message) {
  console.warn(`[link-designer] WARNING: ${message}`);
}

function main() {
  if (!fs.existsSync(path.join(target, 'package.json'))) {
    warn(`Protocol Designer not found at ${target} (no package.json).`);
    warn('Set PROTOCOL_DESIGNER_DIR to your protocol-designer checkout and run `npm run postinstall`.');
    return;
  }
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  let existing = null;
  try {
    existing = fs.lstatSync(linkPath);
  } catch {
    existing = null;
  }
  if (existing) {
    if (existing.isSymbolicLink() || existing.isFile()) fs.unlinkSync(linkPath);
    else fs.rmSync(linkPath, { recursive: true, force: true });
  }
  fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  console.log(`[link-designer] node_modules/protocol-designer -> ${target}`);
}

try {
  main();
} catch (err) {
  warn(`could not link protocol-designer: ${err && err.message ? err.message : err}`);
}
process.exit(0);
