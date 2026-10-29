// Image registry API: HEAD by id, upload (`docker save | gzip` body), tag, adopt, repository owners,
// list, get and delete. Mounted at /api/sim/images (req.user is set by the auth middleware).
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { createImages } from '../images/index.js';

const wrap = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

function toImage(doc) {
  if (!doc) return doc;
  return { ...doc, id: doc._id };
}

/** Repository from an Express 5 wildcard param (array of segments) or a single URL-encoded segment. */
function repoParam(v) {
  return Array.isArray(v) ? v.join('/') : String(v ?? '');
}

/**
 * Creates the image registry router. Mounted at /api/sim/images.
 * @param {object} ctx Application context.
 * @returns {import('express').Router}
 */
export function createImagesRouter(ctx) {
  const router = Router({ mergeParams: true });
  let fallback = null;
  const svc = () => (ctx.images && typeof ctx.images.upload === 'function' ? ctx.images : (fallback ??= createImages(ctx)));
  const audit = (req, action, target, detail) => ctx.auth?.audit?.(req, action, target, detail);

  // HEAD (and GET) /by-id/:imageId -> 200 when the registry has the image, else 404.
  router.get('/by-id/:imageId', wrap(async (req, res) => {
    const id = req.params.imageId;
    if (!(await svc().exists(id))) throw new HttpError(404, 'image-not-found', `image ${id} is not in the registry`);
    if (req.method === 'HEAD') {
      res.status(200).end();
      return;
    }
    const doc = await ctx.team.images.get(id);
    res.json(toImage(doc));
  }));

  router.put('/upload', wrap(async (req, res) => {
    const tags = String(req.query.tags ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const cl = req.get('content-length');
    const contentLength = cl !== undefined && /^\d+$/.test(cl) ? Number(cl) : undefined;
    let out;
    try {
      out = await svc().upload({ stream: req, tags, user: req.user, contentLength });
    } catch (err) {
      // Do not read the rest of a refused upload: answer and close the connection.
      if (!req.complete) res.set('Connection', 'close');
      throw err;
    }
    await audit(req, 'image.push', { kind: 'image', id: out.imageId }, { tags: out.tags, sizeBytes: out.sizeBytes, platform: out.platform });
    res.status(201).json(out);
  }));

  router.post('/tag', wrap(async (req, res) => {
    const { imageId, ref } = req.body || {};
    const out = await svc().tag({ imageId, ref, user: req.user });
    await audit(req, 'image.tag', { kind: 'image', id: out.imageId }, { ref: out.ref, previousId: out.previousId });
    res.json(out);
  }));

  router.post('/adopt', wrap(async (req, res) => {
    const { ref } = req.body || {};
    const out = await svc().adopt({ ref, user: req.user });
    await audit(req, 'image.adopt', { kind: 'image', id: out.imageId }, { ref: out.ref });
    res.json(out);
  }));

  router.get('/repos/*repo/owners', wrap(async (req, res) => {
    res.json(await svc().getOwners(repoParam(req.params.repo)));
  }));

  router.put('/repos/*repo/owners', wrap(async (req, res) => {
    const out = await svc().setOwners(repoParam(req.params.repo), (req.body || {}).owners, req.user);
    await audit(req, 'image.owners', { kind: 'repo', id: out.repo }, { owners: out.owners });
    res.json(out);
  }));

  router.get('/', wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' && req.query.q ? req.query.q : undefined;
    const items = await svc().list({ q });
    res.json({ items: items.map(toImage) });
  }));

  router.get('/:ref', wrap(async (req, res) => {
    res.json(toImage(await svc().get(req.params.ref)));
  }));

  router.delete('/:ref', wrap(async (req, res) => {
    const out = await svc().remove({ ref: req.params.ref, user: req.user });
    await audit(req, 'image.delete', { kind: 'image', id: out.imageId }, { ref: out.ref });
    res.status(204).end();
  }));

  return router;
}
