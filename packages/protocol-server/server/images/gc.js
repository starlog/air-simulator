// Image GC (lastUsedAt older than config.imageGcDays) and storage quota (config.imageStorageQuota) (M3 §S10).
// Only images registered in sim_images are ever touched; the whole service is disabled in local mode.
import { HttpError } from '../errors.js';

const DAY_MS = 86400000;
const GC_INTERVAL_MS = DAY_MS;
/** Runs that still hold containers (and therefore images). */
const ACTIVE_RUN_STATUSES = ['pending', 'preparing', 'starting', 'running', 'degraded', 'stopping'];
const SYSTEM_ACTOR = { userId: null, email: 'system' };

/**
 * Creates the image GC service. Disabled entirely when config.authMode !== 'google'.
 * @param {object} ctx Application context (team, images, docker, store, config, auth, log).
 * @returns {{
 *   start: () => Promise<void>,
 *   stop: () => Promise<void>,
 *   markUsed: (imageId: string) => Promise<void>,
 *   runOnce: () => Promise<{ removed: string[] }>,
 *   ensureQuota: (incomingBytes: number) => Promise<void>
 * }}
 *   ensureQuota deletes the oldest unused GC candidates, then throws HttpError 413 'storage-quota-exceeded'
 *   { quota, used } when the push still does not fit.
 */
export function createImageGc(ctx) {
  let timer = null;
  let running = Promise.resolve();
  const enabled = () => ctx.config?.authMode === 'google';
  const imagesStore = () => ctx.team?.images;
  const stamp = (d) => {
    const t = d?.lastUsedAt ?? d?.uploadedAt;
    const ms = t instanceof Date ? t.getTime() : t ? new Date(t).getTime() : 0;
    return Number.isFinite(ms) ? ms : 0;
  };

  /** Registered, not yet GC-removed images. */
  async function registered() {
    const docs = (await imagesStore()?.list?.()) ?? [];
    return docs.filter((d) => !d.gcRemovedAt);
  }

  /** Image ids and refs that an active/retained run or a baseline revision still points at. */
  async function referenced() {
    const ids = new Set();
    const refs = new Set();
    const add = (v) => {
      if (typeof v !== 'string' || !v) return;
      ids.add(v);
      refs.add(v);
    };
    if (typeof ctx.store?.runs?.list === 'function') {
      const { items } = await ctx.store.runs.list({ status: [...ACTIVE_RUN_STATUSES, 'failed', 'stopped'], limit: 1000 });
      for (const run of items || []) {
        if (!(ACTIVE_RUN_STATUSES.includes(run.status) || run.cleanup === 'skipped')) continue;
        for (const s of Array.isArray(run.config?.services) ? run.config.services : []) add(s?.image);
        for (const v of Object.values(run.config?.overlay?.images || {})) add(v);
      }
    }
    const b = ctx.team?.baselines;
    if (typeof b?.list === 'function' && typeof b?.getRevision === 'function') {
      for (const base of await b.list()) {
        for (let rev = Number(base.latestRevision) || 0; rev >= 1; rev--) {
          const map = (await b.getRevision(base._id, rev))?.imageIds || {};
          for (const [k, v] of Object.entries(map)) {
            add(k);
            add(v);
          }
        }
      }
    }
    return { ids, refs };
  }

  const isReferenced = (doc, used) => used.ids.has(doc._id) || (doc.refs || []).some((r) => used.refs.has(r.ref));

  async function removeOne(doc, reason) {
    const docker = ctx.docker;
    if (!docker || typeof docker.removeImage !== 'function') return false;
    try {
      for (const r of doc.refs || []) await docker.removeImage(r.ref);
      await docker.removeImage(doc._id);
    } catch (err) {
      // Still used by a container or docker is unhappy: keep the record and try again later.
      ctx.log?.warn?.({ imageId: doc._id, err: err?.message }, 'image gc: removal failed');
      return false;
    }
    await imagesStore().upsert({ _id: doc._id, refs: [], sizeBytes: 0, gcRemovedAt: new Date() });
    try {
      await ctx.team?.audit?.record?.({
        actor: SYSTEM_ACTOR,
        action: 'image.gc',
        target: { imageId: doc._id, refs: (doc.refs || []).map((r) => r.ref) },
        detail: { reason, sizeBytes: doc.sizeBytes ?? 0, lastUsedAt: doc.lastUsedAt ?? null },
        ip: null,
      });
    } catch (err) {
      ctx.log?.warn?.({ err: err?.message }, 'image gc: audit record failed');
    }
    return true;
  }

  async function runOnceInner() {
    const removed = [];
    if (!enabled() || !imagesStore()) return { removed };
    // 0 = no age threshold (every unused, unreferenced registered image); negative or invalid = the 14-day default.
    const raw = Number(ctx.config?.imageGcDays);
    const days = Number.isFinite(raw) && raw >= 0 ? raw : 14;
    const cutoff = Date.now() - days * DAY_MS;
    const used = await referenced();
    for (const doc of await registered()) {
      if (stamp(doc) >= cutoff || isReferenced(doc, used)) continue;
      if (await removeOne(doc, 'unused')) removed.push(doc._id);
    }
    if (removed.length) ctx.log?.info?.({ removed }, 'image gc removed images');
    return { removed };
  }

  const serialize = (fn) => {
    const p = running.then(fn, fn);
    running = p.catch(() => {});
    return p;
  };

  return {
    async start() {
      if (!enabled() || timer) return;
      timer = setInterval(() => {
        this.runOnce().catch((err) => ctx.log?.warn?.({ err: err?.message }, 'image gc run failed'));
      }, GC_INTERVAL_MS);
      timer.unref?.();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
      await running;
    },
    async markUsed(imageId) {
      if (!enabled() || !imageId || !imagesStore()) return;
      if (!(await imagesStore().get(imageId))) return;
      await imagesStore().upsert({ _id: imageId, lastUsedAt: new Date() });
    },
    runOnce() {
      return serialize(runOnceInner);
    },
    ensureQuota(incomingBytes) {
      return serialize(async () => {
        if (!enabled() || !imagesStore()) return;
        const quota = Number(ctx.config?.imageStorageQuota);
        if (!(quota > 0)) return;
        const incoming = Number(incomingBytes) > 0 ? Number(incomingBytes) : 0;
        const docs = await registered();
        const sum = () => docs.reduce((n, d) => n + (Number(d.sizeBytes) || 0), 0);
        let usedBytes = sum();
        if (usedBytes + incoming <= quota) return;
        const inUse = await referenced();
        const candidates = docs.filter((d) => !isReferenced(d, inUse)).sort((a, b) => stamp(a) - stamp(b));
        for (const doc of candidates) {
          if (usedBytes + incoming <= quota) break;
          if (await removeOne(doc, 'quota')) usedBytes -= Number(doc.sizeBytes) || 0;
        }
        if (usedBytes + incoming > quota) {
          throw new HttpError(413, 'storage-quota-exceeded', `image storage quota of ${quota} bytes exceeded`, { quota, used: usedBytes });
        }
      });
    },
  };
}
