#!/usr/bin/env node
// Ensures the throwaway test MongoDB (container airsim-test-mongo, 127.0.0.1:27018, data in tmpfs) is running.
// Tests create and drop hundreds of databases; keeping that off the shared `mongodb` container (whose data
// lives on a macOS bind mount and jams under that load) makes the suites reliable.
// Skipped when MONGODB_URI is set to something else, so CI or a developer can point tests elsewhere.
import { execFileSync } from 'node:child_process';

const NAME = 'airsim-test-mongo';
const PORT = 27018;
const IMAGE = process.env.AIRSIM_TEST_MONGO_IMAGE || 'mongo:7';
const DEFAULT_URI = `mongodb://127.0.0.1:${PORT}`;

const uri = process.env.MONGODB_URI;
if (uri && uri !== DEFAULT_URI) {
  console.log(`test-mongo: MONGODB_URI=${uri} is set; not managing ${NAME}`);
  process.exit(0);
}

const docker = (args, opts = {}) => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();

function state() {
  try {
    return docker(['inspect', '-f', '{{.State.Running}}', NAME]) === 'true' ? 'running' : 'stopped';
  } catch {
    return 'missing';
  }
}

const s = state();
if (s === 'missing') {
  docker(['run', '-d', '--name', NAME, '--label', 'io.aircode.test=mongo',
    '-p', `127.0.0.1:${PORT}:27017`, '--tmpfs', '/data/db:rw,size=2g',
    IMAGE, '--quiet', '--wiredTigerCacheSizeGB', '0.5']);
  console.log(`test-mongo: started ${NAME} (${IMAGE}) on ${DEFAULT_URI}`);
} else if (s === 'stopped') {
  docker(['start', NAME]);
  console.log(`test-mongo: restarted ${NAME}`);
}

for (let i = 0; i < 60; i += 1) {
  try {
    if (docker(['exec', NAME, 'mongosh', '--quiet', '--eval', 'db.adminCommand({ ping: 1 }).ok']) === '1') process.exit(0);
  } catch {
    // not ready yet
  }
  execFileSync('sleep', ['0.5']);
}
console.error(`test-mongo: ${NAME} did not become ready`);
process.exit(1);
