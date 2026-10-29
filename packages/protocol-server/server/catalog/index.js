// Protocol catalog backed by the Protocol Designer database (protocol-designer/store createStore).

/**
 * Creates the catalog.
 * @param {import('mongodb').Db} designerDb Protocol Designer database (read-only).
 * @returns {object} Catalog API (list protocols/versions, load a version snapshot, ...).
 */
export function createCatalog(designerDb) {
  throw new Error('not implemented: createCatalog');
}
