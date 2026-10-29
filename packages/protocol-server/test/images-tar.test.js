import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import { buildTar } from '../server/runs/docker.js';
import { stripRepoTags, readManifest, configImageId, normalizeEntryName } from '../server/images/tar.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');

async function collect(stream) {
  const parts = [];
  for await (const c of stream) parts.push(c);
  return Buffer.concat(parts);
}

/** Lists { name, type, content } of every entry of an uncompressed tar (test-side parser). */
function listTar(buf) {
  const out = [];
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.toString('utf8', 0, 100).replace(/\0.*$/s, '');
    const size = parseInt(h.toString('ascii', 124, 136).replace(/\0.*$/s, '').trim() || '0', 8);
    // checksum must be valid
    const copy = Buffer.from(h);
    copy.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of copy) sum += b;
    assert.equal(parseInt(h.toString('ascii', 148, 154), 8), sum, `checksum of ${name}`);
    out.push({ name, type: String.fromCharCode(h[156]), content: buf.subarray(off + 512, off + 512 + size) });
    off += 512 + size + ((512 - (size % 512)) % 512);
  }
  return out;
}

function dockerSaveLike({ repoTags = ['evil/thing:1.0.0', 'aircode/air-proxy:latest'], layerSize = 70000 } = {}) {
  const config = Buffer.from(JSON.stringify({ architecture: 'arm64', os: 'linux', config: { Labels: { a: 'b' } } }));
  const configHex = sha(config);
  const layer = Buffer.alloc(layerSize);
  for (let i = 0; i < layer.length; i++) layer[i] = (i * 31) % 251;
  const layerHex = sha(layer);
  const manifest = [{ Config: `blobs/sha256/${configHex}`, RepoTags: repoTags, Layers: [`blobs/sha256/${layerHex}`] }];
  const index = {
    schemaVersion: 2,
    manifests: [{
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: `sha256:${'1'.repeat(64)}`,
      size: 1,
      annotations: { 'io.containerd.image.name': 'docker.io/evil/thing:1.0.0', 'org.opencontainers.image.ref.name': '1.0.0', keep: 'me' },
    }],
  };
  const tar = buildTar([
    { path: `blobs/sha256/${layerHex}`, content: layer },
    { path: `blobs/sha256/${configHex}`, content: config },
    { path: 'index.json', content: JSON.stringify(index) },
    { path: 'manifest.json', content: JSON.stringify(manifest) },
    { path: 'oci-layout', content: '{"imageLayoutVersion":"1.0.0"}' },
    { path: 'repositories', content: JSON.stringify({ 'evil/thing': { '1.0.0': configHex } }) },
  ]);
  return { tar, configHex, layerHex, layer, config };
}

/** Splits a buffer into irregular chunks to exercise boundary handling. */
function chunked(buf, size = 333) {
  const parts = [];
  for (let i = 0; i < buf.length; i += size) parts.push(buf.subarray(i, i + size));
  return Readable.from(parts);
}

test('stripRepoTags: gzip input -> tar with RepoTags null, layer and config bytes intact', async () => {
  const { tar, configHex, layerHex, layer, config } = dockerSaveLike();
  let seen = null;
  const out = await collect(stripRepoTags(chunked(gzipSync(tar)), { onManifest: (m) => { seen = m; } }));
  assert.equal(out.length % 512, 0);
  const entries = listTar(out);
  const byName = Object.fromEntries(entries.map((e) => [e.name, e]));
  assert.deepEqual(entries.map((e) => e.name), [
    `blobs/sha256/${layerHex}`, `blobs/sha256/${configHex}`, 'index.json', 'manifest.json', 'oci-layout', 'repositories',
  ]);
  const manifest = JSON.parse(byName['manifest.json'].content.toString('utf8'));
  assert.equal(manifest.length, 1);
  assert.equal(manifest[0].RepoTags, null);
  assert.equal(manifest[0].Config, `blobs/sha256/${configHex}`);
  assert.deepEqual(manifest[0].Layers, [`blobs/sha256/${layerHex}`]);
  assert.ok(byName[`blobs/sha256/${layerHex}`].content.equals(layer));
  assert.equal(sha(byName[`blobs/sha256/${layerHex}`].content), layerHex);
  assert.ok(byName[`blobs/sha256/${configHex}`].content.equals(config));
  const index = JSON.parse(byName['index.json'].content.toString('utf8'));
  assert.deepEqual(index.manifests[0].annotations, { keep: 'me' });
  assert.deepEqual(JSON.parse(byName.repositories.content.toString('utf8')), {});
  assert.equal(byName['oci-layout'].content.toString(), '{"imageLayoutVersion":"1.0.0"}');
  // original manifest reported to the caller
  assert.deepEqual(seen[0].RepoTags, ['evil/thing:1.0.0', 'aircode/air-proxy:latest']);
  assert.equal(configImageId(seen[0]), `sha256:${configHex}`);
  // end-of-archive marker kept
  assert.ok(out.subarray(out.length - 1024).every((b) => b === 0));
});

test('stripRepoTags: plain tar input works too and readManifest reads gzip/tar', async () => {
  const { tar, configHex } = dockerSaveLike({ repoTags: ['a/b:c'] });
  const out = await collect(stripRepoTags(chunked(tar, 1000)));
  const m = await readManifest(out);
  assert.equal(m[0].RepoTags, null);
  const orig = await readManifest(Readable.from([gzipSync(tar)]));
  assert.deepEqual(orig[0].RepoTags, ['a/b:c']);
  assert.equal(configImageId(orig[0]), `sha256:${configHex}`);
  assert.equal(configImageId({ Config: `${configHex}.json` }), `sha256:${configHex}`);
});

test('stripRepoTags: ./manifest.json is stripped as well', async () => {
  const tar = buildTar([
    { path: './manifest.json', content: JSON.stringify([{ Config: 'x.json', RepoTags: ['x:1'], Layers: [] }]) },
  ]);
  const out = await collect(stripRepoTags(Readable.from([tar])));
  const m = await readManifest(out);
  assert.equal(m[0].RepoTags, null);
  assert.equal(normalizeEntryName('./a/../manifest.json'), 'manifest.json');
});

test('stripRepoTags: refuses archives without manifest.json and symlinked control files', async () => {
  const noManifest = buildTar([{ path: 'layer.tar', content: 'x' }]);
  await assert.rejects(collect(stripRepoTags(Readable.from([gzipSync(noManifest)]))), /manifest\.json not found/);

  const link = buildTar([{ path: 'evil.json', content: '[]' }]);
  // turn the entry into a symlink named manifest.json
  const h = link.subarray(0, 512);
  h.fill(0, 0, 100);
  h.write('manifest.json', 0, 'utf8');
  h.write('00000000000\0', 124, 12, 'ascii');
  h.write('2', 156, 1, 'ascii');
  h.write('evil.json', 157, 'utf8');
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const symlinkTar = Buffer.concat([h, Buffer.alloc(1024)]);
  await assert.rejects(collect(stripRepoTags(Readable.from([symlinkTar]))), /regular file/);
});

test('stripRepoTags: corrupt header and truncated archives error', async () => {
  const { tar } = dockerSaveLike();
  const bad = Buffer.from(tar);
  bad[0] ^= 0xff;
  await assert.rejects(collect(stripRepoTags(Readable.from([bad]))), /checksum/);
  await assert.rejects(collect(stripRepoTags(Readable.from([tar.subarray(0, 512 + 1000)]))), /truncated/);
});
