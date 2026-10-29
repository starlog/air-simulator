#!/usr/bin/env node
// Records the real admin responses rendered by AdminPage (capacity, audit filters, service tokens; FR-8.26, §S9).
//
// Usage (needs the test MongoDB only):
//   node scripts/test-mongo.mjs
//   node packages/protocol-server/test/client/record-admin-m3.mjs
//
// Real createAdminApp + auth + capacity + service tokens on a throwaway test database (fake docker info/stats and a
// fake run controller as test/capacity-tokens.test.js does). Output: fixtures/admin-m3.json as
//   { "_recorded": { at, ... }, "responses": { "<METHOD path?query>": { status, body } } }.
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { createStore } from '../../server/store/index.js';
import { createTeamStore } from '../../server/store/team.js';
import { createAdminApp } from '../../server/app.js';
import { createAuth, SESSION_COOKIE } from '../../server/auth/index.js';
import { createServiceTokens } from '../../server/auth/service-tokens.js';
import { createCapacity } from '../../server/runs/capacity.js';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = resolve(here, 'fixtures/admin-m3.json');
const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
const ORIGIN = 'https://sim.test';
const MiB = 1024 * 1024;
const log = (...a) => console.log('[record-admin-m3]', ...a);

const docker = {
  async info() { return { memTotal: 4096 * MiB, os: 'linux', arch: 'x86_64', serverVersion: 'fake' }; },
  async stats() { return { cpuPercent: 12.5, memBytes: 100 * MiB, netRx: 0, netTx: 0 }; },
};
const goodConfig = {
  apiVersion: 'airsim/v1', name: 'demo', protocols: [{ ref: 'shop', version: '1.2.0' }],
  services: [{ id: 'api', image: 'shop-api:1', serves: [{ protocol: 'shop', port: 8080 }] }],
};

async function main() {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  let server;
  try {
    const db = client.db(dbName);
    const store = createStore(db);
    await store.ensureIndexes?.();
    const team = createTeamStore(db);
    await team.ensureIndexes();
    let seq = 0;
    const controller = {
      async createRun(config, opts = {}) {
        seq += 1;
        const runId = `r-20261029-${seq}`;
        await store.runs.create({ _id: runId, name: opts.name || config.name, status: 'running', cleanup: null, config, owner: opts.owner ?? null, expose: [] });
        return { runId };
      },
      async getRun(runId) { return { ...(await store.runs.get(runId)), runId, services: [] }; },
      listRuns: (q) => store.runs.list(q),
      async orphans() { return [{ runId: 'r-20261028-9', containers: ['c-old-1', 'c-old-2'], networks: ['n-old'] }]; },
    };
    const baselines = { async resolveRunConfig() { return { config: structuredClone(goodConfig), baseline: { name: 'shop', revision: 1 }, warnings: [] }; } };
    const ctx = {
      db, store, team, docker, controller, baselines, clientDist: '/nonexistent',
      config: { authMode: 'google', publicUrl: ORIGIN, sessionSecret: 'record-secret', authAllowedDomains: ['example.com'], userMaxRuns: 50, memoryHeadroom: 0.8, serviceMaxRuns: 2 },
    };
    ctx.serviceTokens = createServiceTokens(ctx);
    ctx.auth = createAuth(ctx);
    ctx.capacity = createCapacity(ctx);
    const adminEmails = ['boss@example.com'];
    const toUser = (d) => ({ id: d._id, email: d.email, name: d.name, role: d.role });
    const admin = toUser(await team.users.upsertLogin({ email: 'boss@example.com', name: 'Boss', adminEmails }));
    const dev = toUser(await team.users.upsertLogin({ email: 'dev@example.com', name: 'Dev', adminEmails }));
    await new Promise((r) => { server = createAdminApp(ctx).listen(0, '127.0.0.1', r); });
    const base = `http://127.0.0.1:${server.address().port}`;

    const responses = {};
    const call = async (who, method, p, body, keyOverride) => {
      const headers = { cookie: `${SESSION_COOKIE}=${ctx.auth.signSession(who)}`, origin: ORIGIN };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const res = await fetch(`${base}${p}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
      const text = await res.text();
      const json = text ? JSON.parse(text) : undefined;
      responses[keyOverride || `${method} ${p}`] = { status: res.status, body: json };
      log(res.status, method, p);
      return { status: res.status, body: json };
    };

    // Two runs by dev (capacity reservations), service containers for usage.
    const r1 = await call(dev, 'POST', '/api/sim/runs', { config: goodConfig }, 'POST /api/sim/runs (setup)');
    const r2 = await call(dev, 'POST', '/api/sim/runs', { config: goodConfig }, 'POST /api/sim/runs (setup 2)');
    delete responses['POST /api/sim/runs (setup)']; delete responses['POST /api/sim/runs (setup 2)'];
    await store.services.upsert(r1.body.runId, 'api', { docker: { targetId: 'c-target', proxyId: 'c-proxy' } });
    await store.services.upsert(r2.body.runId, 'api', { docker: { targetId: 'c-target2', proxyId: 'c-proxy2' } });

    // Service tokens: one revoked, two active.
    const t1 = await call(admin, 'POST', '/api/sim/admin/service-tokens', { name: 'ci-bot', maintainers: ['dev@example.com'] }, 'POST /api/sim/admin/service-tokens#ci-bot');
    const t2 = await call(admin, 'POST', '/api/sim/admin/service-tokens', { name: 'old-bot', maintainers: [] }, 'POST /api/sim/admin/service-tokens#old-bot');
    await call(admin, 'DELETE', `/api/sim/admin/service-tokens/${t2.body.id}`, undefined, 'DELETE /api/sim/admin/service-tokens/:id');
    await call(admin, 'PUT', `/api/sim/admin/users/${dev.id}`, { quota: { maxRuns: 5 } }, 'PUT /api/sim/admin/users/:id');

    await call(admin, 'GET', '/api/sim/me');
    await call(admin, 'GET', '/api/sim/admin/users');
    await call(admin, 'GET', '/api/sim/orphans');
    await call(admin, 'GET', '/api/sim/admin/capacity');
    await call(admin, 'GET', '/api/sim/admin/service-tokens');
    await call(admin, 'GET', '/api/sim/admin/audit?limit=50');
    await call(admin, 'GET', `/api/sim/admin/audit?limit=50&actor=${encodeURIComponent(admin.id)}`);
    await call(admin, 'GET', '/api/sim/admin/audit?limit=50&action=service-token.revoke');
    await call(admin, 'GET', `/api/sim/admin/audit?limit=50&from=${encodeURIComponent('2999-01-01T00:00:00.000Z')}`);
    await call(dev, 'GET', '/api/sim/admin/capacity', undefined, 'GET /api/sim/admin/capacity (member)');

    const out = {
      _recorded: { at: new Date().toISOString(), adminId: admin.id, devId: dev.id, devEmail: dev.email, revokedTokenId: t2.body.id, activeTokenId: t1.body.id },
      responses,
    };
    writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
    log('wrote', OUT);
  } finally {
    if (server) { server.close(); server.closeAllConnections?.(); }
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
}

main().then(() => process.exit(0), (err) => { console.error(err); process.exit(1); });
