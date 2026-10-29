import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { Readable } from 'node:stream';
import http from 'node:http';
import { createAdminApp } from '../server/app.js';
import { createImages, parseImageRef, isReleaseTag } from '../server/images/index.js';
import { buildTar, createDocker } from '../server/runs/docker.js';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const clone = (v) => (v === undefined ? v : structuredClone(v));
const ORIGIN = 'https://sim.test';

// ── Archives ──────────────────────────────────────────────────────────────────

/** A docker-save-like archive (legacy layout, loadable by a real docker too). */
function imageArchive({ arch = 'arm64', os = 'linux', labels = {}, repoTags = ['evil/name:1'], seed = 'a' } = {}) {
  const layer = buildTar([{ path: 'hello.txt', content: `hello ${seed}`, mtime: 1700000000 }]);
  const layerHex = sha(layer);
  const config = Buffer.from(JSON.stringify({
    architecture: arch,
    os,
    config: { Labels: labels, Cmd: ['/hello'] },
    rootfs: { type: 'layers', diff_ids: [`sha256:${layerHex}`] },
    history: [{ created_by: `test ${seed}` }],
  }));
  const configHex = sha(config);
  const manifest = [{ Config: `${configHex}.json`, RepoTags: repoTags, Layers: [`${layerHex}/layer.tar`] }];
  const tar = buildTar([
    { path: `${layerHex}/layer.tar`, content: layer, mtime: 1700000000 },
    { path: `${configHex}.json`, content: config, mtime: 1700000000 },
    { path: 'manifest.json', content: JSON.stringify(manifest), mtime: 1700000000 },
  ]);
  return { gz: gzipSync(tar), imageId: `sha256:${configHex}` };
}

function parseTar(buf) {
  const out = {};
  let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const name = h.toString('utf8', 0, 100).replace(/\0.*$/s, '');
    const size = parseInt(h.toString('ascii', 124, 136).replace(/\0.*$/s, '').trim() || '0', 8);
    out[name] = buf.subarray(off + 512, off + 512 + size);
    off += 512 + size + ((512 - (size % 512)) % 512);
  }
  return out;
}

// ── Fakes ─────────────────────────────────────────────────────────────────────

function fakeDocker() {
  const images = new Map(); // id -> inspect
  const tags = new Map(); // ref -> id
  const loads = [];
  const resolve = (ref) => (images.has(ref) ? ref : tags.get(ref.includes(':') ? ref : `${ref}:latest`));
  const inspectOf = (id) => {
    const img = images.get(id);
    if (!img) return null;
    return { ...clone(img), RepoTags: [...tags].filter(([, v]) => v === id).map(([k]) => k) };
  };
  return {
    images,
    tags,
    loads,
    async info() {
      return { os: 'Docker Desktop', arch: 'aarch64', memTotal: 1 };
    },
    async imageInspect(ref) {
      const id = resolve(ref);
      return id ? inspectOf(id) : null;
    },
    async loadImage(stream) {
      const parts = [];
      for await (const c of stream) parts.push(c);
      const files = parseTar(Buffer.concat(parts));
      const manifest = JSON.parse(files['manifest.json'].toString('utf8'));
      loads.push(manifest);
      const cfgBuf = files[manifest[0].Config];
      const cfg = JSON.parse(cfgBuf.toString('utf8'));
      const id = `sha256:${sha(cfgBuf)}`;
      images.set(id, { Id: id, Os: cfg.os, Architecture: cfg.architecture, Size: 1234, Config: { Labels: cfg.config?.Labels || {} } });
      // A real docker would apply RepoTags here: emulate it so a missing strip is visible.
      for (const t of manifest[0].RepoTags || []) tags.set(t, id);
      return { imageIds: [id], refs: [], output: '' };
    },
    async tagImage(imageId, ref) {
      const id = resolve(imageId);
      if (!id) throw Object.assign(new Error('no such image'), { details: { engineStatus: 404 } });
      tags.set(ref, id);
    },
    async removeImage(ref) {
      if (tags.has(ref)) {
        const id = tags.get(ref);
        tags.delete(ref);
        if (![...tags.values()].includes(id)) images.delete(id);
        return true;
      }
      if (images.has(ref)) {
        images.delete(ref);
        return true;
      }
      return false;
    },
  };
}

function fakeTeam() {
  const users = new Map();
  const tokens = new Map();
  const images = new Map();
  const repos = new Map();
  const baselines = new Map();
  const revs = [];
  const audit = [];
  return {
    _audit: audit,
    _revs: revs,
    users: {
      async get(id) { return clone(users.get(id)) ?? null; },
      _add(u) { users.set(u._id, u); },
    },
    tokens: {
      async findActive(t) { return tokens.has(t) ? { userId: tokens.get(t) } : null; },
      _add(t, userId) { tokens.set(t, userId); },
    },
    images: {
      async get(id) { return clone(images.get(id)) ?? null; },
      async getByRef(ref) { return clone([...images.values()].find((d) => d.refs.some((r) => r.ref === ref))) ?? null; },
      async list({ q } = {}) {
        return clone([...images.values()].filter((d) => !q || d.refs.some((r) => r.ref.includes(q))));
      },
      async upsert(doc) {
        const cur = images.get(doc._id) || { _id: doc._id, refs: [], tagHistory: [] };
        Object.assign(cur, clone(doc));
        images.set(doc._id, cur);
        return clone(cur);
      },
      async addRef(imageId, { ref, taggedBy }) {
        const now = new Date();
        let previousId = null;
        for (const d of images.values()) {
          if (d._id !== imageId && d.refs.some((r) => r.ref === ref)) {
            previousId = d._id;
            d.refs = d.refs.filter((r) => r.ref !== ref);
          }
        }
        const d = images.get(imageId) || { _id: imageId, refs: [], tagHistory: [] };
        d.refs = d.refs.filter((r) => r.ref !== ref);
        d.refs.push({ ref, taggedAt: now, taggedBy });
        if (previousId) d.tagHistory.push({ ref, previousId, at: now, by: taggedBy });
        images.set(imageId, d);
        return { previousId };
      },
      async removeRef(ref) {
        let changed = false;
        for (const d of images.values()) {
          const n = d.refs.length;
          d.refs = d.refs.filter((r) => r.ref !== ref);
          changed ||= d.refs.length !== n;
        }
        return changed;
      },
    },
    repos: {
      async getOwners(repo) { return [...(repos.get(repo) || [])]; },
      async setOwners(repo, emails) {
        const owners = [...new Set(emails.map((e) => e.trim().toLowerCase()))];
        repos.set(repo, owners);
        return owners;
      },
      async claim(repo, email) {
        if (!(repos.get(repo) || []).length) repos.set(repo, [email.toLowerCase()]);
        return [...repos.get(repo)];
      },
    },
    baselines: {
      async list() { return clone([...baselines.values()]); },
      async getRevision(name, revision) {
        return clone(revs.find((r) => r.baselineId === name && r.revision === Number(revision))) ?? null;
      },
      _add(name, imageIds) {
        const b = baselines.get(name) || { _id: name, latestRevision: 0 };
        b.latestRevision += 1;
        baselines.set(name, b);
        revs.push({ baselineId: name, revision: b.latestRevision, imageIds });
      },
    },
    audit: {
      async record(e) { audit.push(clone(e)); },
    },
  };
}

function fakeStore() {
  const runs = new Map();
  return {
    _runs: runs,
    runs: {
      async list({ status } = {}) {
        let items = [...runs.values()];
        if (status) items = items.filter((r) => (Array.isArray(status) ? status.includes(r.status) : r.status === status));
        return { items: clone(items), nextCursor: null };
      },
      async get(id) { return clone(runs.get(id)) ?? null; },
    },
  };
}

const pat = () => `airsim_pat_${randomBytes(32).toString('base64url')}`;

// ── Harness ───────────────────────────────────────────────────────────────────

let server;
let base;
let ctx;
const T = {};

before(async () => {
  const team = fakeTeam();
  const people = {
    admin: { _id: 'u-admin', email: 'admin@aircode.test', name: 'Admin', role: 'admin' },
    alice: { _id: 'u-alice', email: 'alice@aircode.test', name: 'Alice', role: 'member' },
    bob: { _id: 'u-bob', email: 'bob@aircode.test', name: 'Bob', role: 'member' },
  };
  for (const [k, u] of Object.entries(people)) {
    team.users._add(u);
    T[k] = pat();
    team.tokens._add(T[k], u._id);
  }
  ctx = {
    config: {
      authMode: 'google', publicUrl: ORIGIN, sessionSecret: 'test-secret', serverPlatform: 'linux/arm64',
      immutableReleaseTags: true, maxImageUpload: 1024 * 1024, proxyImage: 'aircode/air-proxy:0.1.0',
    },
    team,
    store: fakeStore(),
    docker: fakeDocker(),
    log: { warn() {}, info() {}, error() {} },
  };
  ctx.images = createImages(ctx);
  const app = createAdminApp(ctx);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/sim/images`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function call(who, method, path, body, headers = {}) {
  const h = { authorization: `Bearer ${T[who]}`, ...headers };
  let payload = body;
  if (body !== undefined && !Buffer.isBuffer(body)) {
    h['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  const res = await fetch(base + path, { method, headers: h, body: payload });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, body: json };
}

const upload = (who, gz, tags) => call(who, 'PUT', `/upload?tags=${encodeURIComponent(tags.join(','))}`, gz, { 'content-type': 'application/gzip' });
const enc = encodeURIComponent;
const LABELS = { 'io.aircode.sim.server.name': 'store-api', 'io.aircode.sim.server.version': '1.0.0', 'io.aircode.sim.protocols': '[{"name":"Store","version":"1.0.0"}]' };

let img1;
let img2;

test('helpers: ref parsing and release tags', () => {
  assert.equal(parseImageRef('aircode/store-api').ref, 'aircode/store-api:latest');
  assert.deepEqual(parseImageRef('localhost:5000/a/b:1.2.3'), { ref: 'localhost:5000/a/b:1.2.3', repo: 'localhost:5000/a/b', tag: '1.2.3' });
  assert.throws(() => parseImageRef('a/b@sha256:abc'), /invalid image reference/);
  assert.throws(() => parseImageRef('Bad/Name:1'), /invalid image reference/);
  assert.ok(isReleaseTag('1.0.0'));
  assert.ok(isReleaseTag('v2.3.4'));
  assert.ok(!isReleaseTag('1.0.0-rc.1'));
  assert.ok(!isReleaseTag('latest'));
});

test('unauthenticated requests are refused', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 401);
});

test('HEAD by id: 404 before upload', async () => {
  const a = imageArchive({ labels: LABELS, seed: 'one' });
  const res = await fetch(`${base}/by-id/${enc(a.imageId)}`, { method: 'HEAD', headers: { authorization: `Bearer ${T.alice}` } });
  assert.equal(res.status, 404);
});

test('upload: strips RepoTags, loads, tags, claims the repo and records metadata', async () => {
  const a = imageArchive({ labels: LABELS, seed: 'one', repoTags: ['evil/name:1', 'aircode/air-proxy:0.1.0'] });
  const res = await upload('alice', a.gz, ['aircode/store-api:1.0.0', 'aircode/store-api:latest']);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  img1 = res.body.imageId;
  assert.equal(img1, a.imageId);
  assert.deepEqual(res.body.tags, ['aircode/store-api:1.0.0', 'aircode/store-api:latest']);
  assert.equal(res.body.platform, 'linux/arm64');
  assert.equal(res.body.sizeBytes, 1234);
  assert.equal(res.body.metadata.serverName, 'store-api');
  assert.equal(res.body.metadata.releaseVersion, '1.0.0');

  // docker load saw a stripped manifest; the archive's own names were never applied
  const loaded = ctx.docker.loads.at(-1);
  assert.equal(loaded[0].RepoTags, null);
  assert.equal(ctx.docker.tags.has('evil/name:1'), false);
  assert.equal(ctx.docker.tags.has('aircode/air-proxy:0.1.0'), false);
  assert.equal(ctx.docker.tags.get('aircode/store-api:1.0.0'), img1);

  const head = await fetch(`${base}/by-id/${enc(img1)}`, { method: 'HEAD', headers: { authorization: `Bearer ${T.bob}` } });
  assert.equal(head.status, 200);

  const owners = await call('bob', 'GET', `/repos/${enc('aircode/store-api')}/owners`);
  assert.deepEqual(owners.body, { repo: 'aircode/store-api', owners: ['alice@aircode.test'] });
  // unencoded repo path works too
  const owners2 = await call('bob', 'GET', '/repos/aircode/store-api/owners');
  assert.deepEqual(owners2.body.owners, ['alice@aircode.test']);

  const list = await call('bob', 'GET', '/?q=store');
  assert.equal(list.status, 200);
  assert.equal(list.body.items.length, 1);
  assert.equal(list.body.items[0]._id, img1);
  assert.equal(list.body.items[0].uploadedBy.email, 'alice@aircode.test');

  const one = await call('bob', 'GET', `/${enc('aircode/store-api:1.0.0')}`);
  assert.equal(one.status, 200);
  assert.deepEqual(one.body.usedBy, { runs: [], baselines: [] });

  const pushAudit = ctx.team._audit.find((e) => e.action === 'image.push');
  assert.equal(pushAudit.actor.email, 'alice@aircode.test');
  assert.deepEqual(pushAudit.target, { kind: 'image', id: img1 });
});

test('upload: internal-image is refused', async () => {
  const a = imageArchive({ seed: 'proxy' });
  const res = await upload('admin', a.gz, ['aircode/air-proxy:9.9.9']);
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'internal-image');
  const tag = await call('admin', 'POST', '/tag', { imageId: img1, ref: 'aircode/air-proxy:latest' });
  assert.equal(tag.body.code, 'internal-image');
});

test('upload: platform-mismatch is refused and the loaded image is dropped', async () => {
  const a = imageArchive({ arch: 'amd64', seed: 'x86' });
  const res = await upload('alice', a.gz, ['aircode/other:1.0.0']);
  assert.equal(res.status, 400);
  assert.equal(res.body.code, 'platform-mismatch');
  assert.equal(res.body.serverPlatform, 'linux/arm64');
  assert.equal(ctx.docker.images.has(a.imageId), false);
  assert.equal((await ctx.team.images.get(a.imageId)), null);
});

test('upload: invalid archives and size cap', async () => {
  const notTar = await upload('alice', gzipSync(Buffer.from('not a tar at all')), ['aircode/x:1']);
  assert.equal(notTar.status, 400);
  assert.equal(notTar.body.code, 'invalid-archive');
  const noTags = await upload('alice', imageArchive({ seed: 'n' }).gz, []);
  assert.equal(noTags.status, 400);
  // The server refuses an over-limit Content-Length before reading the body and closes the connection, so a client
  // that is still writing can see EPIPE before the response. Send only the headers and read the answer first.
  const tooBig = await declaredUpload('alice', 1024 * 1024 + 10, ['aircode/x:1']);
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.body.code, 'upload-too-large');
});

/** PUT /upload declaring `length` bytes without sending them; resolves with the early answer. */
function declaredUpload(who, length, tags) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}/upload?tags=${encodeURIComponent(tags.join(','))}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${T[who]}`, 'content-type': 'application/gzip', 'content-length': String(length) },
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        req.destroy();
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : null });
      });
    });
    req.on('error', reject);
    req.flushHeaders();
  });
}

test('upload: streamed body over the cap without content-length -> 413', async () => {
  const svc = createImages({ ...ctx, config: { ...ctx.config, maxImageUpload: 1000 } });
  await assert.rejects(
    svc.upload({ stream: Readable.from([Buffer.alloc(600), Buffer.alloc(600)]), tags: ['aircode/x:1'], user: { id: 'u-admin', email: 'admin@aircode.test', role: 'admin' } }),
    (err) => err.status === 413 && err.code === 'upload-too-large',
  );
});

test('ownership: 403 for a non-owner, success after being made co-owner', async () => {
  const b = imageArchive({ labels: { ...LABELS, 'io.aircode.sim.server.version': '1.1.0' }, seed: 'two' });
  const denied = await upload('bob', b.gz, ['aircode/store-api:1.1.0']);
  assert.equal(denied.status, 403);
  assert.equal(denied.body.code, 'forbidden');

  const notOwner = await call('bob', 'PUT', `/repos/${enc('aircode/store-api')}/owners`, { owners: ['bob@aircode.test'] });
  assert.equal(notOwner.status, 403);

  const set = await call('alice', 'PUT', `/repos/${enc('aircode/store-api')}/owners`, { owners: ['alice@aircode.test', 'Bob@aircode.test'] });
  assert.equal(set.status, 200);
  assert.deepEqual(set.body, { repo: 'aircode/store-api', owners: ['alice@aircode.test', 'bob@aircode.test'] });
  assert.ok(ctx.team._audit.some((e) => e.action === 'image.owners'));

  const ok = await upload('bob', b.gz, ['aircode/store-api:1.1.0']);
  assert.equal(ok.status, 201, JSON.stringify(ok.body));
  img2 = ok.body.imageId;
  assert.notEqual(img2, img1);
});

test('tag-immutable: a release tag cannot move to another image', async () => {
  const c = imageArchive({ labels: LABELS, seed: 'three' });
  const res = await upload('bob', c.gz, ['aircode/store-api:1.0.0']);
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'tag-immutable');
  assert.equal(res.body.currentId, img1);
  // the rejected (new, untagged) image was not kept
  assert.equal(ctx.docker.images.has(c.imageId), false);
  assert.equal(ctx.docker.tags.get('aircode/store-api:1.0.0'), img1);

  const tag = await call('bob', 'POST', '/tag', { imageId: img2, ref: 'aircode/store-api:1.0.0' });
  assert.equal(tag.status, 409);
  assert.equal(tag.body.code, 'tag-immutable');
  // re-tagging the same image is fine
  const same = await call('alice', 'POST', '/tag', { imageId: img1, ref: 'aircode/store-api:1.0.0' });
  assert.equal(same.status, 200);
  assert.equal(same.body.previousId, null);
});

test('mutable tag move records tagHistory', async () => {
  const res = await call('bob', 'POST', '/tag', { imageId: img2, ref: 'aircode/store-api:latest' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body, { imageId: img2, ref: 'aircode/store-api:latest', previousId: img1 });
  assert.equal(ctx.docker.tags.get('aircode/store-api:latest'), img2);
  const doc = await call('alice', 'GET', `/${enc('aircode/store-api:latest')}`);
  assert.equal(doc.body._id, img2);
  assert.equal(doc.body.tagHistory.length, 1);
  assert.equal(doc.body.tagHistory[0].previousId, img1);
  assert.equal(doc.body.tagHistory[0].by, 'bob@aircode.test');
  assert.ok(ctx.team._audit.some((e) => e.action === 'image.tag' && e.detail.previousId === img1));

  const unknown = await call('bob', 'POST', '/tag', { imageId: `sha256:${'f'.repeat(64)}`, ref: 'aircode/store-api:dev' });
  assert.equal(unknown.status, 404);
});

test('adopt is admin-only', async () => {
  // an image that exists on the server docker but is not managed yet
  const id = `sha256:${'a'.repeat(64)}`;
  ctx.docker.images.set(id, { Id: id, Os: 'linux', Architecture: 'arm64', Size: 99, Config: { Labels: {} } });
  ctx.docker.tags.set('legacy/app:2', id);

  const denied = await call('bob', 'POST', '/adopt', { ref: 'legacy/app:2' });
  assert.equal(denied.status, 403);
  const missing = await call('admin', 'POST', '/adopt', { ref: 'legacy/none:1' });
  assert.equal(missing.status, 404);
  const ok = await call('admin', 'POST', '/adopt', { ref: 'legacy/app:2' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { imageId: id, ref: 'legacy/app:2' });
  const doc = await call('bob', 'GET', `/${enc('legacy/app:2')}`);
  assert.equal(doc.body._id, id);
  assert.equal(doc.body.metadata.error.code, 'metadata-missing');
  assert.ok(ctx.team._audit.some((e) => e.action === 'image.adopt'));
});

test('delete: 409 while a run or a baseline revision uses the ref, 204 otherwise', async () => {
  ctx.store._runs.set('run-1', { _id: 'run-1', status: 'running', config: { services: [{ id: 'api', image: 'aircode/store-api:1.1.0' }] } });
  const inUse = await call('alice', 'DELETE', `/${enc('aircode/store-api:1.1.0')}`);
  assert.equal(inUse.status, 409);
  assert.equal(inUse.body.code, 'image-in-use');
  assert.deepEqual(inUse.body.usedBy, { runs: ['run-1'], baselines: [] });

  ctx.store._runs.get('run-1').status = 'stopped';
  ctx.team.baselines._add('store-demo', { 'aircode/store-api:1.1.0': img2 });
  ctx.team.baselines._add('store-demo', {});
  const inBaseline = await call('alice', 'DELETE', `/${enc('aircode/store-api:1.1.0')}`);
  assert.equal(inBaseline.status, 409);
  assert.deepEqual(inBaseline.body.usedBy, { runs: [], baselines: ['store-demo'] });

  const notOwner = await call('bob', 'DELETE', `/${enc('legacy/app:2')}`);
  assert.equal(notOwner.status, 403);

  const gone = await call('alice', 'DELETE', `/${enc('aircode/store-api:1.0.0')}`);
  assert.equal(gone.status, 204);
  assert.equal(ctx.docker.tags.has('aircode/store-api:1.0.0'), false);
  const after404 = await call('alice', 'GET', `/${enc('aircode/store-api:1.0.0')}`);
  assert.equal(after404.status, 404);
  assert.ok(ctx.team._audit.some((e) => e.action === 'image.delete'));

  const missing = await call('alice', 'DELETE', `/${enc('aircode/store-api:9.9.9')}`);
  assert.equal(missing.status, 404);
});

test('local mode: no credentials needed, local admin may push', async () => {
  const localCtx = { team: fakeTeam(), store: fakeStore(), docker: fakeDocker(), config: { serverPlatform: 'linux/arm64' } };
  const app = createAdminApp(localCtx);
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const a = imageArchive({ seed: 'local' });
    const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/sim/images/upload?tags=team/svc:1.0.0`, {
      method: 'PUT', headers: { 'content-type': 'application/gzip' }, body: a.gz,
    });
    assert.equal(res.status, 201);
    assert.deepEqual(await localCtx.team.repos.getOwners('team/svc'), ['local@localhost']);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }
});

const dockerTest = process.env.AIRSIM_DOCKER_TESTS === '1' ? test : test.skip;

dockerTest('docker: upload loads without the archive names, tags and removes', async () => {
  const docker = createDocker({});
  const info = await docker.info();
  const arch = /aarch64|arm64/i.test(info.arch) ? 'arm64' : 'amd64';
  const suffix = randomBytes(4).toString('hex');
  const evil = `airsim-test/evil-${suffix}:1`;
  const ref = `airsim-test/img-${suffix}:1.0.0`;
  const team = fakeTeam();
  const svc = createImages({ team, store: fakeStore(), docker, config: {} });
  const a = imageArchive({ arch, seed: suffix, repoTags: [evil] });
  const out = await svc.upload({ stream: Readable.from([a.gz]), tags: [ref], user: { id: 'local', email: 'local@localhost', role: 'admin' } });
  try {
    // classic store: id = config digest; containerd store: id = manifest digest
    assert.match(out.imageId, /^sha256:[a-f0-9]{64}$/);
    assert.equal(await docker.imageInspect(evil), null);
    const insp = await docker.imageInspect(ref);
    assert.equal(insp.Id, out.imageId);
    assert.deepEqual(insp.RepoTags, [ref]);
  } finally {
    await svc.remove({ ref, user: { id: 'local', email: 'local@localhost', role: 'admin' } }).catch(() => {});
    await docker.removeImage(evil).catch(() => {});
  }
  assert.equal(await docker.imageInspect(ref), null);
});
