#!/usr/bin/env node
// Records the real compat registry API responses rendered by the CompatPage tests (FR-8.8, §S4).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-compat.mjs
//
// The real compat registry and router run in-process on a throwaway test database; a tiny middleware stands in for
// the auth layer (req.user from the x-test-user header). Output: fixtures/compat.json as
//   { "_recorded": { at, ... }, "responses": { "<name>": { request: { method, path, body? }, status, body? } } }.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { MongoClient } from 'mongodb';
import { createCompat } from '../../server/compat/index.js';
import { createCompatRouter } from '../../server/routes/compat.js';
import { errorMiddleware } from '../../server/errors.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/compat.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-compat]', ...a);

const USERS = {
  alice: { id: '092536f6-1047-411e-8c3d-629bc3f57e81', email: 'alice@team.test', name: 'Alice', role: 'member' },
  bob: { id: 'b0b00000-1047-411e-8c3d-629bc3f57e82', email: 'bob@team.test', name: 'Bob', role: 'member' },
  admin: { id: 'ad000000-1047-411e-8c3d-629bc3f57e83', email: 'admin@team.test', name: 'Admin', role: 'admin' },
};

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  let server;
  try {
    const ctx = { db: client.db(dbName), log: { warn() {}, info() {} } };
    ctx.compat = createCompat(ctx);
    ctx.auth = { audit: async () => {} };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = USERS[req.get('x-test-user')]; next(); });
    app.use('/api/sim/compat', createCompatRouter(ctx));
    app.use(errorMiddleware);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const responses = {};
    const call = async (name, user, method, path, body) => {
      const res = await fetch(`${base}${path}`, {
        method,
        headers: { 'x-test-user': user, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const text = res.status === 204 ? '' : await res.text();
      const out = { request: { method, path, ...(body !== undefined && { body }) }, status: res.status, ...(text && { body: JSON.parse(text) }) };
      responses[name] = out;
      log(res.status, method, path, name);
      return out.body;
    };
    const P = '/api/sim/compat';
    const rule = (serverName, releaseRange, protocolVersion, extra = {}) => ({ serverName, releaseRange, protocol: 'store-api', protocolVersion, ...extra });

    await call('list-empty', 'alice', 'GET', P);
    const a = await call('create-store-1', 'alice', 'POST', P, rule('store-api', '>=3.0.0 <3.5.0', '1.1.0', { note: 'legacy line' }));
    await call('create-store-2', 'admin', 'POST', P, rule('store-api', '>=3.5.0', '2.0.0'));
    const b = await call('create-gw', 'bob', 'POST', P, rule('store-gw', '^3.4.0', '2.0.0'));
    await call('create-overlap', 'alice', 'POST', P, rule('store-api', '>=3.4.0 <3.6.0', '2.0.0', { note: 'overlaps both' }));
    await call('create-invalid', 'alice', 'POST', P, { serverName: 'store-api', releaseRange: 'not a range!!', protocol: 'store-api', protocolVersion: 'abc' });
    await call('update-forbidden', 'bob', 'PUT', `${P}/${a.rule._id}`, { note: 'hijack' });
    await call('update-ok', 'alice', 'PUT', `${P}/${a.rule._id}`, { note: 'legacy line (edited)' });
    await call('update-overlap', 'alice', 'PUT', `${P}/${a.rule._id}`, { releaseRange: '>=3.0.0 <3.6.0' });
    await call('delete-forbidden', 'alice', 'DELETE', `${P}/${b.rule._id}`);
    await call('list-all', 'alice', 'GET', P);
    await call('delete-ok', 'bob', 'DELETE', `${P}/${b.rule._id}`);
    await call('list-filtered', 'alice', 'GET', `${P}?serverName=store-api`);

    const out = { _recorded: { at: new Date().toISOString(), users: USERS }, responses };
    writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
    log('wrote', OUT);
  } finally {
    if (server) { server.close(); server.closeAllConnections?.(); }
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
