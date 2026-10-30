// MongoDB persistence for the team server: users, API tokens, images, repo owners,
// baselines (+ immutable revisions) and the audit log.
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const AUDIT_TTL_SECONDS = 180 * 24 * 3600;
const DUP = 11000;

function sha256Hex(s) {
  return createHash('sha256').update(String(s)).digest('hex');
}

function normEmail(email) {
  return String(email ?? '').trim().toLowerCase();
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function toDate(v) {
  return v instanceof Date ? v : new Date(v);
}

/**
 * Creates the team store.
 * @param {import('mongodb').Db} db Simulator database.
 * @returns {object} ctx.team API (ensureIndexes, users, tokens, images, repos, baselines, audit).
 */
export function createTeamStore(db) {
  const col = {
    users: db.collection('sim_users'),
    tokens: db.collection('sim_tokens'),
    images: db.collection('sim_images'),
    repos: db.collection('sim_image_repos'),
    baselines: db.collection('sim_baselines'),
    revs: db.collection('sim_baseline_revs'),
    audit: db.collection('sim_audit'),
  };

  async function ensureIndexes() {
    await col.users.createIndex({ email: 1 }, { unique: true });
    await col.tokens.createIndex({ tokenHash: 1 }, { unique: true });
    await col.tokens.createIndex({ userId: 1 });
    await col.tokens.createIndex({ kind: 1, createdAt: -1 });
    await col.images.createIndex({ 'refs.ref': 1 });
    await col.revs.createIndex({ baselineId: 1, revision: 1 }, { unique: true });
    await col.audit.createIndex({ at: 1 }, { expireAfterSeconds: AUDIT_TTL_SECONDS });
    await col.audit.createIndex({ action: 1, at: -1 });
  }

  const users = {
    async get(id) {
      return col.users.findOne({ _id: id });
    },
    async getByEmail(email) {
      return col.users.findOne({ email: normEmail(email) });
    },
    async upsertLogin({ email, name, picture, adminEmails } = {}) {
      const mail = normEmail(email);
      const admins = (adminEmails ?? []).map(normEmail);
      const now = new Date();
      const filter = { email: mail };
      const update = {
        $set: { name: name ?? mail, picture: picture ?? null, lastLoginAt: now },
        $setOnInsert: {
          _id: randomUUID(),
          email: mail,
          role: admins.includes(mail) ? 'admin' : 'member',
          quota: {},
          createdAt: now,
        },
      };
      try {
        return await col.users.findOneAndUpdate(filter, update, { upsert: true, returnDocument: 'after' });
      } catch (err) {
        if (err?.code !== DUP) throw err;
        return col.users.findOneAndUpdate(filter, { $set: update.$set }, { returnDocument: 'after' });
      }
    },
    async list() {
      return col.users.find({}).sort({ email: 1 }).toArray();
    },
    async update(id, { role, quota } = {}) {
      const $set = {};
      if (role !== undefined) $set.role = role;
      if (quota && typeof quota === 'object') {
        for (const [k, v] of Object.entries(quota)) $set[`quota.${k}`] = v;
      }
      if (!Object.keys($set).length) return col.users.findOne({ _id: id });
      return col.users.findOneAndUpdate({ _id: id }, { $set }, { returnDocument: 'after' });
    },
  };

  const tokens = {
    async create({ userId, name, expiresAt }) {
      const token = `airsim_pat_${randomBytes(32).toString('base64url')}`;
      const doc = {
        _id: randomUUID(),
        userId,
        name,
        tokenHash: sha256Hex(token),
        createdAt: new Date(),
        expiresAt: expiresAt ? toDate(expiresAt) : null,
        lastUsedAt: null,
        revokedAt: null,
      };
      await col.tokens.insertOne(doc);
      return { doc, token };
    },
    async findActive(token) {
      if (typeof token !== 'string' || !token) return null;
      const now = new Date();
      return col.tokens.findOneAndUpdate(
        {
          tokenHash: sha256Hex(token),
          revokedAt: null,
          $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
        },
        { $set: { lastUsedAt: now } },
        { returnDocument: 'after' },
      );
    },
    async listByUser(userId) {
      return col.tokens.find({ userId }).sort({ createdAt: -1 }).toArray();
    },
    async revoke(id, userId) {
      const r = await col.tokens.updateOne({ _id: id, userId, revokedAt: null }, { $set: { revokedAt: new Date() } });
      return r.modifiedCount > 0;
    },
    /**
     * Creates a service token (M3 §S9): userId null, kind 'service', maintainers (normalized emails).
     * @param {{ name: string, maintainers?: string[], createdBy?: object|null }} input
     * @returns {Promise<{ doc: object, token: string }>} token = raw 'airsim_svc_<43 base64url>' (returned once).
     */
    async createService({ name, maintainers, createdBy } = {}) {
      const token = `airsim_svc_${randomBytes(32).toString('base64url')}`;
      const doc = {
        _id: randomUUID(),
        userId: null,
        kind: 'service',
        name,
        maintainers: [...new Set((maintainers ?? []).map(normEmail).filter(Boolean))],
        tokenHash: sha256Hex(token),
        createdAt: new Date(),
        createdBy: createdBy ?? null,
        expiresAt: null,
        lastUsedAt: null,
        revokedAt: null,
      };
      await col.tokens.insertOne(doc);
      return { doc, token };
    },
    /** Lists service tokens (revoked included), newest first. */
    async listService() {
      return col.tokens.find({ kind: 'service' }).sort({ createdAt: -1 }).toArray();
    },
    /** Returns a service token document by id or null. */
    async getService(id) {
      return col.tokens.findOne({ _id: id, kind: 'service' });
    },
    /** Revokes a service token; false when it does not exist or is already revoked. */
    async revokeService(id) {
      const r = await col.tokens.updateOne({ _id: id, kind: 'service', revokedAt: null }, { $set: { revokedAt: new Date() } });
      return r.modifiedCount > 0;
    },
  };

  const images = {
    async get(imageId) {
      return col.images.findOne({ _id: imageId });
    },
    async getByRef(ref) {
      return col.images.findOne({ 'refs.ref': ref });
    },
    async list({ q } = {}) {
      const filter = q ? { 'refs.ref': { $regex: escapeRegex(String(q)), $options: 'i' } } : {};
      return col.images.find(filter).sort({ uploadedAt: -1 }).toArray();
    },
    async upsert(doc) {
      const { _id, refs, tagHistory, ...rest } = doc;
      const $set = { ...rest };
      const $setOnInsert = {};
      if (refs !== undefined) $set.refs = refs;
      else $setOnInsert.refs = [];
      if (tagHistory !== undefined) $set.tagHistory = tagHistory;
      else $setOnInsert.tagHistory = [];
      const update = { $setOnInsert };
      if (Object.keys($set).length) update.$set = $set;
      return col.images.findOneAndUpdate({ _id }, update, { upsert: true, returnDocument: 'after' });
    },
    async addRef(imageId, { ref, taggedBy }) {
      const now = new Date();
      const holder = await col.images.findOne({ 'refs.ref': ref, _id: { $ne: imageId } });
      const previousId = holder?._id ?? null;
      if (holder) await col.images.updateOne({ _id: holder._id }, { $pull: { refs: { ref } } });
      // Drop any existing entry of this ref on the target image, then append the fresh one.
      await col.images.updateOne({ _id: imageId }, { $pull: { refs: { ref } } });
      const update = { $push: { refs: { ref, taggedAt: now, taggedBy } }, $setOnInsert: { tagHistory: [] } };
      if (previousId) {
        delete update.$setOnInsert;
        update.$push.tagHistory = { ref, previousId, at: now, by: taggedBy };
      }
      await col.images.updateOne({ _id: imageId }, update, { upsert: true });
      return { previousId };
    },
    async removeRef(ref) {
      const r = await col.images.updateMany({ 'refs.ref': ref }, { $pull: { refs: { ref } } });
      return r.modifiedCount > 0;
    },
  };

  const repos = {
    async getOwners(repo) {
      const d = await col.repos.findOne({ _id: repo });
      return d?.owners ?? [];
    },
    async setOwners(repo, emails) {
      const owners = [...new Set((emails ?? []).map(normEmail).filter(Boolean))];
      await col.repos.updateOne({ _id: repo }, { $set: { owners } }, { upsert: true });
      return owners;
    },
    async claim(repo, email) {
      const mail = normEmail(email);
      await col.repos.updateOne({ _id: repo, owners: { $size: 0 } }, { $set: { owners: [mail] } });
      try {
        await col.repos.updateOne({ _id: repo }, { $setOnInsert: { owners: [mail] } }, { upsert: true });
      } catch (err) {
        if (err?.code !== DUP) throw err;
      }
      return repos.getOwners(repo);
    },
  };

  const baselines = {
    async get(name) {
      return col.baselines.findOne({ _id: name });
    },
    async list() {
      return col.baselines.find({}).sort({ _id: 1 }).toArray();
    },
    async create({ name, description, maintainers, createdBy }) {
      const now = new Date();
      const doc = {
        _id: name,
        description: description ?? '',
        maintainers: maintainers ?? [],
        latestRevision: 0,
        createdBy,
        createdAt: now,
        updatedAt: now,
      };
      await col.baselines.insertOne(doc);
      return doc;
    },
    async update(name, patch = {}) {
      const $set = { updatedAt: new Date() };
      for (const k of ['description', 'maintainers']) if (patch[k] !== undefined) $set[k] = patch[k];
      return col.baselines.findOneAndUpdate({ _id: name }, { $set }, { returnDocument: 'after' });
    },
    /**
     * Sets notification settings on the baseline doc (M4 §S4), e.g. { slack: { webhook } } with the webhook
     * already encrypted (or null). Nested plain objects are merged field by field (notify.slack.webhook), so
     * settings not named in `notify` are kept.
     * @param {string} name Baseline name.
     * @param {object} notify Settings to set.
     * @returns {Promise<object|null>} The updated baseline doc, or null when the baseline does not exist.
     */
    async setNotify(name, notify = {}) {
      const $set = { updatedAt: new Date() };
      const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
      const flatten = (obj, prefix) => {
        for (const [k, v] of Object.entries(obj)) {
          const path = `${prefix}.${k}`;
          if (isPlain(v) && Object.keys(v).length) flatten(v, path);
          else $set[path] = v === undefined ? null : v;
        }
      };
      if (isPlain(notify)) flatten(notify, 'notify');
      return col.baselines.findOneAndUpdate({ _id: name }, { $set }, { returnDocument: 'after' });
    },
    async delete(name) {
      const r = await col.baselines.deleteOne({ _id: name });
      if (r.deletedCount > 0) await col.revs.deleteMany({ baselineId: name });
      return r.deletedCount > 0;
    },
    async addRevision(name, { config, note, author, imageIds }) {
      const b = await col.baselines.findOneAndUpdate(
        { _id: name },
        { $inc: { latestRevision: 1 }, $set: { updatedAt: new Date() } },
        { returnDocument: 'after' },
      );
      if (!b) throw new Error(`baseline not found: ${name}`);
      const revision = b.latestRevision;
      await col.revs.insertOne({
        baselineId: name,
        revision,
        config,
        note: note ?? '',
        author,
        imageIds: imageIds ?? {},
        createdAt: new Date(),
      });
      return { revision };
    },
    async getRevision(name, revision) {
      if (revision === undefined || revision === null) {
        return col.revs.findOne({ baselineId: name }, { sort: { revision: -1 } });
      }
      return col.revs.findOne({ baselineId: name, revision: Number(revision) });
    },
  };

  const audit = {
    async record({ actor, action, target, detail, ip }) {
      await col.audit.insertOne({ at: new Date(), actor, action, target, detail: detail ?? null, ip: ip ?? null });
    },
    async list({ actor, action, from, to, limit } = {}) {
      const filter = {};
      if (actor) filter.$or = [{ 'actor.userId': actor }, { 'actor.email': actor }];
      if (action) filter.action = action;
      if (from || to) {
        filter.at = {};
        if (from) filter.at.$gte = toDate(from);
        if (to) filter.at.$lte = toDate(to);
      }
      const n = Math.min(Math.max(Number(limit) || 100, 1), 1000);
      return col.audit.find(filter).sort({ at: -1, _id: -1 }).limit(n).toArray();
    },
  };

  return { ensureIndexes, users, tokens, images, repos, baselines, audit };
}
