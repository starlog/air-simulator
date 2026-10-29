// Team image registry acceptance: CLI push, dedupe and immutable release tags (AC-36), platform
// refusal and RepoTags safety of uploads (AC-45), repository ownership (AC-46).
// Docker + MongoDB; runs only with AIRSIM_E2E=1.
//
// The server and the CLI share one Docker daemon here, so everything goes through the API / CLI
// exactly as a remote client would. Only temporary refs with random names are created (docker tag
// of the golden store-api images) and every one of them is removed in after().
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { E2E, REPO_ROOT, docker } from './helpers.js';
import { startTeamStack } from './team-helpers.js';

const t = E2E ? test : test.skip;
const CLI = join(REPO_ROOT, 'packages/cli/bin/airsim.js');
const ADMIN = 'admin@team.test';
const ALICE = 'alice@team.test';
const BOB = 'bob@team.test';
const DEV_IMAGE = 'aircode/store-api:3.6.0-dev.2';
const REL_IMAGE = 'aircode/store-api:3.6.0';
const PROTECTED = ['mongo:7', 'aircode/air-proxy:0.1.0'];

const RAND = randomBytes(4).toString('hex');
const REPO1 = `e2etest/store-api-${RAND}`;
const REPO2 = `e2etest/owned-${RAND}`;

let team;
let tmp;
let alice;
let bob;
let admin;
let homeAlice;
let homeBob;
/** Every docker ref this file created (removed in after()). */
const createdRefs = new Set();
/** Extra stacks started by individual tests (stopped in after() if still running). */
const extraStacks = new Set();

/** Image id of a local ref, or null when absent. */
function imageId(ref) {
  try {
    return docker(['image', 'inspect', '--format', '{{.Id}}', ref]).trim() || null;
  } catch {
    return null;
  }
}

/** RepoTags of a local image id/ref. */
function repoTags(ref) {
  try {
    return JSON.parse(docker(['image', 'inspect', '--format', '{{json .RepoTags}}', ref])) || [];
  } catch {
    return [];
  }
}

/** docker tag src dst, remembering dst for cleanup. */
function tagLocal(src, dst) {
  createdRefs.add(dst);
  docker(['tag', src, dst]);
  return dst;
}

/** Runs the CLI with HOME pointing to `home` (token in ~/.airsim/config.json); docker keeps its context. */
function runCli(args, home) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG || join(homedir(), '.docker'),
  };
  delete env.AIRSIM_TOKEN;
  delete env.AIRSIM_SERVER;
  const started = Date.now();
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd: REPO_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    const timer = setTimeout(() => p.kill('SIGKILL'), 300000);
    p.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, out: stdout + stderr, ms: Date.now() - started });
    });
  });
}

/** Creates a fake HOME whose ~/.airsim/config.json holds { server, token }. */
function makeHome(name, server, token) {
  const home = join(tmp, name);
  mkdirSync(join(home, '.airsim'), { recursive: true });
  writeFileSync(join(home, '.airsim', 'config.json'), JSON.stringify({ server, token }), { mode: 0o600 });
  return home;
}

async function auditCount(action) {
  const r = await team.as(admin.token)(`/api/sim/admin/audit?action=${encodeURIComponent(action)}&limit=1000`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.items;
}

async function registryImage(api, ref) {
  return api(`/api/sim/images/${encodeURIComponent(ref)}`);
}

// ---------------------------------------------------------------------------------------------
// Minimal in-memory tar rewriting (ustar headers as written by `docker save`).

const BLOCK = 512;

function tarString(buf, off, len) {
  const end = buf.indexOf(0, off);
  return buf.toString('utf8', off, end < 0 || end > off + len ? off + len : end);
}

function tarSize(h) {
  if (h[124] & 0x80) {
    let v = h[124] & 0x7f;
    for (let i = 1; i < 12; i++) v = v * 256 + h[124 + i];
    return v;
  }
  return parseInt(h.toString('ascii', 124, 136).replace(/\0.*$/s, '').trim() || '0', 8);
}

/**
 * Returns a copy of the tar `buf` where regular files named in `replacements` (name -> (Buffer) => Buffer)
 * get new content (size and checksum fixed up).
 */
function rewriteTar(buf, replacements) {
  const out = [];
  let off = 0;
  const seen = new Set();
  while (off + BLOCK <= buf.length) {
    const h = buf.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) {
      out.push(buf.subarray(off));
      break;
    }
    let name = tarString(h, 0, 100);
    if (h.toString('ascii', 257, 262) === 'ustar') {
      const prefix = tarString(h, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    name = name.replace(/^\.\//, '');
    const size = tarSize(h);
    const total = size + ((BLOCK - (size % BLOCK)) % BLOCK);
    const data = buf.subarray(off + BLOCK, off + BLOCK + size);
    const fn = replacements[name];
    if (fn) {
      seen.add(name);
      const next = fn(Buffer.from(data));
      const nh = Buffer.from(h);
      nh.write(next.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
      nh.fill(0x20, 148, 156);
      let sum = 0;
      for (let i = 0; i < BLOCK; i++) sum += nh[i];
      nh.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
      out.push(nh, next, Buffer.alloc((BLOCK - (next.length % BLOCK)) % BLOCK));
    } else {
      out.push(buf.subarray(off, off + BLOCK + total));
    }
    off += BLOCK + total;
  }
  assert.ok(seen.has('manifest.json'), 'docker save archive has manifest.json');
  return Buffer.concat(out);
}

// ---------------------------------------------------------------------------------------------

before(async () => {
  if (!E2E) return;
  tmp = mkdtempSync(join(tmpdir(), 'airsim-e2e-images-'));
  team = await startTeamStack({ admins: [ADMIN], domains: ['team.test'] });
  admin = await team.login(ADMIN, { tokenName: 'e2e-images-admin' });
  alice = await team.login(ALICE, { tokenName: 'e2e-images' });
  bob = await team.login(BOB, { tokenName: 'e2e-images' });
  assert.ok(admin.token && alice.token && bob.token, 'tokens issued');
  assert.equal(alice.user.role, 'member');
  assert.equal(bob.user.role, 'member');
  homeAlice = makeHome('alice', team.stack.adminUrl, alice.token);
  homeBob = makeHome('bob', team.stack.adminUrl, bob.token);
});

after(async () => {
  for (const s of extraStacks) {
    try { await s.stop(); } catch { /* ignore */ }
  }
  extraStacks.clear();
  if (team) {
    try { await team.stop(); } catch { /* ignore */ }
  }
  for (const ref of createdRefs) {
    try { docker(['image', 'rm', ref]); } catch { /* already gone */ }
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

t('AC-36: CLI push prints metadata, re-push is deduplicated, release tags are immutable', async () => {
  const devId = imageId(DEV_IMAGE);
  const relId = imageId(REL_IMAGE);
  assert.ok(devId && relId && devId !== relId, 'golden store-api images exist and differ');

  // First push: real upload.
  const ref = tagLocal(DEV_IMAGE, `${REPO1}:dev-${RAND}`);
  const first = await runCli(['image', 'push', ref], homeAlice);
  assert.equal(first.code, 0, first.out);
  assert.match(first.stdout, /업로드 완료/);
  assert.match(first.stdout, /serverName: store-api/);
  assert.match(first.stdout, /releaseVersion: 3\.6\.0-dev\.2/);
  const pushes1 = await auditCount('image.push');
  const mine = pushes1.filter((e) => (e.detail?.tags || []).includes(ref));
  assert.equal(mine.length, 1, JSON.stringify(pushes1));
  assert.equal(mine[0].actor.email, ALICE);

  // Server registry has the image with its metadata (including the extra features of the label).
  const reg = await registryImage(team.as(alice.token), ref);
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.equal(reg.body._id, devId);
  assert.equal(reg.body.metadata.serverName, 'store-api');
  assert.equal(reg.body.metadata.releaseVersion, '3.6.0-dev.2');
  assert.deepEqual(reg.body.metadata.protocols[0].extraFeatures, ['POST /orders/*/payments', 'GET /orders/*/payments']);
  assert.deepEqual(reg.body.refs.map((r) => r.ref), [ref]);
  assert.equal(reg.body.uploadedBy.email, ALICE);

  // Same image again: no upload (HEAD by-id + tag), fast, no new image.push audit entry.
  const again = await runCli(['image', 'push', ref], homeAlice);
  assert.equal(again.code, 0, again.out);
  assert.match(again.stdout, /업로드 없이/);
  assert.doesNotMatch(again.out, /업로드 완료/);
  assert.ok(again.ms < 3000, `re-push took ${again.ms} ms`);
  const pushes2 = await auditCount('image.push');
  assert.equal(pushes2.length, pushes1.length, 'no new image.push (upload) audit entry');
  const tags = await auditCount('image.tag');
  assert.ok(tags.some((e) => e.detail?.ref === ref && e.target?.id === devId), JSON.stringify(tags));

  // Release tag x.y.z: first push succeeds (same image -> tag only).
  const rel = tagLocal(DEV_IMAGE, `${REPO1}:1.0.0`);
  const relPush = await runCli(['image', 'push', rel], homeAlice);
  assert.equal(relPush.code, 0, relPush.out);

  // Different content to the same release tag is refused (409 tag-immutable), registry unchanged.
  tagLocal(REL_IMAGE, rel);
  const overwrite = await runCli(['image', 'push', rel], homeAlice);
  assert.notEqual(overwrite.code, 0, overwrite.out);
  assert.match(overwrite.stderr, /tag-immutable/);
  const kept = await registryImage(team.as(alice.token), rel);
  assert.equal(kept.status, 200, JSON.stringify(kept.body));
  assert.equal(kept.body._id, devId, 'release tag still points to the first image');
  assert.equal((await auditCount('image.push')).length, pushes1.length, 'refused push is not audited as a push');
});

t('AC-45: platform mismatch is refused by the CLI; crafted RepoTags never retag other images', async () => {
  const devId = imageId(DEV_IMAGE);
  const relId = imageId(REL_IMAGE);
  const localPlatform = docker(['image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', DEV_IMAGE]).trim();
  const otherPlatform = localPlatform.endsWith('/arm64') ? 'linux/amd64' : 'linux/arm64';

  // --- CLI refusal against a server that reports another platform.
  const other = await startTeamStack({ admins: [ADMIN], domains: ['team.test'], overrides: { serverPlatform: otherPlatform } });
  extraStacks.add(other);
  try {
    const carol = await other.login('carol@team.test', { tokenName: 'e2e-images' });
    const me = await other.as(carol.token)('/api/sim/me');
    assert.equal(me.body.server.platform, otherPlatform, JSON.stringify(me.body));
    const home = makeHome('carol', other.stack.adminUrl, carol.token);
    const ref = tagLocal(DEV_IMAGE, `${REPO1}:plat-${RAND}`);
    const r = await runCli(['image', 'push', ref], home);
    assert.equal(r.code, 2, r.out);
    assert.match(r.stderr, new RegExp(`docker buildx build --platform ${otherPlatform.replace('/', '\\/')}`));
    const list = await other.as(carol.token)('/api/sim/images');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.deepEqual(list.body.items, [], 'nothing was uploaded');
  } finally {
    extraStacks.delete(other);
    await other.stop();
  }

  // --- Crafted upload: RepoTags (and OCI name annotations) claim mongo:7 and the proxy image.
  const before = Object.fromEntries(PROTECTED.map((r) => [r, imageId(r)]));
  assert.ok(before['aircode/air-proxy:0.1.0'], 'proxy image exists');
  const crafted = tagLocal(REL_IMAGE, `${REPO1}:crafted-${RAND}`);
  const tarFile = join(tmp, 'crafted.tar');
  docker(['save', '-o', tarFile, crafted]);
  const evilNames = [
    { name: 'docker.io/library/mongo:7', short: '7' },
    { name: 'docker.io/aircode/air-proxy:0.1.0', short: '0.1.0' },
  ];
  const archive = rewriteTar(readFileSync(tarFile), {
    'manifest.json': (data) => {
      const m = JSON.parse(data.toString('utf8'));
      for (const e of m) e.RepoTags = [...PROTECTED];
      return Buffer.from(JSON.stringify(m));
    },
    'index.json': (data) => {
      const idx = JSON.parse(data.toString('utf8'));
      const base = (idx.manifests || [])[0];
      if (base) {
        idx.manifests = evilNames.map((n) => ({
          ...base,
          annotations: { ...(base.annotations || {}), 'io.containerd.image.name': n.name, 'org.opencontainers.image.ref.name': n.short },
        }));
      }
      return Buffer.from(JSON.stringify(idx));
    },
    repositories: () => Buffer.from(JSON.stringify({
      mongo: { 7: relId.replace(/^sha256:/, '') },
      'aircode/air-proxy': { '0.1.0': relId.replace(/^sha256:/, '') },
    })),
  });
  rmSync(tarFile, { force: true });
  const body = gzipSync(archive, { level: 1 });

  let res;
  let out;
  try {
    res = await fetch(`${team.stack.adminUrl}/api/sim/images/upload?tags=${encodeURIComponent(crafted)}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${alice.token}`, 'content-type': 'application/gzip' },
      body,
    });
    const text = await res.text();
    try { out = JSON.parse(text); } catch { out = text; }

    // Protected images keep their ids.
    for (const ref of PROTECTED) assert.equal(imageId(ref), before[ref], `${ref} image id unchanged`);
  } finally {
    // Safety net for the shared daemon: put protected refs back if the load moved them.
    for (const ref of PROTECTED) {
      if (before[ref] && imageId(ref) !== before[ref]) {
        try { docker(['tag', before[ref], ref]); } catch { /* ignore */ }
      }
    }
  }

  assert.equal(res.status, 201, JSON.stringify(out));
  assert.equal(out.imageId, relId);
  assert.deepEqual(out.tags, [crafted]);
  assert.equal(out.platform, localPlatform);
  assert.equal(imageId(crafted), relId, 'requested tag applied');
  const tagsNow = repoTags(relId);
  for (const ref of PROTECTED) {
    assert.ok(!tagsNow.includes(ref) && !tagsNow.includes(`docker.io/library/${ref}`), `${ref} not applied: ${tagsNow}`);
  }
  // The registry only knows the requested ref.
  const reg = await registryImage(team.as(alice.token), crafted);
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  assert.deepEqual(reg.body.refs.map((r) => r.ref), [crafted]);
  for (const ref of PROTECTED) {
    assert.equal((await registryImage(team.as(alice.token), ref)).status, 404, `${ref} not in the registry`);
  }
  assert.notEqual(devId, relId);
});

t('AC-46: repository ownership, co-owners, release tags immutable even for owners', async () => {
  const devId = imageId(DEV_IMAGE);
  const relId = imageId(REL_IMAGE);
  const rel = `${REPO2}:1.0.0`;

  // Alice pushes a new repository and becomes its owner.
  tagLocal(DEV_IMAGE, rel);
  const a1 = await runCli(['image', 'push', rel], homeAlice);
  assert.equal(a1.code, 0, a1.out);
  const owners1 = await team.as(alice.token)(`/api/sim/images/repos/${encodeURIComponent(REPO2)}/owners`);
  assert.equal(owners1.status, 200, JSON.stringify(owners1.body));
  assert.deepEqual(owners1.body.owners, [ALICE]);

  // Bob may not push to it (403 -> exit 6) nor change its owners.
  const bobRef = tagLocal(REL_IMAGE, `${REPO2}:bob-${RAND}`);
  const b1 = await runCli(['image', 'push', bobRef], homeBob);
  assert.equal(b1.code, 6, b1.out);
  assert.match(b1.stderr, /forbidden/);
  const bobOwners = await team.as(bob.token)(`/api/sim/images/repos/${encodeURIComponent(REPO2)}/owners`, {
    method: 'PUT', body: { owners: [BOB] },
  });
  assert.equal(bobOwners.status, 403, JSON.stringify(bobOwners.body));
  assert.equal(bobOwners.body.code, 'forbidden');
  assert.equal((await registryImage(team.as(bob.token), bobRef)).status, 404);

  // Alice adds Bob as co-owner through the CLI.
  const own = await runCli(['image', 'owners', REPO2, '--owners', `${ALICE},${BOB}`], homeAlice);
  assert.equal(own.code, 0, own.out);
  assert.match(own.stdout, new RegExp(`${ALICE}.*${BOB}`));
  const owners2 = await team.as(bob.token)(`/api/sim/images/repos/${encodeURIComponent(REPO2)}/owners`);
  assert.deepEqual([...owners2.body.owners].sort(), [ALICE, BOB].sort());
  const ownersAudit = await auditCount('image.owners');
  assert.ok(ownersAudit.some((e) => e.actor.email === ALICE && e.target?.id === REPO2), JSON.stringify(ownersAudit));

  // Bob's push now succeeds.
  const b2 = await runCli(['image', 'push', bobRef], homeBob);
  assert.equal(b2.code, 0, b2.out);
  const bobImg = await registryImage(team.as(bob.token), bobRef);
  assert.equal(bobImg.status, 200, JSON.stringify(bobImg.body));
  assert.equal(bobImg.body._id, relId);

  // Overwriting the release tag is refused even for owners (CLI as co-owner, API as owner).
  tagLocal(REL_IMAGE, rel);
  const b3 = await runCli(['image', 'push', rel], homeBob);
  assert.notEqual(b3.code, 0, b3.out);
  assert.match(b3.stderr, /tag-immutable/);
  const a2 = await team.as(alice.token)('/api/sim/images/tag', { method: 'POST', body: { imageId: relId, ref: rel } });
  assert.equal(a2.status, 409, JSON.stringify(a2.body));
  assert.equal(a2.body.code, 'tag-immutable');
  const kept = await registryImage(team.as(alice.token), rel);
  assert.equal(kept.body._id, devId, 'release tag still points to the original image');
});
