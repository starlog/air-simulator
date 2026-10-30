import test from 'node:test';
import assert from 'node:assert/strict';
import Dockerode from 'dockerode';
import { buildTar, createDocker } from '../server/runs/docker.js';
import { HttpError } from '../server/errors.js';

test('buildTar writes valid ustar headers and 512-byte blocks', () => {
  const tar = buildTar([
    { path: '/etc/a.txt', content: 'hello', mode: 0o600, uid: 1000, gid: 1001 },
    { path: 'b.bin', content: Buffer.alloc(600, 1) },
  ]);
  assert.equal(tar.length % 512, 0);
  // a: header + 1 data block, b: header + 2 data blocks, 2 end blocks
  assert.equal(tar.length, 512 * (2 + 3 + 2));
  const h = tar.subarray(0, 512);
  assert.equal(h.toString('utf8', 0, 9), 'etc/a.txt');
  assert.equal(h.toString('ascii', 257, 262), 'ustar');
  assert.equal(parseInt(h.toString('ascii', 100, 107), 8), 0o600);
  assert.equal(parseInt(h.toString('ascii', 108, 115), 8), 1000);
  assert.equal(parseInt(h.toString('ascii', 124, 135), 8), 5);
  assert.equal(String.fromCharCode(h[156]), '0');
  const stored = parseInt(h.toString('ascii', 148, 154), 8);
  const copy = Buffer.from(h);
  copy.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of copy) sum += b;
  assert.equal(stored, sum);
  assert.equal(tar.toString('utf8', 512, 517), 'hello');
  assert.equal(parseInt(tar.toString('ascii', 512 * 2 + 124, 512 * 2 + 135), 8), 600);
  assert.ok(tar.subarray(tar.length - 1024).every((b) => b === 0));
});

/** Replaces Dockerode#getContainer for one test (the adapter builds its own Dockerode instance). */
function stubGetContainer(t, putArchive) {
  const orig = Dockerode.prototype.getContainer;
  Dockerode.prototype.getContainer = function getContainer(id) {
    return { id, putArchive: (tar, opts) => putArchive(id, tar, opts) };
  };
  t.after(() => {
    Dockerode.prototype.getContainer = orig;
  });
}

test('putFiles: archive path defaults to / and the third argument sets it (M4 §K2); tar entries keep modes', async (t) => {
  const seen = [];
  stubGetContainer(t, async (id, tar, opts) => {
    seen.push({ id, tar, opts });
  });
  const docker = createDocker({ socketPath: '/nonexistent.sock' });
  await docker.putFiles('c1', [{ path: '/etc/airsim/ca.pem', content: 'CA' }]);
  await docker.putFiles('c2', [{ path: 'ca.pem', content: 'CA' }], {});
  await docker.putFiles('c3', [
    { path: 'ca.pem', content: 'CA', mode: 0o644, uid: 10001, gid: 10001 },
    { path: 'store-key.pem', content: 'KEY', mode: 0o600, uid: 10001, gid: 10001 },
  ], { path: '/run/airsim/tls' });
  assert.deepEqual(seen.map((x) => [x.id, x.opts]), [
    ['c1', { path: '/' }],
    ['c2', { path: '/' }],
    ['c3', { path: '/run/airsim/tls' }],
  ]);
  assert.equal(seen[0].tar.toString('utf8', 0, 14), 'etc/airsim/ca.');
  const key = seen[2].tar.subarray(1024, 1536); // second header (first entry: header + 1 data block)
  assert.equal(key.toString('utf8', 0, 13), 'store-key.pem');
  assert.equal(parseInt(key.toString('ascii', 100, 107), 8), 0o600);
  assert.equal(parseInt(key.toString('ascii', 108, 115), 8), 10001);
  assert.equal(parseInt(key.toString('ascii', 116, 123), 8), 10001);
});

test('putFiles: engine errors become HttpError 502 docker-error with details.engineStatus', async (t) => {
  stubGetContainer(t, async () => {
    // Real engine answer (Docker Desktop 29): 400 'container rootfs is marked read-only'.
    const err = new Error('(HTTP code 400) client error, bad parameters - container rootfs is marked read-only');
    err.statusCode = 400;
    throw err;
  });
  const docker = createDocker({ socketPath: '/nonexistent.sock' });
  await assert.rejects(docker.putFiles('p1', [{ path: 'ca.pem', content: 'x' }], { path: '/run/airsim/tls' }), (err) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status ?? err.statusCode, 502);
    assert.equal(err.code, 'docker-error');
    assert.equal(err.details?.engineStatus, 400);
    assert.match(err.message, /read-only/);
    return true;
  });
});

const dockerTest = process.env.AIRSIM_DOCKER_TESTS === '1' ? test : test.skip;

dockerTest('docker: network, container with static IP, putFiles, logs, cleanup by label', async () => {
  const docker = createDocker({});
  const image = 'nginx:1.27-alpine';
  const runId = `t${Math.random().toString(36).slice(2, 8)}`;
  const label = `io.aircode.sim.run=${runId}`;
  const labels = { 'io.aircode.sim.run': runId };
  await docker.ping();
  assert.ok((await docker.info()).memTotal > 0);
  if (!(await docker.imageInspect(image))) {
    return; // image not available locally; never pull from external networks
  }
  try {
    await docker.createNetwork({ name: `airsim-${runId}`, subnet: '10.231.77.0/24', gateway: '10.231.77.1', internal: true, labels });
    const id = await docker.createContainer({
      name: `airsim-${runId}-c`, image, cmd: ['sh', '-c', 'cat /x.txt; sleep 30'], labels,
      network: { name: `airsim-${runId}`, ip: '10.231.77.10', aliases: ['mod'] },
    });
    await docker.putFiles(id, [{ path: '/x.txt', content: 'hello-docker\n', mode: 0o644 }]);
    await docker.start(id);
    let logs = '';
    for (let i = 0; i < 50 && !logs.includes('hello-docker'); i++) {
      await new Promise((r) => setTimeout(r, 100));
      logs = await docker.logs(id, { tail: 10 });
    }
    assert.equal(logs, 'hello-docker\n');
    const info = await docker.inspectContainer(id);
    const ep = info.NetworkSettings.Networks[`airsim-${runId}`];
    assert.equal(ep.IPAMConfig.IPv4Address, '10.231.77.10');
    assert.equal(ep.IPAddress, '10.231.77.10');
    assert.ok(ep.Aliases.includes('mod'));
    await docker.stop(id, 1);
  } finally {
    const { containers, networks } = await docker.listByLabel(label);
    for (const c of containers) await docker.remove(c.Id, { force: true });
    for (const n of networks) await docker.removeNetwork(n.Name);
  }
});

dockerTest('docker: read-only rootfs refuses path /, a named volume accepts files at its mount point (§K2)', async () => {
  const docker = createDocker({});
  const image = 'node:22-alpine';
  if (!(await docker.imageInspect(image))) return; // never pull from external networks
  const runId = `t${Math.random().toString(36).slice(2, 8)}`;
  const labels = { 'io.aircode.sim.run': runId };
  const volume = `airsim_${runId}_svc_tls`;
  let id;
  try {
    id = await docker.createContainer({
      name: `airsim-${runId}-ro`, image, labels, cmd: ['sh', '-c', 'ls -ln /run/airsim/tls; cat /run/airsim/tls/ca.pem'],
      readonlyRootfs: true, tmpfs: { '/tmp': 'rw,noexec,nosuid,size=8m' },
      mounts: [{ type: 'volume', source: volume, target: '/run/airsim/tls', labels }],
    });
    await assert.rejects(docker.putFiles(id, [{ path: '/run/airsim/tls/ca.pem', content: 'x' }]), (err) => {
      assert.equal(err.code, 'docker-error');
      assert.ok(err.details?.engineStatus >= 400);
      return true;
    });
    await docker.putFiles(id, [
      { path: 'ca.pem', content: 'CA-PEM\n', mode: 0o644, uid: 10001, gid: 10001 },
      { path: 'svc-key.pem', content: 'KEY\n', mode: 0o600, uid: 10001, gid: 10001 },
    ], { path: '/run/airsim/tls' });
    await docker.start(id);
    let logs = '';
    for (let i = 0; i < 50 && !logs.includes('CA-PEM'); i++) {
      await new Promise((r) => setTimeout(r, 100));
      logs = await docker.logs(id, { tail: 20 });
    }
    assert.match(logs, /-rw------- +1 10001 +10001 .*svc-key\.pem/);
    assert.match(logs, /CA-PEM/);
  } finally {
    if (id) await docker.remove(id, { force: true });
    await docker.removeVolume(volume);
  }
});
