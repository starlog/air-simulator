import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MongoClient } from 'mongodb';
import { createStore } from '../server/store/index.js';
import { createAdminApp } from '../server/app.js';
import { createHub } from '../server/stream/hub.js';
import { buildLayout, createLayoutService } from '../server/layout/index.js';

const STORE_ID = 'c48c5543-84b3-4f84-81d8-a5c3e57943e7';
const FLEET_ID = '06d55784-4db3-4dbb-8b55-8c3f5e56de83';
const LEDGER_ID = '182d9a1d-ae3c-4fc2-8874-c17a689e40dc';

const ops = (n, decisions = {}) => {
  const list = [];
  for (let i = 0; i < n; i += 1) list.push({ key: `op${i}`, decision: 'bypass', classification: 'unchanged' });
  let i = 0;
  for (const [decision, count] of Object.entries(decisions)) {
    for (let k = 0; k < count; k += 1) list[i++].decision = decision;
  }
  return list;
};

// Golden full topology (PRD §6.1.1), normalized the way parseConfig does.
function goldenConfig() {
  return {
    apiVersion: 'airsim/v1',
    name: 'store-v2-rehearsal',
    protocols: [
      { ref: 'Online Store API', version: '2.0.0' },
      { ref: 'Fleet Dispatch Realtime API', version: '2.0.0' },
      { ref: 'Wallet Ledger RPC', version: '2.0.0' },
    ],
    services: [
      {
        id: 'store-api', image: 'aircode/store-api:3.4.1', virtual: false,
        serves: [{ protocol: 'Online Store API', port: 8080, systemPaths: ['/health'] }],
        dependsOn: [{ service: 'store-db', condition: 'healthy' }], consumes: [],
        ui: { group: 'commerce', order: 1, pinnedOperations: ['POST /orders'] },
      },
      {
        id: 'store-db', image: 'mongo:7', virtual: false,
        serves: [{ protocol: 'tcp', port: 27017 }], dependsOn: [], consumes: [],
      },
      {
        id: 'fleet-gw', image: 'aircode/fleet-gw:1.8.0', virtual: false,
        serves: [{ protocol: 'Fleet Dispatch Realtime API', port: 9000 }], dependsOn: [], consumes: [],
      },
      {
        id: 'ledger', virtual: true,
        serves: [{ protocol: 'Wallet Ledger RPC', port: 7000 }], dependsOn: [], consumes: [],
      },
      {
        id: 'store-web', image: 'aircode/store-web:5.0.0-rc.2', virtual: false,
        serves: [{ protocol: 'http', port: 3000 }], dependsOn: [], consumes: ['store-api', 'fleet-gw'],
        ui: { group: 'clients' },
      },
    ],
  };
}

const imageObj = (ref) => ({ ref, id: `sha256:${ref.length}`, platform: 'linux/amd64', labels: {}, healthcheck: false });

// Service documents in the shape the Run Controller persists (persistPrepared + setServiceStatus).
function goldenServiceDocs(runId) {
  return [
    {
      serviceId: 'store-api', runId, virtual: false, role: 'service', status: 'healthy', image: imageObj('aircode/store-api:3.4.1'),
      serves: [{ protocol: 'Online Store API', protocolId: STORE_ID, name: 'Online Store API', type: 'rest', port: 8080, supportedVersion: '1.1.0', targetVersion: '2.0.0' }],
    },
    {
      serviceId: 'store-db', runId, virtual: false, role: 'service', status: 'healthy', image: imageObj('mongo:7'),
      serves: [{ protocol: 'tcp', type: 'tcp', port: 27017 }],
    },
    {
      serviceId: 'fleet-gw', runId, virtual: false, role: 'service', status: 'starting', image: imageObj('aircode/fleet-gw:1.8.0'),
      serves: [{ protocol: 'Fleet Dispatch Realtime API', protocolId: FLEET_ID, name: 'Fleet Dispatch Realtime API', type: 'websocket', port: 9000, supportedVersion: '1.0.0', targetVersion: '2.0.0' }],
    },
    {
      serviceId: 'ledger', runId, virtual: true, role: 'service', status: 'healthy', image: null,
      serves: [{ protocol: 'Wallet Ledger RPC', protocolId: LEDGER_ID, name: 'Wallet Ledger RPC', type: 'jsonrpc', port: 7000, supportedVersion: 'none', targetVersion: '2.0.0' }],
    },
    {
      serviceId: 'store-web', runId, virtual: false, role: 'service', status: 'healthy', image: imageObj('aircode/store-web:5.0.0-rc.2'),
      serves: [{ protocol: 'http', type: 'http', port: 3000 }],
    },
    { serviceId: 'driver', runId, virtual: true, role: 'driver', status: 'running' },
  ];
}

const ref = (version, basePath = '') => ({ version, versionDocId: null, specHash: null, basePath });

function goldenPlans(runId) {
  const base = (serviceId, protocols, egress = []) => ({ runId, serviceId, revision: 1, mode: 'proxy', ingress: [], egress, peers: {}, protocols, policies: {}, warnings: [] });
  return [
    base('store-api', [{ protocolId: STORE_ID, name: 'Online Store API', type: 'rest', port: 8080, supported: ref('1.1.0'), target: ref('2.0.0'), operations: ops(18, { simulate: 11, reject: 1 }) }],
      [{ port: 27017, mode: 'tcp', destinations: [{ serviceId: 'store-db', simIp: '10.0.0.3', port: 27017 }] }]),
    base('store-db', []),
    base('fleet-gw', [{ protocolId: FLEET_ID, name: 'Fleet Dispatch Realtime API', type: 'websocket', port: 9000, supported: ref('1.0.0'), target: ref('2.0.0'), wire: {}, operations: ops(9, { simulate: 4 }) }]),
    base('ledger', [{ protocolId: LEDGER_ID, name: 'Wallet Ledger RPC', type: 'jsonrpc', port: 7000, supported: null, target: ref('2.0.0', '/v2/rpc'), operations: ops(45, { simulate: 45 }) }]),
    base('store-web', [], [
      { port: 8080, mode: 'protocol', destinations: [{ serviceId: 'store-api', simIp: '10.0.0.2', port: 8080 }] },
      { port: 9000, mode: 'protocol', destinations: [{ serviceId: 'fleet-gw', simIp: '10.0.0.4', port: 9000 }] },
    ]),
  ];
}

const widgetTypes = (tab) => tab.widgets.map((w) => w.type);
const cardOf = (layout, id) => layout.groups.flatMap((g) => g.cards).find((c) => c.serviceId === id);

test('buildLayout: golden topology yields the 5 FR-8.11 groups with protocol widgets', () => {
  const runId = 'r-golden';
  const layout = buildLayout({ run: { _id: runId, config: goldenConfig() }, services: goldenServiceDocs(runId), plans: goldenPlans(runId) });

  assert.equal(layout.runId, runId);
  assert.equal(layout.mode, 'cards');
  assert.deepEqual(layout.groups.map((g) => g.id), ['commerce', 'Fleet Dispatch Realtime API', 'Wallet Ledger RPC', 'infra', 'clients']);
  assert.deepEqual(layout.groups.map((g) => g.title), ['commerce', 'Fleet Dispatch Realtime API', 'Wallet Ledger RPC', 'infra', 'clients']);
  assert.deepEqual(layout.groups.map((g) => g.order), [0, 1, 2, 3, 4]);
  assert.deepEqual(layout.groups.map((g) => g.cards.map((c) => c.serviceId)), [['store-api'], ['fleet-gw'], ['ledger'], ['store-db'], ['store-web']]);

  const api = cardOf(layout, 'store-api');
  assert.equal(api.size, 'm');
  assert.equal(api.virtual, false);
  assert.deepEqual(api.header, {
    status: 'healthy',
    image: 'aircode/store-api:3.4.1',
    versions: [{ protocol: 'Online Store API', supported: '1.1.0', target: '2.0.0' }],
    gap: { simulate: 11, reject: 1, total: 18 },
  });
  assert.deepEqual(api.tabs.map((t) => t.key), [STORE_ID, 'egress']);
  assert.equal(api.tabs[0].title, 'Online Store API');
  assert.deepEqual(widgetTypes(api.tabs[0]), ['pinnedOperations', 'statusCodes', 'topOperations', 'decisionDonut']);
  assert.deepEqual(api.tabs[0].widgets[0].params, { operations: ['POST /orders'] });
  assert.deepEqual(widgetTypes(api.tabs[1]), ['egressTargets']);

  const db = cardOf(layout, 'store-db');
  assert.equal(db.size, 's');
  assert.deepEqual(db.tabs.map((t) => [t.key, widgetTypes(t)]), [['tcp', ['tcpConnections']]]);
  assert.deepEqual(db.header.versions, []);
  assert.deepEqual(db.header.gap, { simulate: 0, reject: 0, total: 0 });

  const fleet = cardOf(layout, 'fleet-gw');
  assert.equal(fleet.size, 's');
  assert.equal(fleet.header.status, 'starting');
  assert.deepEqual(fleet.tabs.map((t) => [t.key, widgetTypes(t)]), [[FLEET_ID, ['wsConnections', 'wsRates', 'wsMessages']]]);
  assert.deepEqual(fleet.header.versions, [{ protocol: 'Fleet Dispatch Realtime API', supported: '1.0.0', target: '2.0.0' }]);

  const ledger = cardOf(layout, 'ledger');
  assert.equal(ledger.virtual, true);
  assert.equal(ledger.size, 'l');
  assert.deepEqual(ledger.tabs.map((t) => [t.key, widgetTypes(t)]), [[LEDGER_ID, ['rpcMethods', 'rpcErrors']]]);
  assert.deepEqual(ledger.header.versions, [{ protocol: 'Wallet Ledger RPC', supported: null, target: '2.0.0' }]);
  assert.deepEqual(ledger.header.gap, { simulate: 45, reject: 0, total: 45 });

  const web = cardOf(layout, 'store-web');
  assert.deepEqual(web.tabs.map((t) => [t.key, widgetTypes(t)]), [['http', ['statusCodes', 'topPaths']], ['egress', ['egressTargets']]]);
  assert.equal(web.header.image, 'aircode/store-web:5.0.0-rc.2');

  for (const c of layout.groups.flatMap((g) => g.cards)) assert.equal(typeof c.header.image, 'string', c.serviceId);

  assert.deepEqual(layout.kpis, ['rps', 'errorRate', 'p95', 'decisionRatio', 'ingestLag', 'dropped', 'auditViolations'].map((type) => ({ type })));
  assert.deepEqual(layout.topology.nodes.map((n) => n.serviceId), ['store-api', 'fleet-gw', 'ledger', 'store-db', 'store-web']);
  assert.deepEqual(layout.topology.nodes.find((n) => n.serviceId === 'ledger'), {
    serviceId: 'ledger', group: 'Wallet Ledger RPC', status: 'healthy', protocols: ['Wallet Ledger RPC'], virtual: true,
  });
  assert.deepEqual(layout.topology.nodes.find((n) => n.serviceId === 'store-db').protocols, ['tcp']);
  assert.deepEqual(layout.topology.expectedEdges, [{ from: 'store-web', to: 'store-api' }, { from: 'store-web', to: 'fleet-gw' }]);
  assert.ok(!layout.topology.nodes.some((n) => n.serviceId === 'driver'));
});

test('buildLayout: ordering by ui.order, dependsOn depth, serviceId; hidden and clients groups', () => {
  const svc = (id, extra = {}) => ({ id, image: `${id}:1`, serves: [{ protocol: 'http', port: 80 }], dependsOn: [], consumes: [], ...extra });
  const config = {
    services: [
      svc('a', { dependsOn: [{ service: 'b', condition: 'healthy' }], ui: { group: 'g' } }),
      svc('b', { dependsOn: [{ service: 'c', condition: 'started' }], ui: { group: 'g' } }),
      svc('c', { ui: { group: 'g' } }),
      svc('z', { ui: { group: 'g', order: 0 } }),
      svc('y', { ui: { group: 'g' } }),
      svc('hid', { ui: { group: 'g', hidden: true }, consumes: [] }),
      svc('cli', { serves: [], consumes: ['a', 'hid'], ui: { color: '#ff0000', icon: 'globe', size: 'l' } }),
      svc('px'),
    ],
  };
  const layout = buildLayout({ run: { _id: 'r-order', config }, services: [], plans: [] });
  // z (order 0) first; then depth 0 (c, cli, px, y), depth 1 (b), depth 2 (a).
  assert.deepEqual(layout.groups.map((g) => g.id), ['g', 'clients', 'infra']);
  assert.deepEqual(layout.groups[0].cards.map((c) => c.serviceId), ['z', 'c', 'y', 'b', 'a']);
  assert.deepEqual(layout.topology.nodes.map((n) => n.serviceId), ['z', 'c', 'cli', 'px', 'y', 'b', 'a']);
  assert.ok(!layout.groups.flatMap((g) => g.cards).some((c) => c.serviceId === 'hid'), 'hidden services are left out');
  assert.deepEqual(layout.topology.expectedEdges, [{ from: 'cli', to: 'a' }]);

  const cli = cardOf(layout, 'cli');
  assert.equal(cli.size, 'l');
  assert.equal(cli.color, '#ff0000');
  assert.equal(cli.icon, 'globe');
  assert.deepEqual(cli.tabs.map((t) => t.key), ['egress']);
  assert.equal(cli.header.status, 'pending');
  assert.equal(cli.header.image, 'cli:1');
  assert.equal('color' in cardOf(layout, 'px'), false);
});

test('buildLayout: egress tab only for services that consume or depend on others (every proxy has egress listeners)', () => {
  const config = {
    name: 'egress',
    services: [
      { id: 'db', image: 'db:1', serves: [{ protocol: 'tcp', port: 5432 }] },
      { id: 'api', image: 'api:1', serves: [{ protocol: 'http', port: 8080 }], dependsOn: [{ service: 'db', condition: 'healthy' }] },
      { id: 'web', image: 'web:1', serves: [{ protocol: 'http', port: 3000 }], consumes: ['api'] },
    ],
  };
  const egress = [{ port: 8080, mode: 'http', destinations: [{ serviceId: 'api', simIp: '10.0.0.2', port: 8080 }] }];
  const plans = ['db', 'api', 'web'].map((serviceId) => ({ runId: 'r-eg', serviceId, revision: 1, ingress: [], egress, peers: {}, protocols: [] }));
  const layout = buildLayout({ run: { _id: 'r-eg', config }, services: [], plans });
  assert.deepEqual(cardOf(layout, 'db').tabs.map((t) => t.key), ['tcp']);
  assert.deepEqual(cardOf(layout, 'api').tabs.map((t) => t.key), ['http', 'egress']);
  assert.deepEqual(cardOf(layout, 'web').tabs.map((t) => t.key), ['http', 'egress']);
});

test('buildLayout: sizes follow the operation count', () => {
  const make = (n) => ({ protocols: [{ protocolId: 'p', name: 'P', type: 'rest', supported: ref('1.0.0'), target: ref('1.0.0'), operations: ops(n) }] });
  const ids = { s10: 10, m11: 11, m40: 40, l41: 41 };
  const config = { services: Object.keys(ids).map((id) => ({ id, image: 'x:1', serves: [{ protocol: 'P', port: 80 }] })) };
  const plans = Object.fromEntries(Object.entries(ids).map(([id, n]) => [id, { serviceId: id, ...make(n) }]));
  const layout = buildLayout({ run: { _id: 'r', config }, services: [], plans });
  assert.deepEqual(Object.keys(ids).map((id) => cardOf(layout, id).size), ['s', 'm', 'm', 'l']);
  assert.deepEqual(layout.groups.map((g) => g.id), ['P']);
});

test('buildLayout: more than 16 visible services switch to compact mode', () => {
  const svcs = (n) => Array.from({ length: n }, (_, i) => ({ id: `s${String(i).padStart(2, '0')}`, image: { ref: 'not-a-string' }, serves: [] }));
  assert.equal(buildLayout({ run: { _id: 'r', config: { services: svcs(16) } } }).mode, 'cards');
  const l17 = buildLayout({ run: { _id: 'r', config: { services: svcs(17) } } });
  assert.equal(l17.mode, 'compact');
  assert.equal(l17.groups.length, 1);
  assert.equal(l17.groups[0].id, 'clients');
  // A config with 17 services, one hidden, stays in card mode.
  const hidden = svcs(17);
  hidden[0].ui = { hidden: true };
  assert.equal(buildLayout({ run: { _id: 'r', config: { services: hidden } } }).mode, 'cards');
  // Image objects in service documents become their ref string; unknown shapes become ''.
  const docs = [{ serviceId: 's00', image: { ref: 'img:2' } }, { serviceId: 's01', image: { id: 'sha' } }];
  const l = buildLayout({ run: { _id: 'r', config: { services: svcs(2).map((s) => ({ ...s, image: undefined })) } }, services: docs });
  assert.equal(cardOf(l, 's00').header.image, 'img:2');
  assert.equal(cardOf(l, 's01').header.image, '');
});

// ── Route + SSE tests on the test MongoDB ──────────────────────────────────────

const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
const dbName = `airsim_test_${randomBytes(6).toString('hex')}`;
let client;
let store;
let hub;
let ctx;
let server;
let base;
const RUN = 'r-layout-1';

function fakeRes() {
  return { chunks: [], write(s) { this.chunks.push(s); return true; }, end() {}, on() {} };
}

const framesOf = (res, type) => res.chunks
  .filter((c) => c.startsWith(`event: ${type}\n`))
  .map((c) => JSON.parse(c.split('\n')[1].slice('data: '.length)));

before(async () => {
  client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  await client.connect();
  store = createStore(client.db(dbName));
  await store.ensureIndexes();
  hub = createHub();
  ctx = { store, hub, clientDist: '/nonexistent' };
  ctx.layout = createLayoutService(ctx);
  assert.equal(ctx.layout.attach(), true);
  const app = createAdminApp(ctx);
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/sim`;

  // Run, services and plans in the shapes the controller writes.
  await store.runs.create({ _id: RUN, name: 'golden', config: goldenConfig(), status: 'running', protocols: [], expose: [], owner: null });
  for (const { serviceId, runId, ...doc } of goldenServiceDocs(RUN)) await store.services.upsert(RUN, serviceId, doc);
  for (const plan of goldenPlans(RUN)) await store.plans.save(plan);
});

after(async () => {
  ctx?.layout?.detach();
  hub?.close();
  if (server) await new Promise((r) => server.close(r));
  if (client) {
    await client.db(dbName).dropDatabase().catch(() => {});
    await client.close();
  }
});

async function getLayout(runId) {
  const res = await fetch(`${base}/runs/${runId}/layout`);
  return { status: res.status, body: await res.json() };
}

test('GET /runs/:runId/layout returns the layout document', async () => {
  const { status, body } = await getLayout(RUN);
  assert.equal(status, 200);
  assert.deepEqual(Object.keys(body).sort(), ['generatedAt', 'groups', 'kpis', 'mode', 'revision', 'runId', 'topology']);
  assert.equal(body.runId, RUN);
  assert.equal(body.revision, 1);
  assert.ok(!Number.isNaN(Date.parse(body.generatedAt)));
  assert.equal(body.mode, 'cards');
  assert.equal(body.kpis.length, 7);
  assert.deepEqual(body.groups.map((g) => g.id), ['commerce', 'Fleet Dispatch Realtime API', 'Wallet Ledger RPC', 'infra', 'clients']);
  for (const g of body.groups) {
    assert.deepEqual(Object.keys(g).sort(), ['cards', 'id', 'order', 'title']);
    for (const c of g.cards) {
      assert.ok(['s', 'm', 'l'].includes(c.size));
      assert.equal(typeof c.virtual, 'boolean');
      assert.equal(typeof c.header.status, 'string');
      assert.equal(typeof c.header.image, 'string');
      assert.ok(Array.isArray(c.header.versions));
      assert.deepEqual(Object.keys(c.header.gap).sort(), ['reject', 'simulate', 'total']);
      for (const t of c.tabs) {
        assert.equal(typeof t.key, 'string');
        assert.equal(typeof t.title, 'string');
        assert.ok(t.widgets.length > 0);
      }
    }
  }
  assert.equal(cardOf(body, 'ledger').virtual, true);
  assert.equal(cardOf(body, 'store-api').header.image, 'aircode/store-api:3.4.1');
  assert.deepEqual(body.topology.expectedEdges, [{ from: 'store-web', to: 'store-api' }, { from: 'store-web', to: 'fleet-gw' }]);

  // Unchanged content keeps the revision.
  const again = await getLayout(RUN);
  assert.equal(again.body.revision, 1);
});

test('GET /runs/:runId/layout answers 404 run-not-found for an unknown run', async () => {
  const { status, body } = await getLayout('r-missing');
  assert.equal(status, 404);
  assert.equal(body.code, 'run-not-found');
});

test('service.status change bumps the revision and publishes layout.updated; no change -> no publish', async () => {
  const sub = fakeRes();
  hub.subscribe(RUN, sub);
  const before = (await getLayout(RUN)).body.revision;

  // Same flow as the controller's setServiceStatus: store first, then publish.
  await store.services.upsert(RUN, 'fleet-gw', { status: 'healthy', statusAt: new Date() });
  hub.publish(RUN, 'service.status', { serviceId: 'fleet-gw', status: 'healthy', reason: null });
  await ctx.layout.idle();
  assert.deepEqual(framesOf(sub, 'layout.updated'), [{ runId: RUN, revision: before + 1 }]);
  const after1 = (await getLayout(RUN)).body;
  assert.equal(after1.revision, before + 1);
  assert.equal(cardOf(after1, 'fleet-gw').header.status, 'healthy');

  // A status event that does not change the layout publishes nothing.
  hub.publish(RUN, 'service.status', { serviceId: 'fleet-gw', status: 'healthy', reason: null });
  await ctx.layout.idle();
  assert.equal(framesOf(sub, 'layout.updated').length, 1);

  // plan.updated with a new plan revision changes the gap -> publish.
  const plan = goldenPlans(RUN).find((p) => p.serviceId === 'fleet-gw');
  plan.revision = 2;
  plan.protocols[0].operations = ops(9, { simulate: 5 });
  await store.plans.save(plan);
  hub.publish(RUN, 'plan.updated', { serviceId: 'fleet-gw', revision: 2 });
  await ctx.layout.idle();
  assert.deepEqual(framesOf(sub, 'layout.updated'), [{ runId: RUN, revision: before + 1 }, { runId: RUN, revision: before + 2 }]);
  assert.equal(cardOf((await getLayout(RUN)).body, 'fleet-gw').header.gap.simulate, 5);

  // Other event types do not trigger a recomputation.
  await store.services.upsert(RUN, 'store-db', { status: 'unhealthy' });
  hub.publish(RUN, 'metrics.tick', { serviceId: 'store-db' });
  await ctx.layout.idle();
  assert.equal(framesOf(sub, 'layout.updated').length, 2);
});
