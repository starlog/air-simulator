// Protocol catalog backed by the Protocol Designer database (protocol-designer/store createStore).
import crypto from 'node:crypto';
import { createStore } from 'protocol-designer/store';
import { compareSemver, diffProtocols, parseSemver } from 'protocol-designer/versioning';
import { HttpError } from '../errors.js';

const isRelease = (v) => !parseSemver(v).pre.length;

/**
 * Creates the catalog (read-only over the Designer database).
 * @param {import('mongodb').Db} designerDb Protocol Designer database (read-only).
 * @returns {object} Catalog API (list protocols/versions, load a version snapshot, ...).
 */
export function createCatalog(designerDb) {
  const store = createStore(designerDb);

  async function listProtocols() {
    return store.listProtocols();
  }

  async function resolveProtocol(ref) {
    const all = await store.listProtocols();
    const key = String(ref ?? '');
    const byId = all.find((p) => p._id === key);
    if (byId) return byId;
    const lower = key.toLowerCase();
    const matches = all.filter((p) => String(p.name || '').toLowerCase() === lower);
    if (matches.length > 1) {
      throw new HttpError(409, 'ambiguous-protocol', `Protocol name "${key}" matches several protocols`, {
        candidates: matches.map((p) => ({ id: p._id, name: p.name, type: p.type })),
      });
    }
    if (!matches.length) throw new HttpError(404, 'protocol-not-found', `Protocol "${key}" not found`);
    return matches[0];
  }

  async function releasedVersionStrings(protocolId) {
    const docs = await store.listVersions(protocolId);
    return docs.map((d) => d.version).sort((a, b) => compareSemver(b, a));
  }

  async function listVersions(ref) {
    const p = await resolveProtocol(ref);
    const docs = await store.listVersions(p._id);
    return docs
      .map((d) => ({
        version: d.version,
        notes: d.notes || '',
        createdAt: d.createdAt,
        versionDocId: d._id,
        name: d.name,
        type: d.type,
        description: d.description,
      }))
      .sort((a, b) => compareSemver(b.version, a.version));
  }

  async function getVersion(ref, version) {
    const p = await resolveProtocol(ref);
    let wanted = String(version ?? 'latest');
    if (wanted === 'latest') {
      const released = (await releasedVersionStrings(p._id)).filter(isRelease);
      if (!released.length) throw new HttpError(404, 'version-not-found', `Protocol "${p.name}" has no released version`);
      wanted = released[0];
    }
    let doc;
    try {
      doc = await store.getVersion(p._id, wanted);
    } catch (err) {
      if (err?.status === 404) throw new HttpError(404, 'version-not-found', `Version ${wanted} of "${p.name}" not found`);
      throw err;
    }
    const spec = doc.spec;
    return {
      protocolId: p._id,
      name: doc.name ?? p.name,
      type: doc.type ?? p.type,
      version: doc.version,
      description: doc.description ?? '',
      spec,
      versionDocId: doc._id,
      specHash: crypto.createHash('sha256').update(JSON.stringify(spec)).digest('hex'),
    };
  }

  async function diff(ref, from, to) {
    const a = await getVersion(ref, from);
    const b = await getVersion(ref, to);
    const changes = diffProtocols(a, b);
    const summary = { total: changes.length, added: 0, removed: 0, changed: 0, breaking: 0 };
    for (const c of changes) {
      if (summary[c.kind] !== undefined) summary[c.kind] += 1;
      if (c.breaking) summary.breaking += 1;
    }
    return { protocolId: a.protocolId, from: a.version, to: b.version, changes, summary };
  }

  return { listProtocols, resolveProtocol, listVersions, getVersion, releasedVersionStrings, diff };
}
