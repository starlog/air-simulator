// MongoDB connections for the simulator database and the Protocol Designer database.

/**
 * Connects to MongoDB.
 * @param {{ mongoUri: string, dbName: string, designerMongoUri: string, designerDbName: string }} cfg
 * @returns {Promise<{ client: import('mongodb').MongoClient, db: import('mongodb').Db,
 *   designerDb: import('mongodb').Db, close: () => Promise<void> }>}
 *   designerDb is opened read-only by convention (it belongs to Protocol Designer).
 */
export async function connectDatabases(cfg) {
  throw new Error('not implemented: connectDatabases');
}
