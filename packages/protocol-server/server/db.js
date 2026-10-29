// MongoDB connections for the simulator database and the Protocol Designer database.
import { MongoClient } from 'mongodb';

/**
 * Connects to MongoDB.
 * @param {{ mongoUri: string, dbName: string, designerMongoUri: string, designerDbName: string }} cfg
 * @returns {Promise<{ client: import('mongodb').MongoClient, db: import('mongodb').Db,
 *   designerDb: import('mongodb').Db, close: () => Promise<void> }>}
 *   designerDb is opened read-only by convention (it belongs to Protocol Designer).
 */
export async function connectDatabases(cfg) {
  const options = { serverSelectionTimeoutMS: 5000 };
  const client = new MongoClient(cfg.mongoUri, options);
  let designerClient = client;
  try {
    await client.connect();
    if (cfg.designerMongoUri !== cfg.mongoUri) {
      designerClient = new MongoClient(cfg.designerMongoUri, options);
      await designerClient.connect();
    }
  } catch (err) {
    await client.close().catch(() => {});
    if (designerClient !== client) await designerClient.close().catch(() => {});
    throw err;
  }
  const db = client.db(cfg.dbName);
  // Never create indexes or write in designerDb: it belongs to Protocol Designer.
  const designerDb = designerClient.db(cfg.designerDbName);
  let closed = false;
  return {
    client,
    db,
    designerDb,
    async close() {
      if (closed) return;
      closed = true;
      await client.close();
      if (designerClient !== client) await designerClient.close();
    },
  };
}
