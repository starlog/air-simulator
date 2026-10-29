// Protocol catalog backed by the Protocol Designer database (protocol-designer/store createStore).
import crypto from 'node:crypto';
import { createStore } from 'protocol-designer/store';
import { compareSemver, diffProtocols, parseSemver } from 'protocol-designer/versioning';
import { HttpError } from '../errors.js';

const isRelease = (v) => !parseSemver(v).pre.length;
const isSemver = (v) => !!parseSemver(v);
const specHashOf = (spec) => crypto.createHash('sha256').update(JSON.stringify(spec ?? null)).digest('hex');

/** Version keywords accepted by getVersion besides an exact version (M3 §C1, §S7). */
export const VERSION_KEYWORDS = Object.freeze(['latest', 'latest-pre', 'current']);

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

  /**
   * Highest released version string of a protocol (by id), or null.
   * @param {string} protocolId
   * @param {{ includePre?: boolean }} [opts] includePre: pre-releases count too ('latest-pre').
   * @returns {Promise<string|null>}
   */
  async function latestVersionString(protocolId, { includePre = false } = {}) {
    const all = (await store.listVersions(protocolId)).map((d) => d.version).filter(isSemver);
    const list = includePre ? all : all.filter(isRelease);
    list.sort((a, b) => compareSemver(b, a));
    return list[0] ?? null;
  }

  /**
   * Snapshot of the Designer working copy (the `protocols` document), marked `draft: true`.
   * `version` is the working copy's version field, `versionDocId` is null, `draftRevision` is the Designer
   * optimistic-concurrency revision of the document (it increases with every save).
   * @param {object} p Resolved protocol (resolveProtocol result).
   */
  async function workingCopy(p) {
    let doc;
    try {
      doc = await store.getProtocol(p._id);
    } catch (err) {
      if (err?.status === 404) throw new HttpError(404, 'protocol-not-found', `Protocol "${p.name}" not found`);
      throw err;
    }
    const spec = doc.spec ?? {};
    return {
      protocolId: p._id,
      name: doc.name ?? p.name,
      type: doc.type ?? p.type,
      version: doc.version ?? null,
      description: doc.description ?? '',
      spec,
      versionDocId: null,
      specHash: specHashOf(spec),
      draft: true,
      draftRevision: doc.revision ?? null,
      updatedAt: doc.updatedAt ?? null,
    };
  }

  /**
   * Working copy summary (no spec) used by the Designer watcher.
   * @param {string} ref protocol id or name.
   * @returns {Promise<{ protocolId: string, version: string|null, draftRevision: number|null, specHash: string,
   *   updatedAt: Date|null }>}
   */
  async function workingCopyInfo(ref) {
    const p = await resolveProtocol(ref);
    const { protocolId, version, draftRevision, specHash, updatedAt } = await workingCopy(p);
    return { protocolId, version, draftRevision, specHash, updatedAt };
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

  /**
   * Loads a version snapshot. `version` is an exact version, 'latest' (highest non-pre-release), 'latest-pre'
   * (highest version including pre-releases) or 'current' (Designer working copy; snapshot has `draft: true`).
   */
  async function getVersion(ref, version) {
    const p = await resolveProtocol(ref);
    let wanted = String(version ?? 'latest');
    if (wanted === 'current') return workingCopy(p);
    if (wanted === 'latest' || wanted === 'latest-pre') {
      const includePre = wanted === 'latest-pre';
      wanted = await latestVersionString(p._id, { includePre });
      if (!wanted) {
        throw new HttpError(404, 'version-not-found', `Protocol "${p.name}" has no released version${includePre ? '' : ' (pre-releases excluded)'}`);
      }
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
      specHash: specHashOf(spec),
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

  return {
    listProtocols,
    resolveProtocol,
    listVersions,
    getVersion,
    releasedVersionStrings,
    latestVersionString,
    workingCopyInfo,
    diff,
  };
}
