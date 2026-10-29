// Image registry service: uploads (`docker save` archives loaded with their names stripped), tag
// rules (internal images, repository ownership, immutable release tags), adopt, list and delete.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { HttpError } from '../errors.js';
import { readImageMetadata } from '../metadata/index.js';
import { stripRepoTags, configImageId } from './tar.js';

/** Default upload cap (SIM_MAX_IMAGE_UPLOAD). */
export const DEFAULT_MAX_IMAGE_UPLOAD = 10737418240;
/** Repositories that belong to the simulator itself and can never be pushed/tagged/adopted. */
export const INTERNAL_REPOS = ['aircode/air-proxy'];
/** Runs that still hold containers (and therefore images). */
const ACTIVE_RUN_STATUSES = ['pending', 'preparing', 'starting', 'running', 'degraded', 'stopping'];

const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const DOMAIN = '(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*(?::[0-9]+)?/)?';
const REPO_RE = new RegExp(`^${DOMAIN}${COMPONENT}(?:/${COMPONENT})*$`);
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const RELEASE_TAG_RE = /^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

const normEmail = (e) => String(e ?? '').trim().toLowerCase();

/**
 * Parses and normalizes an image reference ('repo[:tag]', tag defaults to 'latest'; digests are refused).
 * @param {string} ref
 * @returns {{ ref: string, repo: string, tag: string }}
 * @throws {HttpError} 400 invalid-ref
 */
export function parseImageRef(ref) {
  const s = typeof ref === 'string' ? ref.trim() : '';
  const bad = () => new HttpError(400, 'invalid-ref', `invalid image reference: ${String(ref)}`);
  if (!s || s.length > 255 || s.includes('@')) throw bad();
  const slash = s.lastIndexOf('/');
  const colon = s.lastIndexOf(':');
  const repo = colon > slash ? s.slice(0, colon) : s;
  const tag = colon > slash ? s.slice(colon + 1) : 'latest';
  if (!REPO_RE.test(repo) || !TAG_RE.test(tag)) throw bad();
  return { ref: `${repo}:${tag}`, repo, tag };
}

/**
 * Validates a repository name (no tag).
 * @param {string} repo
 * @returns {string}
 */
export function parseRepo(repo) {
  const s = typeof repo === 'string' ? repo.trim() : '';
  if (!s || s.length > 255 || !REPO_RE.test(s)) throw new HttpError(400, 'invalid-ref', `invalid repository: ${String(repo)}`);
  return s;
}

/** Whether a tag is a release semver tag (x.y.z, optional leading v; no prerelease/build). */
export function isReleaseTag(tag) {
  return RELEASE_TAG_RE.test(String(tag));
}

function normalizeArch(a) {
  const s = String(a || '').toLowerCase();
  if (s === 'x86_64' || s === 'amd64') return 'amd64';
  if (s === 'aarch64' || s === 'arm64') return 'arm64';
  return s;
}

function osArch(p) {
  const [o, a] = String(p || '').toLowerCase().split('/');
  return `${o || ''}/${normalizeArch(a)}`;
}

/** Platform of an image inspect result ('linux/arm64'). */
export function imagePlatform(inspect) {
  return `${String(inspect?.Os || 'linux').toLowerCase()}/${normalizeArch(inspect?.Architecture)}`;
}

function bareRepo(repo) {
  return String(repo).replace(/^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, '');
}

function safeMetadata(inspect) {
  try {
    return readImageMetadata(inspect);
  } catch (err) {
    return { error: { code: err?.code || 'metadata-invalid', message: err?.message || String(err) } };
  }
}

/**
 * Creates the images service.
 * @param {object} ctx Application context (team, docker, config, store, log).
 * @returns {object} { platform, upload, tag, adopt, remove, usedBy, exists, list, get, getOwners, setOwners, parseImageRef }
 */
export function createImages(ctx) {
  let cachedPlatform = null;
  const docker = () => {
    if (!ctx.docker) throw new HttpError(503, 'docker-unavailable', 'docker is not available on this server');
    return ctx.docker;
  };
  const team = () => {
    if (!ctx.team?.images || !ctx.team?.repos) throw new HttpError(503, 'store-unavailable', 'image registry store is not available');
    return ctx.team;
  };
  const isAdmin = (user) => user?.role === 'admin';

  function internalRepos() {
    const list = [...INTERNAL_REPOS];
    const proxy = ctx.config?.proxyImage;
    if (typeof proxy === 'string' && proxy) {
      try {
        list.push(parseImageRef(proxy).repo);
      } catch {
        // ignore an unparsable proxy image setting
      }
    }
    return list.map(bareRepo);
  }

  function checkInternal(parsed) {
    if (internalRepos().includes(bareRepo(parsed.repo))) {
      throw new HttpError(400, 'internal-image', `${parsed.repo} is an internal simulator image and cannot be pushed, tagged or adopted`, { ref: parsed.ref });
    }
  }

  async function isRepoOwner(repo, user) {
    const owners = await team().repos.getOwners(repo);
    return { owners, owner: owners.map(normEmail).includes(normEmail(user?.email)) };
  }

  /** 403 unless the user is admin, an owner/co-owner, or the repo has no owner yet (first push claims it). */
  async function checkOwner(parsed, user) {
    if (!user) throw new HttpError(401, 'unauthenticated', 'authentication required');
    if (isAdmin(user)) return;
    const { owners, owner } = await isRepoOwner(parsed.repo, user);
    if (!owners.length || owner) return;
    throw new HttpError(403, 'forbidden', `you are not an owner of repository ${parsed.repo}`, { repo: parsed.repo, owners });
  }

  /** 409 tag-immutable when a release tag already points to another image. */
  async function checkImmutable(parsed, imageId) {
    if (ctx.config?.immutableReleaseTags === false || !isReleaseTag(parsed.tag)) return;
    const holder = await team().images.getByRef(parsed.ref);
    let currentId = holder && holder._id !== imageId ? holder._id : null;
    if (!currentId && typeof docker().imageInspect === 'function') {
      const cur = await docker().imageInspect(parsed.ref);
      if (cur?.Id && cur.Id !== imageId) currentId = cur.Id;
    }
    if (currentId) {
      throw new HttpError(409, 'tag-immutable', `release tag ${parsed.ref} already points to ${currentId}; push a new version instead`, {
        ref: parsed.ref, currentId,
      });
    }
  }

  /** Claims the repo when unowned, tags on docker and records the ref. */
  async function applyTag(imageId, parsed, user) {
    const owners = await team().repos.getOwners(parsed.repo);
    if (!owners.length && user?.email) await team().repos.claim(parsed.repo, user.email);
    await docker().tagImage(imageId, parsed.ref);
    return team().images.addRef(imageId, { ref: parsed.ref, taggedBy: user?.email ?? null });
  }

  async function platform() {
    if (ctx.config?.serverPlatform) return ctx.config.serverPlatform;
    if (cachedPlatform) return cachedPlatform;
    try {
      const info = await ctx.docker?.info?.();
      if (!info) return null;
      const o = /windows/i.test(String(info.os)) ? 'windows' : 'linux';
      const arch = normalizeArch(info.arch);
      cachedPlatform = arch ? `${o}/${arch}` : null;
      return cachedPlatform;
    } catch {
      return null;
    }
  }

  function parseTags(tags) {
    const list = Array.isArray(tags) ? tags : String(tags ?? '').split(',');
    const out = [];
    for (const t of list) {
      if (typeof t !== 'string' || !t.trim()) continue;
      const p = parseImageRef(t);
      if (!out.some((o) => o.ref === p.ref)) out.push(p);
    }
    if (!out.length) throw new HttpError(400, 'bad_request', 'at least one tag is required (?tags=repo:tag)');
    return out;
  }

  async function receive(stream, file, max) {
    let seen = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        seen += chunk.length;
        if (seen > max) {
          cb(new HttpError(413, 'upload-too-large', `image upload exceeds the limit of ${max} bytes`, { limit: max }));
          return;
        }
        cb(null, chunk);
      },
    });
    try {
      await pipeline(stream, counter, fs.createWriteStream(file, { mode: 0o600 }));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(400, 'upload-failed', `receiving the upload failed: ${err?.message || err}`);
    }
    return seen;
  }

  /**
   * Uploads a `docker save` archive (gzip or tar) and tags it.
   * @param {{ stream: import('node:stream').Readable, tags: string[]|string, user: object, contentLength?: number }} args
   * @returns {Promise<{ imageId: string, tags: string[], platform: string, sizeBytes: number, metadata: object }>}
   */
  async function upload({ stream, tags, user, contentLength } = {}) {
    const refs = parseTags(tags);
    // Cheap checks first, before receiving the body.
    for (const p of refs) {
      checkInternal(p);
      await checkOwner(p, user);
    }
    const max = Number(ctx.config?.maxImageUpload) > 0 ? Number(ctx.config.maxImageUpload) : DEFAULT_MAX_IMAGE_UPLOAD;
    if (Number.isFinite(contentLength) && contentLength > max) {
      throw new HttpError(413, 'upload-too-large', `image upload exceeds the limit of ${max} bytes`, { limit: max });
    }
    if (!stream) throw new HttpError(400, 'bad_request', 'request body is required');

    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'airsim-image-'));
    const file = path.join(dir, 'upload.tar.gz');
    try {
      const received = await receive(stream, file, max);
      if (!received) throw new HttpError(400, 'invalid-archive', 'empty upload: expected a gzip of `docker save`');
      // Storage quota (§S10): evicts unused images, else 413 storage-quota-exceeded (no-op without the GC service).
      await ctx.imageGc?.ensureQuota?.(received);

      // Pass 1: validate the archive and read its manifest (same code path as the load below).
      let manifest = null;
      try {
        const check = stripRepoTags(fs.createReadStream(file), { onManifest: (m) => { manifest = m; } });
        // eslint-disable-next-line no-unused-vars
        for await (const _ of check) { /* drain */ }
      } catch (err) {
        throw new HttpError(400, 'invalid-archive', `not a valid docker save archive: ${err.message}`);
      }
      if (!Array.isArray(manifest) || manifest.length !== 1) {
        throw new HttpError(400, 'invalid-archive', 'the archive must contain exactly one image (docker save <ref>)');
      }
      const expectedId = configImageId(manifest[0]);

      // Pass 2: load with every name stripped.
      const body = new PassThrough();
      const stripped = stripRepoTags(fs.createReadStream(file));
      let stripError = null;
      stripped.on('error', (err) => {
        stripError = err;
        body.end(); // a truncated archive makes docker load fail instead of hanging
      });
      stripped.pipe(body);
      let loaded;
      try {
        loaded = await docker().loadImage(body);
      } catch (err) {
        if (stripError) throw new HttpError(400, 'invalid-archive', `not a valid docker save archive: ${stripError.message}`);
        throw err;
      }
      if (stripError) throw new HttpError(400, 'invalid-archive', `not a valid docker save archive: ${stripError.message}`);

      const loadedId = loaded?.imageIds?.[0] || expectedId;
      const inspect = loadedId ? await docker().imageInspect(loadedId) : null;
      if (!inspect?.Id) throw new HttpError(502, 'image-load-failed', 'docker load did not report the loaded image');
      const imageId = inspect.Id;
      const tracked = await team().images.get(imageId);

      try {
        const server = await platform();
        const imgPlatform = imagePlatform(inspect);
        if (server && osArch(server) !== osArch(imgPlatform)) {
          throw new HttpError(400, 'platform-mismatch', `image platform ${imgPlatform} does not match the server platform ${server}`, {
            platform: imgPlatform, serverPlatform: server,
          });
        }
        for (const p of refs) await checkImmutable(p, imageId);
      } catch (err) {
        // Drop an image this upload introduced (untracked and untagged); keep anything else.
        if (!tracked && !(inspect.RepoTags || []).length) {
          try {
            await docker().removeImage(imageId);
          } catch (e) {
            ctx.log?.warn?.({ err: e.message, imageId }, 'removing rejected upload failed');
          }
        }
        throw err;
      }

      const metadata = safeMetadata(inspect);
      const plat = imagePlatform(inspect);
      const sizeBytes = Number(inspect.Size ?? inspect.VirtualSize ?? received) || 0;
      await team().images.upsert({
        _id: imageId,
        sizeBytes,
        platform: plat,
        metadata,
        ...(tracked ? {} : { uploadedBy: { id: user?.id ?? null, email: user?.email ?? null }, uploadedAt: new Date(), lastUsedAt: null }),
      });
      for (const p of refs) await applyTag(imageId, p, user);
      return { imageId, tags: refs.map((p) => p.ref), platform: plat, sizeBytes, metadata };
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Tags an image already known to the registry.
   * @returns {Promise<{ imageId: string, ref: string, previousId: string|null }>}
   */
  async function tag({ imageId, ref, user } = {}) {
    const parsed = parseImageRef(ref);
    checkInternal(parsed);
    await checkOwner(parsed, user);
    if (typeof imageId !== 'string' || !imageId) throw new HttpError(400, 'bad_request', 'imageId is required');
    const doc = await team().images.get(imageId);
    const inspect = doc ? await docker().imageInspect(imageId) : null;
    if (!doc || !inspect) throw new HttpError(404, 'image-not-found', `image ${imageId} is not in the registry`);
    await checkImmutable(parsed, imageId);
    const { previousId } = await applyTag(imageId, parsed, user);
    return { imageId, ref: parsed.ref, previousId: previousId ?? null };
  }

  /**
   * Admin: brings an image that already exists on the server docker under registry management.
   * @returns {Promise<{ imageId: string, ref: string }>}
   */
  async function adopt({ ref, user } = {}) {
    if (!isAdmin(user)) throw new HttpError(403, 'forbidden', 'admin role required');
    const parsed = parseImageRef(ref);
    checkInternal(parsed);
    const inspect = await docker().imageInspect(parsed.ref);
    if (!inspect?.Id) throw new HttpError(404, 'image-not-found', `image ${parsed.ref} does not exist on the server docker`);
    const imageId = inspect.Id;
    const tracked = await team().images.get(imageId);
    await team().images.upsert({
      _id: imageId,
      sizeBytes: Number(inspect.Size ?? inspect.VirtualSize) || 0,
      platform: imagePlatform(inspect),
      metadata: safeMetadata(inspect),
      ...(tracked ? {} : { uploadedBy: { id: user?.id ?? null, email: user?.email ?? null }, uploadedAt: new Date(), lastUsedAt: null }),
    });
    await team().images.addRef(imageId, { ref: parsed.ref, taggedBy: user?.email ?? null });
    return { imageId, ref: parsed.ref };
  }

  /**
   * Runs and baselines that use a ref.
   * @param {string} ref
   * @returns {Promise<{ runs: string[], baselines: string[] }>}
   */
  async function usedBy(ref) {
    let r = String(ref ?? '');
    try {
      r = parseImageRef(ref).ref;
    } catch {
      // keep the raw text
    }
    const doc = await ctx.team?.images?.getByRef?.(r);
    const imageId = doc?._id ?? null;
    const lastRef = !doc || (doc.refs || []).length <= 1;
    const matches = (v) => typeof v === 'string' && (v === r || v === ref || (imageId && v === imageId));

    const runs = [];
    if (typeof ctx.store?.runs?.list === 'function') {
      const { items } = await ctx.store.runs.list({ status: [...ACTIVE_RUN_STATUSES, 'failed', 'stopped'], limit: 1000 });
      for (const run of items || []) {
        const holding = ACTIVE_RUN_STATUSES.includes(run.status) || run.cleanup === 'skipped';
        if (!holding) continue;
        const services = Array.isArray(run.config?.services) ? run.config.services : [];
        const overlayImages = Object.values(run.config?.overlay?.images || {});
        if (services.some((s) => matches(s?.image)) || overlayImages.some(matches)) runs.push(run._id ?? run.runId);
      }
    }

    const baselines = [];
    const b = ctx.team?.baselines;
    if (typeof b?.list === 'function' && typeof b?.getRevision === 'function') {
      for (const base of await b.list()) {
        const latest = Number(base.latestRevision) || 0;
        for (let rev = latest; rev >= 1; rev--) {
          const doc2 = await b.getRevision(base._id, rev);
          const ids = doc2?.imageIds || {};
          const usesRef = Object.prototype.hasOwnProperty.call(ids, r);
          // A pinned run uses the recorded id: deleting the last ref of that image removes it.
          const usesId = lastRef && imageId && Object.values(ids).includes(imageId);
          if (usesRef || usesId) {
            baselines.push(base._id);
            break;
          }
        }
      }
    }
    return { runs, baselines };
  }

  /**
   * Deletes a ref (docker untag; the image goes away with its last ref).
   * @returns {Promise<{ imageId: string, ref: string }>}
   */
  async function remove({ ref, user } = {}) {
    const parsed = parseImageRef(ref);
    const doc = await team().images.getByRef(parsed.ref);
    if (!doc) throw new HttpError(404, 'image-not-found', `image ${parsed.ref} is not in the registry`);
    if (!isAdmin(user)) {
      const { owner } = await isRepoOwner(parsed.repo, user);
      if (!owner) throw new HttpError(403, 'forbidden', `you are not an owner of repository ${parsed.repo}`, { repo: parsed.repo });
    }
    const used = await usedBy(parsed.ref);
    if (used.runs.length || used.baselines.length) {
      throw new HttpError(409, 'image-in-use', `image ${parsed.ref} is in use`, { usedBy: used });
    }
    try {
      await docker().removeImage(parsed.ref);
    } catch (err) {
      if (err?.details?.engineStatus === 409) {
        throw new HttpError(409, 'image-in-use', `image ${parsed.ref} is used by a container: ${err.message}`, { usedBy: used });
      }
      throw err;
    }
    await team().images.removeRef(parsed.ref);
    return { imageId: doc._id, ref: parsed.ref };
  }

  /** Whether an image id is in the registry and still present on docker. */
  async function exists(imageId) {
    if (typeof imageId !== 'string' || !imageId) return false;
    const doc = await team().images.get(imageId);
    if (!doc) return false;
    if (typeof ctx.docker?.imageInspect === 'function') return !!(await ctx.docker.imageInspect(imageId));
    return true;
  }

  async function list({ q } = {}) {
    const docs = await team().images.list({ q: q || undefined });
    return docs.filter((d) => (d.refs || []).length > 0);
  }

  async function get(ref) {
    const parsed = parseImageRef(ref);
    const doc = await team().images.getByRef(parsed.ref);
    if (!doc) throw new HttpError(404, 'image-not-found', `image ${parsed.ref} is not in the registry`);
    return { ...doc, usedBy: await usedBy(parsed.ref) };
  }

  async function getOwners(repo) {
    const r = parseRepo(repo);
    return { repo: r, owners: await team().repos.getOwners(r) };
  }

  async function setOwners(repo, owners, user) {
    const r = parseRepo(repo);
    if (!Array.isArray(owners) || owners.some((o) => typeof o !== 'string' || !/^[^@\s]+@[^@\s]+$/.test(o.trim()))) {
      throw new HttpError(400, 'bad_request', 'owners must be an array of email addresses');
    }
    if (!isAdmin(user)) {
      const { owner } = await isRepoOwner(r, user);
      if (!owner) throw new HttpError(403, 'forbidden', `you are not an owner of repository ${r}`, { repo: r });
    }
    const saved = await team().repos.setOwners(r, owners.map((o) => o.trim()));
    return { repo: r, owners: saved ?? (await team().repos.getOwners(r)) };
  }

  return { platform, upload, tag, adopt, remove, usedBy, exists, list, get, getOwners, setOwners, parseImageRef };
}
