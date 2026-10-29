// Local docker CLI wrappers (child_process). The runner is injectable for tests.
import { spawn } from 'node:child_process';

/** Default runner: exec(args) -> Promise<string stdout>, spawn(args) -> Readable of stdout. */
export const defaultRunner = {
  exec(args) {
    return new Promise((resolve, reject) => {
      const p = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { err += d; });
      p.on('error', reject);
      p.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err.trim() || `docker exited with ${code}`))));
    });
  },
  spawn(args) {
    const p = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => p.stdout.destroy(e));
    p.on('close', (code) => {
      if (code !== 0) p.stdout.destroy(new Error(err.trim() || `docker save exited with ${code}`));
    });
    return p.stdout;
  },
};

/**
 * Creates the local docker helper.
 * @param {{ runner?: { exec(args: string[]): Promise<string>, spawn(args: string[]): import('node:stream').Readable } }} [options]
 */
export function createDockerLocal({ runner = defaultRunner } = {}) {
  return {
    /** @returns {Promise<{ id: string, os: string, architecture: string, sizeBytes: number }>} */
    async inspect(ref) {
      const out = await runner.exec(['image', 'inspect', ref]);
      const arr = JSON.parse(out);
      const d = Array.isArray(arr) ? arr[0] : arr;
      if (!d) throw new Error(`이미지를 찾을 수 없습니다: ${ref}`);
      return { id: d.Id, os: d.Os, architecture: d.Architecture, sizeBytes: Number(d.Size) || 0 };
    },
    /** @returns {import('node:stream').Readable} tar stream of `docker save <ref>` */
    save(ref) {
      return runner.spawn(['save', ref]);
    },
  };
}

export const inspect = (ref, opts) => createDockerLocal(opts).inspect(ref);
export const save = (ref, opts) => createDockerLocal(opts).save(ref);
