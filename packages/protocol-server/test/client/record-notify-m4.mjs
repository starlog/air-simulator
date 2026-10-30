#!/usr/bin/env node
// Records the real baseline notify API responses rendered by baseline-notify.test.js (docs/m4-contracts.md §G, §S4).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-notify-m4.mjs
//
// Real admin app + baselines service + notify router run in-process on a throwaway database. Output:
// fixtures/notify-m4.json as { "_recorded": { at }, "responses": { "<name>": { request, status, body } } }.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { createTeamStore } from '../../server/store/team.js';
import { createAdminApp } from '../../server/app.js';
import { createAuth } from '../../server/auth/index.js';
import { createBaselines } from '../../server/baselines/index.js';
import { createSecrets } from '../../server/secrets/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/notify-m4.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-notify-m4]', ...a);
const HOOK = 'https://hooks.slack.com/services/T0000/B0000/notify-fixture';

const YAML_TEXT = `apiVersion: airsim/v1
name: notify-bl
services:
  - id: api
    image: aircode/api:1.0.0
    serves:
      - protocol: http
        port: 8080
`;

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  let server;
  try {
    const db = client.db(dbName);
    const team = createTeamStore(db);
    await team.ensureIndexes();
    const ctx = {
      db,
      team,
      clientDist: '/nonexistent',
      config: { authMode: 'google', publicUrl: 'https://sim.test', sessionSecret: 'x', authAllowedDomains: ['example.com'], oidcClientId: 'cid',
        secretKey: randomBytes(32).toString('hex'), notifyAllowHttp: false },
      docker: { async imageInspect() { return null; } },
      store: { runs: { async list() { return { items: [], nextCursor: null }; } } },
    };
    ctx.auth = createAuth(ctx);
    ctx.secrets = createSecrets(ctx);
    ctx.baselines = createBaselines(ctx);
    const tokens = {};
    for (const [who, email] of [['alice', 'alice@example.com'], ['bob', 'bob@example.com']]) {
      const u = await team.users.upsertLogin({ email, name: who, adminEmails: [] });
      const { token } = await team.tokens.create({ userId: u._id, name: 't', expiresAt: new Date(Date.now() + 3600e3) });
      tokens[who] = token;
    }
    await ctx.baselines.create({ name: 'notify-bl', config: YAML_TEXT, note: 'first' }, { email: 'alice@example.com' });
    server = await new Promise((resolveListen) => { const s = createAdminApp(ctx).listen(0, '127.0.0.1', () => resolveListen(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const responses = {};
    const call = async (name, who, method, path, body) => {
      const res = await fetch(`${base}/api/sim${path}`, {
        method,
        headers: { authorization: `Bearer ${tokens[who]}`, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      const text = await res.text();
      responses[name] = { request: { method, path: `/api/sim${path}`, user: who, ...(body !== undefined && { body }) }, status: res.status, ...(text && { body: JSON.parse(text) }) };
      log(res.status, method, path, name);
    };
    const P = '/baselines/notify-bl';
    await call('get-unset', 'alice', 'GET', P);
    await call('put-set', 'alice', 'PUT', `${P}/notify`, { slack: { webhook: HOOK } });
    await call('get-maintainer', 'alice', 'GET', P);
    await call('get-masked', 'bob', 'GET', P);
    await call('put-http-400', 'alice', 'PUT', `${P}/notify`, { slack: { webhook: 'http://hooks.example.com/x' } });
    await call('put-forbidden', 'bob', 'PUT', `${P}/notify`, { slack: { webhook: HOOK } });
    await call('put-clear', 'alice', 'PUT', `${P}/notify`, { slack: { webhook: null } });
    await call('get-cleared', 'alice', 'GET', P);

    writeFileSync(OUT, `${JSON.stringify({ _recorded: { at: new Date().toISOString() }, responses }, null, 2)}\n`);
    log('wrote', OUT);
  } finally {
    if (server) { server.close(); server.closeAllConnections?.(); }
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
