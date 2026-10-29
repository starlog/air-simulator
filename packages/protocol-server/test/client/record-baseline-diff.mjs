#!/usr/bin/env node
// Records the real baseline revision list / diff API responses rendered by baseline-diff.test.js (FR-8.25, §S15).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-baseline-diff.mjs
//
// Real admin app + baselines service run in-process on a throwaway database. Output: fixtures/baseline-diff.json as
//   { "_recorded": { at }, "responses": { "<name>": { request: { method, path }, status, body } } }.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { createTeamStore } from '../../server/store/team.js';
import { createAdminApp } from '../../server/app.js';
import { createAuth } from '../../server/auth/index.js';
import { createBaselines } from '../../server/baselines/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/baseline-diff.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const log = (...a) => console.log('[record-baseline-diff]', ...a);

const yamlWith = (tag, secret, extra = '') => `apiVersion: airsim/v1
name: diff-bl
services:
  - id: api
    image: aircode/api:${tag}
    env:
      REGION: kr
    secretEnv:
      DB_PASSWORD: ${secret}
    serves:
      - protocol: http
        port: 8080
${extra}`;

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
      config: { authMode: 'google', publicUrl: 'https://sim.test', sessionSecret: 'x', authAllowedDomains: ['example.com'], oidcClientId: 'cid' },
      docker: { async imageInspect() { return null; } },
      store: { runs: { async list() { return { items: [], nextCursor: null }; } } },
    };
    ctx.auth = createAuth(ctx);
    ctx.baselines = createBaselines(ctx);
    const tokens = {};
    for (const [who, email] of [['alice', 'alice@example.com'], ['bob', 'bob@example.com']]) {
      const u = await team.users.upsertLogin({ email, name: who, adminEmails: [] });
      const { token } = await team.tokens.create({ userId: u._id, name: 't', expiresAt: new Date(Date.now() + 3600e3) });
      tokens[who] = token;
    }
    const alice = { email: 'alice@example.com' };
    await ctx.baselines.create({ name: 'diff-bl', config: yamlWith('1.0.0', 'pw-one'), note: 'first' }, alice);
    await ctx.baselines.save('diff-bl', { config: yamlWith('1.1.0', 'pw-two'), note: 'bump api' }, alice);
    await ctx.baselines.save('diff-bl', { config: yamlWith('1.1.0', 'pw-two', '    healthcheck:\n      tcp:\n        port: 8080\n'), note: 'add healthcheck' }, alice);
    server = await new Promise((resolveListen) => { const s = createAdminApp(ctx).listen(0, '127.0.0.1', () => resolveListen(s)); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const responses = {};
    const call = async (name, who, path) => {
      const res = await fetch(`${base}/api/sim${path}`, { headers: { authorization: `Bearer ${tokens[who]}` } });
      const text = await res.text();
      responses[name] = { request: { method: 'GET', path: `/api/sim${path}`, user: who }, status: res.status, ...(text && { body: JSON.parse(text) }) };
      log(res.status, path, name);
    };
    await call('revisions', 'bob', '/baselines/diff-bl/revisions');
    await call('diff-maintainer', 'alice', '/baselines/diff-bl/diff?from=1&to=2');
    await call('diff-masked', 'bob', '/baselines/diff-bl/diff?from=1&to=2');
    await call('diff-2-3', 'bob', '/baselines/diff-bl/diff?from=2&to=3');
    await call('diff-same', 'bob', '/baselines/diff-bl/diff?from=3&to=3');
    await call('diff-missing-revision', 'bob', '/baselines/diff-bl/diff?from=1&to=9');
    await call('detail-r3', 'alice', '/baselines/diff-bl');
    await call('detail-r1', 'alice', '/baselines/diff-bl@1');
    await call('detail-r2', 'alice', '/baselines/diff-bl@2');
    await call('detail-r3-masked', 'bob', '/baselines/diff-bl');
    await call('me', 'alice', '/me');

    writeFileSync(OUT, `${JSON.stringify({ _recorded: { at: new Date().toISOString() }, responses }, null, 2)}\n`);
    log('wrote', OUT);
  } finally {
    if (server) { server.close(); server.closeAllConnections?.(); }
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
