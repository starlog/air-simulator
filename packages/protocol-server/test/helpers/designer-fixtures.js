// Helpers that seed a throwaway Designer-like database from test/fixtures/designer/*.json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'designer');

/** Loads all fixture snapshots (index.json order). */
export function loadDesignerFixtures() {
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  return index.map((e) => ({ ...e, ...JSON.parse(fs.readFileSync(path.join(dir, e.file), 'utf8')) }));
}

/** Unique throwaway database name. */
export function randomDbName(prefix = 'airsim_test') {
  return `${prefix}_${crypto.randomBytes(5).toString('hex')}`;
}

/**
 * Inserts protocols and versions documents into `db`.
 * The protocols document mirrors the highest version of each protocol.
 * @returns {Promise<Array>} the fixtures
 */
export async function seedDesignerDb(db, fixtures = loadDesignerFixtures()) {
  const byProtocol = new Map();
  for (const f of fixtures) {
    if (!byProtocol.has(f.protocolId)) byProtocol.set(f.protocolId, []);
    byProtocol.get(f.protocolId).push(f);
  }
  const now = new Date();
  for (const [protocolId, list] of byProtocol) {
    const last = list[list.length - 1];
    await db.collection('protocols').insertOne({
      _id: protocolId, name: last.name, type: last.type, version: last.version,
      description: last.description, spec: last.spec, revision: 1, createdAt: now, updatedAt: now, github: null,
    });
    for (const f of list) {
      await db.collection('versions').insertOne({
        _id: crypto.randomUUID(), protocolId, version: f.version, name: f.name, type: f.type,
        description: f.description, spec: f.spec, notes: '', createdAt: now,
      });
    }
  }
  return fixtures;
}
