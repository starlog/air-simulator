// Run CA and TLS files (docs/m4-contracts.md §S6 as amended by §K2): createRunTls (node-forge CA + leaves verified
// with node:tls), egress `tls` flags of the topology, the controller putting ca.pem into every Target (create,
// replicas, restart, swap) and the terminate certificates into a per-proxy volume, Target env, 409
// tls-ca-unavailable after a server restart, dispose on stop, and the CA never reaching MongoDB.
// The fakes follow replicas.test.js; the fake docker reproduces the engine refusing archives on a read-only rootfs
// outside a mounted volume (HttpError 502 docker-error, details.engineStatus 400, as the real adapter throws).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto, { X509Certificate } from 'node:crypto';
import tls from 'node:tls';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { MongoClient } from 'mongodb';
import { compareSemver, parseSemver } from 'protocol-designer/versioning';
import { parseConfig } from '@airsim/shared/config-schema';
import { createRunTls, RUN_TLS_VALIDITY_MS } from '../server/tls/index.js';
import {
  createRunController,
  TLS_DIR,
  TARGET_CA_FILE,
  tlsVolumeName,
  tlsVolumesOf,
  tlsTargetEnv,
} from '../server/runs/controller.js';
import { createSwap } from '../server/runs/swap.js';
import { planTopology, tlsTerminateServiceIds } from '../server/runs/topology.js';
import { createStore } from '../server/store/index.js';
import { HttpError } from '../server/errors.js';
import { loadDesignerFixtures } from './helpers/designer-fixtures.js';

const clone = (v) => (v === undefined ? v : structuredClone(v));

// ── createRunTls ──────────────────────────────────────────────────────────────

/** Starts a TLS server with the leaf; resolves { port, close }. */
async function tlsServer(leaf) {
  const server = tls.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (sock) => {
    sock.end(`hello ${sock.servername || '-'}`);
  });
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: server.address().port, close: () => new Promise((r) => server.close(r)) };
}

/** Connects with the given options; resolves { ok, authorized, error, data }. */
function tlsConnect(port, options) {
  return new Promise((resolve) => {
    const sock = tls.connect({ host: '127.0.0.1', port, ...options });
    let data = '';
    sock.on('secureConnect', () => {
      sock.on('data', (c) => { data += c; });
      sock.on('end', () => resolve({ ok: true, authorized: sock.authorized, protocol: sock.getProtocol(), data }));
    });
    sock.on('error', (err) => resolve({ ok: false, error: err.code || err.message }));
  });
}

test('createRunTls: RSA 2048 CA valid 2 days, leaf signed by it with DNS/IP SANs, PKCS#1 key', () => {
  const t0 = Date.now();
  const runTls = createRunTls({ runId: 'r-20261030-abcd' });
  const ca = new X509Certificate(runTls.ca.certPem);
  assert.equal(ca.ca, true);
  assert.equal(ca.checkIssued(ca), true, 'self-signed');
  assert.equal(ca.verify(ca.publicKey), true);
  assert.equal(ca.publicKey.asymmetricKeyDetails.modulusLength, 2048);
  assert.match(ca.subject, /air-simulator Run CA r-20261030-abcd/);
  const caLife = Date.parse(ca.validTo) - Date.parse(ca.validFrom);
  assert.ok(Math.abs(caLife - (RUN_TLS_VALIDITY_MS + 60_000)) < 5_000, `CA validity ${caLife} ms`);
  assert.equal(RUN_TLS_VALIDITY_MS, 2 * 24 * 3600 * 1000);
  assert.ok(Date.parse(ca.validFrom) <= t0 && Date.parse(ca.validTo) > t0 + RUN_TLS_VALIDITY_MS - 5_000);

  const leaf = runTls.issue(['store-api', 'localhost', '127.0.0.1', 'store-api']);
  const cert = new X509Certificate(leaf.certPem);
  assert.equal(cert.ca, false);
  assert.equal(cert.checkIssued(ca), true);
  assert.equal(cert.verify(ca.publicKey), true);
  assert.equal(cert.subjectAltName, 'DNS:store-api, DNS:localhost, IP Address:127.0.0.1', 'deduplicated, IP literal as IP SAN');
  assert.match(cert.subject, /CN=store-api/);
  assert.match(leaf.keyPem, /^-----BEGIN RSA PRIVATE KEY-----/);
  assert.equal(crypto.createPrivateKey(leaf.keyPem).asymmetricKeyDetails.modulusLength, 2048);
  assert.equal(cert.checkPrivateKey(crypto.createPrivateKey(leaf.keyPem)), true);
  assert.ok(Date.parse(cert.validTo) <= Date.parse(ca.validTo), 'leaf never outlives the CA');
  // The CA key is never exposed.
  assert.deepEqual(Object.keys(runTls).sort(), ['ca', 'dispose', 'issue']);
  assert.deepEqual(Object.keys(runTls.ca), ['certPem']);

  assert.throws(() => runTls.issue([]), (err) => err instanceof HttpError && err.status === 400 && err.code === 'tls-names-required');
});

test('createRunTls: node:tls server with the leaf; a client trusting only the Run CA verifies the SAN names', async () => {
  const runTls = createRunTls({ runId: 'r-tls' });
  const other = createRunTls({ runId: 'r-other' });
  const leaf = runTls.issue(['store-api', 'billing', '127.0.0.1']);
  const srv = await tlsServer(leaf);
  try {
    const ok = await tlsConnect(srv.port, { servername: 'store-api', ca: [runTls.ca.certPem] });
    assert.equal(ok.ok, true, ok.error);
    assert.equal(ok.authorized, true);
    assert.equal(ok.data, 'hello store-api');
    assert.match(ok.protocol, /^TLSv1\.[23]$/);

    const second = await tlsConnect(srv.port, { servername: 'billing', ca: [runTls.ca.certPem] });
    assert.equal(second.authorized, true, 'second SAN name');
    const byIp = await tlsConnect(srv.port, { ca: [runTls.ca.certPem] });
    assert.equal(byIp.authorized, true, 'IP SAN (no SNI)');

    const wrongName = await tlsConnect(srv.port, { servername: 'other-name', ca: [runTls.ca.certPem] });
    assert.equal(wrongName.ok, false);
    assert.equal(wrongName.error, 'ERR_TLS_CERT_ALTNAME_INVALID');

    const otherCa = await tlsConnect(srv.port, { servername: 'store-api', ca: [other.ca.certPem] });
    assert.equal(otherCa.ok, false, 'another run CA does not verify the leaf');
    assert.match(otherCa.error, /UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT/);

    const publicTrust = await tlsConnect(srv.port, { servername: 'store-api' });
    assert.equal(publicTrust.ok, false, 'the public trust store does not know the Run CA');
  } finally {
    await srv.close();
  }
});

test('createRunTls: dispose drops the CA (issue answers 409 tls-ca-unavailable, certPem null)', () => {
  const runTls = createRunTls();
  runTls.issue(['a']);
  runTls.dispose();
  assert.equal(runTls.ca.certPem, null);
  assert.throws(() => runTls.issue(['a']), (err) => err instanceof HttpError && err.status === 409 && err.code === 'tls-ca-unavailable');
  runTls.dispose(); // idempotent
});

// ── Topology: egress tls flags ────────────────────────────────────────────────

test('planTopology: egress entries carry tls only when a destination serve sets it; terminate service ids', () => {
  const plain = [
    { id: 'web', virtual: false, serves: [{ protocol: 'http', port: 3000 }] },
    { id: 'store', virtual: false, serves: [{ protocol: 'rest', port: 8443 }, { protocol: 'rest', port: 8080 }] },
    { id: 'pay', virtual: false, serves: [{ protocol: 'rest', port: 8443 }] },
  ];
  const m3 = planTopology({ runId: 'r1', services: plain });
  for (const s of m3.services) {
    for (const e of s.egress) {
      assert.equal('tls' in e, false);
      for (const d of e.destinations) assert.equal('tls' in d, false);
    }
  }
  const withTls = clone(plain);
  withTls[1].serves[0].tls = 'terminate';
  const t = planTopology({ runId: 'r1', services: withTls });
  const web = t.services.find((s) => s.serviceId === 'web');
  const e8443 = web.egress.find((e) => e.port === 8443);
  assert.deepEqual(e8443, {
    port: 8443,
    mode: 'protocol',
    tls: 'terminate',
    destinations: [
      { serviceId: 'store', simIp: t.services[1].networks.sim.ip, port: 8443, tls: 'terminate' },
      { serviceId: 'pay', simIp: t.services[2].networks.sim.ip, port: 8443, tls: null },
    ],
  });
  assert.deepEqual(web.egress.find((e) => e.port === 8080), m3.services[0].egress.find((e) => e.port === 8080), 'other ports unchanged');
  // The store's own egress (to web 3000, pay 8443) has no terminate destination: pay is plain.
  const storeTopo = t.services.find((s) => s.serviceId === 'store');
  assert.deepEqual(storeTopo.egress, m3.services[1].egress);

  assert.deepEqual(tlsTerminateServiceIds(web, withTls[0]), ['store']);
  assert.deepEqual(tlsTerminateServiceIds(storeTopo, withTls[1]), ['store'], 'own ingress');
  assert.deepEqual(tlsTerminateServiceIds(t.services[2], withTls[2]), ['store']);
  assert.deepEqual(tlsTerminateServiceIds(m3.services[0], plain[0]), []);

  const pass = clone(plain);
  pass[2].serves[0].tls = 'passthrough';
  const tp = planTopology({ runId: 'r1', services: pass });
  const webP = tp.services.find((s) => s.serviceId === 'web').egress.find((e) => e.port === 8443);
  assert.equal(webP.tls, 'passthrough');
  assert.deepEqual(webP.destinations.map((d) => d.tls), [null, 'passthrough']);
  assert.deepEqual(tlsTerminateServiceIds(tp.services[0], pass[0]), [], 'passthrough needs no certificate');
});

test('tlsTargetEnv / tlsVolumesOf', () => {
  assert.deepEqual(tlsTargetEnv({ id: 'a' }), {
    NODE_EXTRA_CA_CERTS: '/etc/airsim/ca.pem',
    AIRSIM_CA_FILE: '/etc/airsim/ca.pem',
    SSL_CERT_FILE: '/etc/airsim/ca.pem',
  });
  assert.deepEqual(tlsTargetEnv({ id: 'a', egress: { allow: ['api.example.com'] } }), {
    NODE_EXTRA_CA_CERTS: '/etc/airsim/ca.pem',
    AIRSIM_CA_FILE: '/etc/airsim/ca.pem',
  });
  assert.equal(TARGET_CA_FILE, '/etc/airsim/ca.pem');
  assert.equal(TLS_DIR, '/run/airsim/tls');
  assert.equal(tlsVolumeName('r1', 'store'), 'airsim_r1_store_tls');
  const cfg = { run: { tls: { enabled: true } }, services: [{ id: 'a' }, { id: 'b' }] };
  assert.deepEqual(tlsVolumesOf('r1', cfg), ['airsim_r1_a_tls', 'airsim_r1_b_tls']);
  assert.deepEqual(tlsVolumesOf('r1', { services: [{ id: 'a' }] }), []);
});

// ── Controller fakes (replicas.test.js) ───────────────────────────────────────

function setPath(obj, key, value) {
  const parts = key.split('.');
  let o = obj;
  for (const p of parts.slice(0, -1)) {
    if (!o[p] || typeof o[p] !== 'object') o[p] = {};
    o = o[p];
  }
  o[parts[parts.length - 1]] = value;
}

function fakeStore() {
  const runs = new Map();
  const services = new Map();
  const plans = new Map();
  return {
    _runs: runs,
    _services: services,
    _plans: plans,
    runs: {
      async create(doc) {
        const now = new Date();
        const d = { ...clone(doc), createdAt: now, updatedAt: now, statusHistory: [{ status: doc.status, at: now, reason: null }] };
        runs.set(d._id, d);
        return clone(d);
      },
      async get(id) {
        return clone(runs.get(id)) ?? null;
      },
      async list({ status } = {}) {
        let items = [...runs.values()];
        if (status) items = items.filter((r) => (Array.isArray(status) ? status.includes(r.status) : r.status === status));
        return { items: clone(items), nextCursor: null };
      },
      async update(id, patch) {
        const d = runs.get(id);
        if (!d) return null;
        for (const [k, v] of Object.entries(patch)) setPath(d, k, clone(v));
        d.updatedAt = new Date();
        return clone(d);
      },
      async setStatus(id, status, reason) {
        const d = runs.get(id);
        if (!d) return null;
        d.status = status;
        d.statusHistory.push({ status, at: new Date(), reason: reason ?? null });
        return clone(d);
      },
      async delete(id) {
        for (const k of [...services.keys()]) if (k.startsWith(`${id}:`)) services.delete(k);
        return runs.delete(id);
      },
    },
    services: {
      async upsert(runId, serviceId, patch = {}) {
        const key = `${runId}:${serviceId}`;
        const d = services.get(key) || { _id: key, runId, serviceId };
        for (const [k, v] of Object.entries(patch)) setPath(d, k, clone(v));
        services.set(key, d);
        return clone(d);
      },
      async get(runId, serviceId) {
        return clone(services.get(`${runId}:${serviceId}`)) ?? null;
      },
      async listByRun(runId) {
        return clone([...services.values()].filter((s) => s.runId === runId));
      },
      async setStatus(runId, serviceId, status, reason) {
        return this.upsert(runId, serviceId, { status, statusReason: reason ?? null });
      },
      async setTokenHash(runId, serviceId, tokenHash) {
        return this.upsert(runId, serviceId, { tokenHash });
      },
    },
    plans: {
      async save(plan) {
        const d = { ...clone(plan), _id: `${plan.runId}:${plan.serviceId}:${plan.revision}` };
        plans.set(d._id, d);
        return d;
      },
      async latest(runId, serviceId) {
        const list = [...plans.values()].filter((p) => p.runId === runId && p.serviceId === serviceId);
        return list.sort((a, b) => b.revision - a.revision)[0] ?? null;
      },
    },
  };
}

function fakeCatalog() {
  const fixtures = loadDesignerFixtures();
  const find = (ref) => {
    const key = String(ref).toLowerCase();
    const list = fixtures.filter((f) => f.protocolId === ref || f.name.toLowerCase() === key);
    if (!list.length) throw new HttpError(404, 'protocol-not-found', `Protocol "${ref}" not found`);
    return list;
  };
  const snap = (f) => ({
    protocolId: f.protocolId,
    name: f.name,
    type: f.type,
    version: f.version,
    description: f.description ?? '',
    spec: f.spec,
    versionDocId: `vd-${f.protocolId}-${f.version}`,
    specHash: `hash-${f.version}`,
  });
  return {
    async resolveProtocol(ref) {
      const f = find(ref)[0];
      return { _id: f.protocolId, name: f.name, type: f.type };
    },
    async releasedVersionStrings(protocolId) {
      return find(protocolId).map((f) => f.version).sort((a, b) => compareSemver(b, a));
    },
    async getVersion(ref, version) {
      const list = find(ref);
      let wanted = version;
      if (!version || version === 'latest') {
        wanted = list.map((f) => f.version).filter((v) => !parseSemver(v).pre.length).sort((a, b) => compareSemver(b, a))[0];
      }
      const f = list.find((x) => x.version === wanted);
      if (!f) throw new HttpError(404, 'version-not-found', `Version ${wanted} of "${ref}" not found`);
      return snap(f);
    },
  };
}

function imageInspect(id, labels = {}) {
  return { Id: id, Os: 'linux', Architecture: 'arm64', RepoTags: [], Config: { Labels: labels, Env: [] } };
}

const STORE_LABELS = {
  'io.aircode.sim.server.name': 'store-api',
  'io.aircode.sim.server.version': '3.6.0',
  'io.aircode.sim.protocols': JSON.stringify([{ name: 'Online Store API', version: '1.1.0' }]),
};
const WEB_LABELS = { 'io.aircode.sim.server.name': 'web', 'io.aircode.sim.server.version': '1.0.0' };

/**
 * Fake docker with named volumes (auto-created by `mounts`), the Docker event stream and a putFiles that follows
 * the engine: a read-only rootfs accepts an archive only when the extraction path is a mounted volume.
 */
function fakeDocker() {
  const calls = [];
  const containers = new Map();
  const networks = new Map();
  const volumes = new Map();
  const images = {
    'aircode/air-proxy:0.1.0': imageInspect('sha256:proxy'),
    'acme/store:1': imageInspect('sha256:store-v1', STORE_LABELS),
    'acme/web:1': imageInspect('sha256:web-v1', WEB_LABELS),
    'acme/ext:1': imageInspect('sha256:ext-v1', WEB_LABELS),
  };
  let seq = 0;
  const matches = (labels, filter) => {
    const [k, v] = filter.split('=');
    return labels && k in labels && (v === undefined || labels[k] === v);
  };
  const missing = (id) => new HttpError(502, 'docker-error', `(HTTP code 404) no such container - No such container: ${id}`, { engineStatus: 404 });
  const d = {
    calls,
    containers,
    networks,
    volumes,
    images,
    puts: [], // { name, role, path, state, files }
    byName: (name) => [...containers.values()].find((c) => c.name === name),
    async imageInspect(ref) {
      calls.push(['imageInspect', ref]);
      return images[ref] ? clone(images[ref]) : null;
    },
    async createNetwork(spec) {
      calls.push(['createNetwork', spec.name]);
      networks.set(spec.name, { ...spec, id: `net-${spec.name}` });
      return `net-${spec.name}`;
    },
    async removeNetwork(name) {
      calls.push(['removeNetwork', name]);
      networks.delete(name);
    },
    async removeVolume(name) {
      calls.push(['removeVolume', name]);
      if ([...containers.values()].some((c) => (c.spec.mounts || []).some((m) => m.source === name))) {
        throw new HttpError(502, 'docker-error', `volume ${name} is in use`, { engineStatus: 409 });
      }
      return volumes.delete(name);
    },
    async listByLabel(label) {
      return {
        containers: [...containers.values()]
          .filter((c) => matches(c.spec.labels, label))
          .map((c) => ({ Id: c.id, Names: [`/${c.name}`], Labels: c.spec.labels, State: c.state, Ports: [] })),
        networks: [...networks.values()]
          .filter((n) => matches(n.labels, label))
          .map((n) => ({ Id: n.id, Name: n.name, Labels: n.labels, IPAM: { Config: [{ Subnet: n.subnet }] } })),
        volumes: [...volumes.values()].filter((v) => matches(v.Labels, label)).map(clone),
      };
    },
    async createContainer(spec) {
      const id = `c${++seq}`;
      calls.push(['createContainer', spec.name, spec.labels['io.aircode.sim.role']]);
      for (const m of spec.mounts || []) {
        if ((m.type || 'volume') === 'volume' && !volumes.has(m.source)) volumes.set(m.source, { Name: m.source, Labels: { ...(m.labels || {}) } });
      }
      const nets = {};
      if (spec.network?.name) nets[spec.network.name] = { IPAddress: spec.network.ip, Aliases: spec.network.aliases || [] };
      containers.set(id, { id, name: spec.name, spec: clone(spec), state: 'created', networks: nets, files: [] });
      return id;
    },
    async connectNetwork(id, name, { ip, aliases } = {}) {
      calls.push(['connectNetwork', containers.get(id).name, name]);
      containers.get(id).networks[name] = { IPAddress: ip, Aliases: aliases || [] };
    },
    async putFiles(id, files, { path = '/' } = {}) {
      const c = containers.get(id);
      if (!c) throw missing(id);
      calls.push(['putFiles', c.name, path]);
      const mounted = (c.spec.mounts || []).some((m) => m.target === path);
      if (c.spec.readonlyRootfs && !mounted) {
        throw new HttpError(502, 'docker-error', '(HTTP code 400) client error, bad parameters - container rootfs is marked read-only', { engineStatus: 400 });
      }
      d.puts.push({ name: c.name, role: c.spec.labels['io.aircode.sim.role'], path, state: c.state, files: clone(files) });
      c.files.push(...files.map((f) => ({ ...f, dir: path })));
    },
    async start(id) {
      const c = containers.get(id);
      if (!c) throw missing(id);
      calls.push(['start', c.name]);
      c.state = 'running';
    },
    async stop(id) {
      const c = containers.get(id);
      calls.push(['stop', c?.name ?? id]);
      if (c) c.state = 'exited';
    },
    async remove(id) {
      calls.push(['remove', containers.get(id)?.name ?? id]);
      containers.delete(id);
    },
    async inspectContainer(id) {
      const c = containers.get(id);
      if (!c) throw missing(id);
      return {
        Id: c.id,
        Name: `/${c.name}`,
        RestartCount: 0,
        State: { Status: c.state, Running: c.state === 'running', Restarting: false, ExitCode: c.state === 'exited' ? 137 : 0 },
        HostConfig: { NetworkMode: c.spec.network?.name, PortBindings: {} },
        NetworkSettings: { Networks: clone(c.networks), Ports: {} },
      };
    },
    async logs() {
      return '';
    },
    subscriptions: [],
    async events(opts) {
      calls.push(['events', opts]);
      const stream = new PassThrough({ objectMode: true });
      d.subscriptions.push({ opts, stream });
      return stream;
    },
  };
  return d;
}

function fakeIngest(docker, store) {
  const ing = {
    revoked: [],
    sent: [],
    async issueToken(runId, serviceId) {
      await store.services.setTokenHash(runId, serviceId, `hash-${serviceId}`);
      return `tok-${serviceId}`;
    },
    async waitForProxyReady() {
      return true;
    },
    control: {
      connected: () => true,
      async send(runId, serviceId, command) {
        ing.sent.push({ runId, serviceId, command: clone(command) });
        return { ok: true };
      },
    },
    async revokeRun(runId) {
      ing.revoked.push(runId);
    },
  };
  return ing;
}

/** createRunTls spy: the real factory, recording every CA and its dispose() calls. */
function tlsSpy() {
  const made = [];
  const factory = (o) => {
    const t = createRunTls(o);
    const rec = { options: o, tls: t, certPem: t.ca.certPem, disposed: 0, issued: [] };
    made.push(rec);
    return {
      ca: t.ca,
      issue(names) {
        rec.issued.push(names);
        return t.issue(names);
      },
      dispose() {
        rec.disposed += 1;
        t.dispose();
      },
    };
  };
  return { made, factory };
}

function setup({ store = fakeStore() } = {}) {
  const docker = fakeDocker();
  const ingest = fakeIngest(docker, store);
  const spy = tlsSpy();
  const frames = [];
  const logLines = [];
  const logFn = (...a) => logLines.push(JSON.stringify(a));
  const ctx = {
    config: {
      proxyImage: 'aircode/air-proxy:0.1.0',
      exposeHost: '127.0.0.1',
      exposePortRange: [20000, 20010],
      ingestUrlForProxies: 'http://host.docker.internal:4310',
      subnetPool: '10.231.0.0/16',
      maxRuns: 10,
      allowedRegistries: [],
      registryAuth: {},
      dnsStub: false,
      serverPlatform: 'linux/arm64',
    },
    store,
    docker,
    ingest,
    hub: { publish(runId, type, data) { frames.push({ runId, type, data: clone(data) }); } },
    catalog: fakeCatalog(),
    images: { async markUsed() {} },
    log: { info: logFn, warn: logFn, error: logFn, debug: logFn },
    controllerOptions: {
      healthPollMs: 5, auditIntervalMs: 3600000, flushTimeoutMs: 100, proxyReadyTimeoutMs: 1000, dieVerifyMs: 20,
      createRunTls: spy.factory,
    },
  };
  const controller = createRunController(ctx);
  ctx.controller = controller;
  ctx.swap = createSwap(ctx);
  return { ctx, store, docker, ingest, frames, controller, spy, logLines };
}

/**
 * web (http 3000) and ext (egress.allow) call store (Online Store API on 8443, tls terminate, 2 replicas);
 * ledger is virtual. `tls: false` gives the same config without any TLS key.
 */
function tlsConfig({ tls = true } = {}) {
  const raw = {
    apiVersion: 'airsim/v1',
    name: 'tls',
    protocols: [{ ref: 'Online Store API', version: '2.0.0' }],
    ...(tls ? { run: { tls: { enabled: true } } } : {}),
    services: [
      { id: 'web', image: 'acme/web:1', serves: [{ protocol: 'http', port: 3000 }], env: { NODE_EXTRA_CA_CERTS: '/mine.pem', KEEP: '1' } },
      { id: 'ext', image: 'acme/ext:1', serves: [{ protocol: 'http', port: 3100 }], egress: { allow: ['api.example.com:443'] } },
      {
        id: 'store',
        image: 'acme/store:1',
        replicas: 2,
        serves: [{ protocol: 'Online Store API', port: 8443, ...(tls ? { tls: 'terminate' } : {}) }],
        files: [{ path: '/etc/store/app.yaml', content: 'mode: test\n' }],
      },
      { id: 'ledger', virtual: true, serves: [{ protocol: 'Wallet Ledger RPC', port: 9000 }] },
    ],
  };
  const r = parseConfig(raw);
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  return r.config;
}

async function startRun(env, config = tlsConfig()) {
  const { runId } = await env.controller.createRun(config, { name: 'tls', owner: { kind: 'user', id: 'u1', email: 'dev@example.com' } });
  const run = await env.controller.settled(runId);
  assert.equal(run.status, 'running', JSON.stringify(run.error));
  return runId;
}

const PEM_RE = /BEGIN (CERTIFICATE|RSA PRIVATE KEY|PRIVATE KEY)/;
const proxyName = (runId, svc) => `airsim_${runId}_${svc}_proxy`;
const tlsPutsOf = (env, name) => env.docker.puts.filter((p) => p.name === name && p.path === TLS_DIR);
const caPutsOf = (env, name) => env.docker.puts.filter((p) => p.name === name && p.files.some((f) => f.path === TARGET_CA_FILE));
const fileOf = (put, path) => put.files.find((f) => f.path === path);

// ── Controller ────────────────────────────────────────────────────────────────

test('start: one CA per run; proxies fronting a terminate service get the TLS volume, env and files before start', async () => {
  const env = setup();
  const runId = await startRun(env);
  assert.equal(env.spy.made.length, 1, 'one CA per run');
  const caPem = env.spy.made[0].certPem;
  assert.equal(env.spy.made[0].options.runId, runId);

  // Every service proxy fronts store (own ingress or egress 8443 terminate); the driver does not.
  for (const svc of ['store', 'web', 'ext', 'ledger']) {
    const c = env.docker.byName(proxyName(runId, svc));
    const vol = c.spec.mounts.find((m) => m.target === TLS_DIR);
    assert.deepEqual(vol, {
      type: 'volume',
      source: tlsVolumeName(runId, svc),
      target: TLS_DIR,
      labels: { 'io.aircode.sim.run': runId, 'io.aircode.sim.service': svc },
    }, svc);
    assert.ok(c.spec.mounts.some((m) => m.target === '/spool'), 'spool volume kept');
    assert.equal(c.spec.env.AIRSIM_TLS_DIR, TLS_DIR);
    assert.equal(c.spec.readonlyRootfs, true);
    const puts = tlsPutsOf(env, c.name);
    assert.equal(puts.length, 1, svc);
    assert.equal(puts[0].state, 'created', 'files put before start');
    assert.deepEqual(puts[0].files.map((f) => [f.path, f.mode, f.uid, f.gid]), [
      ['ca.pem', 0o644, 10001, 10001],
      ['store.pem', 0o644, 10001, 10001],
      ['store-key.pem', 0o600, 10001, 10001],
    ]);
    assert.equal(fileOf(puts[0], 'ca.pem').content, caPem);
    const leaf = new X509Certificate(fileOf(puts[0], 'store.pem').content);
    assert.equal(leaf.checkIssued(new X509Certificate(caPem)), true);
    assert.equal(leaf.subjectAltName, 'DNS:store, DNS:localhost, IP Address:127.0.0.1');
    assert.equal(leaf.checkPrivateKey(crypto.createPrivateKey(fileOf(puts[0], 'store-key.pem').content)), true);
    // No CA private key ever leaves the server: only the leaf key is in the volume.
    assert.equal(puts[0].files.filter((f) => /PRIVATE KEY/.test(f.content)).length, 1);
  }
  // The same leaf for every proxy (issued once per run).
  assert.deepEqual(env.spy.made[0].issued, [['store', 'localhost', '127.0.0.1']]);
  const driver = env.docker.byName(`airsim_${runId}_driver`);
  assert.equal(driver.spec.mounts.some((m) => m.target === TLS_DIR), false);
  assert.equal('AIRSIM_TLS_DIR' in driver.spec.env, false);
  assert.equal(tlsPutsOf(env, driver.name).length, 0);

  // Topology stored with the egress tls flags (plans copy them verbatim).
  const run = await env.store.runs.get(runId);
  const webTopo = run.topology.services.find((t) => t.serviceId === 'web');
  const e = webTopo.egress.find((x) => x.port === 8443);
  assert.equal(e.tls, 'terminate');
  assert.deepEqual(e.destinations.map((x) => [x.serviceId, x.tls]), [['store', 'terminate']]);
  assert.equal(webTopo.egress.find((x) => x.port === 3100).tls, undefined);
  const plan = await env.store.plans.latest(runId, 'web');
  assert.equal(plan.egress.find((x) => x.port === 8443).tls, 'terminate');
  await env.controller.stopRun(runId);
});

test('start: every Target (replicas included) gets /etc/airsim/ca.pem between create and start, plus the CA env', async () => {
  const env = setup();
  const runId = await startRun(env);
  const caPem = env.spy.made[0].certPem;
  const targets = [`airsim_${runId}_web`, `airsim_${runId}_ext`, `airsim_${runId}_store`, `airsim_${runId}_store-r1`];
  for (const name of targets) {
    const puts = caPutsOf(env, name);
    assert.equal(puts.length, 1, name);
    assert.equal(puts[0].path, '/');
    assert.equal(puts[0].state, 'created', `${name}: before start (Node reads NODE_EXTRA_CA_CERTS at start)`);
    assert.deepEqual(puts[0].files, [{ path: TARGET_CA_FILE, content: caPem, mode: 0o644 }]);
    const idx = env.docker.calls.findIndex((c) => c[0] === 'putFiles' && c[1] === name && c[2] === '/'
      && env.docker.puts.some((p) => p.name === name));
    assert.ok(idx < env.docker.calls.findIndex((c) => c[0] === 'start' && c[1] === name));
  }
  // Config files still go in (store), separately from the CA.
  assert.ok(env.docker.puts.some((p) => p.name === `airsim_${runId}_store-r1` && p.files.some((f) => f.path === '/etc/store/app.yaml')));
  // No Target gets proxy TLS files.
  for (const name of targets) assert.equal(tlsPutsOf(env, name).length, 0);

  const env3 = (name) => env.docker.byName(name).spec.env;
  assert.deepEqual(
    { a: env3(`airsim_${runId}_web`).NODE_EXTRA_CA_CERTS, b: env3(`airsim_${runId}_web`).AIRSIM_CA_FILE, c: env3(`airsim_${runId}_web`).SSL_CERT_FILE, keep: env3(`airsim_${runId}_web`).KEEP },
    { a: TARGET_CA_FILE, b: TARGET_CA_FILE, c: TARGET_CA_FILE, keep: '1' },
    'controller values win over config env',
  );
  assert.equal(env3(`airsim_${runId}_store-r1`).SSL_CERT_FILE, TARGET_CA_FILE);
  // egress.allow: SSL_CERT_FILE would replace the public trust store.
  assert.equal(env3(`airsim_${runId}_ext`).NODE_EXTRA_CA_CERTS, TARGET_CA_FILE);
  assert.equal(env3(`airsim_${runId}_ext`).AIRSIM_CA_FILE, TARGET_CA_FILE);
  assert.equal('SSL_CERT_FILE' in env3(`airsim_${runId}_ext`), false);
  await env.controller.stopRun(runId);
});

test('restartService and swap put the CA into the new Targets before start', async () => {
  const env = setup();
  const runId = await startRun(env);
  const caPem = env.spy.made[0].certPem;

  const mark = env.docker.puts.length;
  await env.controller.restartService(runId, 'store');
  const restarted = env.docker.puts.slice(mark).filter((p) => p.files.some((f) => f.path === TARGET_CA_FILE));
  assert.deepEqual(restarted.map((p) => [p.name, p.state]).sort(), [
    [`airsim_${runId}_store`, 'created'],
    [`airsim_${runId}_store-r1`, 'created'],
  ]);
  for (const p of restarted) assert.equal(fileOf(p, TARGET_CA_FILE).content, caPem);

  const mark2 = env.docker.puts.length;
  const { done } = await env.controller.swapService(runId, 'web', { image: 'acme/web:1' }, { actor: { kind: 'user', id: 'u1' } });
  assert.equal((await done).status, 'done');
  const swapped = env.docker.puts.slice(mark2).filter((p) => p.files.some((f) => f.path === TARGET_CA_FILE));
  assert.deepEqual(swapped.map((p) => [p.name, p.state]), [[`airsim_${runId}_web`, 'created']]);
  assert.equal(fileOf(swapped[0], TARGET_CA_FILE).content, caPem);
  assert.equal(env.docker.byName(`airsim_${runId}_web`).spec.env.NODE_EXTRA_CA_CERTS, TARGET_CA_FILE);
  assert.equal(env.spy.made.length, 1, 'no new CA');
  await env.controller.stopRun(runId);
});

test('stop disposes the CA and removes the TLS volumes; a failed start disposes it too', async () => {
  const env = setup();
  const runId = await startRun(env);
  assert.equal(env.spy.made[0].disposed, 0);
  const res = await env.controller.stopRun(runId);
  assert.equal(res.cleanup, 'done', JSON.stringify(res.leftovers));
  assert.equal(env.spy.made[0].disposed, 1);
  assert.equal(env.spy.made[0].tls.ca.certPem, null);
  for (const svc of ['store', 'web', 'ext', 'ledger']) {
    assert.ok(env.docker.calls.some((c) => c[0] === 'removeVolume' && c[1] === tlsVolumeName(runId, svc)), svc);
    assert.equal(env.docker.volumes.has(tlsVolumeName(runId, svc)), false);
  }

  // A failing start (a Target that cannot be started) disposes the CA as well.
  const env2 = setup();
  const realStart = env2.docker.start;
  env2.docker.start = async (id) => {
    const c = env2.docker.containers.get(id);
    if (c?.name.endsWith('_web')) throw new HttpError(502, 'docker-error', 'boom', { engineStatus: 500 });
    return realStart(id);
  };
  const { runId: r2 } = await env2.controller.createRun(tlsConfig(), { name: 'tls' });
  const run2 = await env2.controller.settled(r2);
  assert.equal(run2.status, 'failed');
  assert.equal(env2.spy.made.length, 1);
  assert.equal(env2.spy.made[0].disposed, 1);
  assert.equal(env2.docker.volumes.size, 0, 'TLS and spool volumes removed');
});

test('after a server restart the CA is gone: swaps and restarts answer 409 tls-ca-unavailable and change nothing', async () => {
  const env = setup();
  const runId = await startRun(env);
  env.controller.close();

  const ctx2 = { ...env.ctx, controller: null };
  const controller2 = createRunController(ctx2);
  ctx2.controller = controller2;
  ctx2.swap = createSwap(ctx2);
  const report = await controller2.reconcile();
  assert.deepEqual(report.adopted, [runId]);

  const before = { run: await env.store.runs.get(runId), web: await env.store.services.get(runId, 'web') };
  const mark = env.docker.calls.length;
  const framesBefore = env.frames.length;
  const is409 = (err) => {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 409);
    assert.equal(err.code, 'tls-ca-unavailable');
    return true;
  };
  await assert.rejects(ctx2.swap.swap(runId, 'web', { image: 'acme/web:1' }, { actor: { kind: 'user', id: 'u1' } }), is409);
  await assert.rejects(controller2.restartService(runId, 'web'), is409);
  await assert.rejects(controller2.restartService(runId, 'store'), is409);
  const changing = env.docker.calls.slice(mark).filter((c) => !['imageInspect', 'events'].includes(c[0]));
  assert.deepEqual(changing, [], 'no container created, removed or started');
  assert.equal(env.frames.length, framesBefore);
  assert.deepEqual(await env.store.runs.get(runId), before.run);
  assert.deepEqual(await env.store.services.get(runId, 'web'), before.web);
  // The service locks were released and the running Targets keep their files.
  assert.equal(caPutsOf(env, `airsim_${runId}_web`).length, 1);
  // A swap to virtual creates no Target and needs no CA.
  const { done } = await ctx2.swap.swap(runId, 'web', { virtual: true }, { actor: { kind: 'user', id: 'u1' } });
  assert.equal((await done).status, 'done');
  const res = await controller2.stopRun(runId);
  assert.equal(res.cleanup, 'done');
  for (const svc of ['store', 'web']) assert.equal(env.docker.volumes.has(tlsVolumeName(runId, svc)), false);
});

test('runs without run.tls.enabled are unchanged: no CA, no TLS volume, no CA file, no TLS env, M3 egress', async () => {
  const env = setup();
  const runId = await startRun(env, tlsConfig({ tls: false }));
  assert.equal(env.spy.made.length, 0);
  for (const c of env.docker.containers.values()) {
    assert.equal((c.spec.mounts || []).some((m) => m.target === TLS_DIR), false, c.name);
    for (const k of ['AIRSIM_TLS_DIR', 'AIRSIM_CA_FILE', 'SSL_CERT_FILE']) assert.equal(k in c.spec.env, false, `${c.name} ${k}`);
  }
  assert.equal(env.docker.byName(`airsim_${runId}_web`).spec.env.NODE_EXTRA_CA_CERTS, '/mine.pem', 'config env untouched');
  assert.equal(env.docker.puts.filter((p) => p.path === TLS_DIR || p.files.some((f) => f.path === TARGET_CA_FILE)).length, 0);
  const run = await env.store.runs.get(runId);
  for (const t of run.topology.services) {
    for (const e of t.egress) {
      assert.equal('tls' in e, false);
      for (const dst of e.destinations) assert.equal('tls' in dst, false);
    }
  }
  // Restart and swap work as before (no CA needed).
  await env.controller.restartService(runId, 'web');
  const { done } = await env.controller.swapService(runId, 'web', { image: 'acme/web:1' });
  assert.equal((await done).status, 'done');
  await env.controller.stopRun(runId);
  assert.equal(env.docker.calls.some((c) => c[0] === 'removeVolume' && /_tls$/.test(c[1])), false);
});

// ── MongoDB: the CA never reaches the database ────────────────────────────────

describe('Run CA never written to MongoDB (test MongoDB)', () => {
  const uri = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27018';
  const dbName = `airsim_test_${crypto.randomBytes(5).toString('hex')}`;
  let client;
  let db;
  before(async () => {
    client = await MongoClient.connect(uri);
    db = client.db(dbName);
  });
  after(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  test('run, plans, services and events docs (and every other collection) hold no certificate or key', async () => {
    const store = createStore(db);
    await store.ensureIndexes();
    const env = setup({ store });
    const runId = await startRun(env);
    await env.controller.restartService(runId, 'web');
    const { done } = await env.controller.swapService(runId, 'web', { image: 'acme/web:1' });
    assert.equal((await done).status, 'done');
    // An event like the proxy would ingest for this run (the scan covers the events collection with content).
    await db.collection('events').insertOne({ runId, serviceId: 'web', kind: 'http', ts: new Date(), tls: { sni: 'store', version: 'TLSv1.3', mode: 'terminate' } });

    const scan = async () => {
      const caPem = env.spy.made[0].certPem;
      const caBody = caPem.split('\n').slice(1, 3).join(''); // a base64 chunk of the CA certificate
      const leafPut = env.docker.puts.find((p) => p.path === TLS_DIR);
      const keyBody = fileOf(leafPut, 'store-key.pem').content.split('\n')[1];
      const leafBody = fileOf(leafPut, 'store.pem').content.split('\n')[1];
      const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
      for (const required of ['runs', 'plans', 'services', 'events']) assert.ok(names.includes(required), required);
      let docs = 0;
      for (const name of names) {
        if (name.startsWith('system.')) continue;
        for (const doc of await db.collection(name).find({}).toArray()) {
          docs += 1;
          const text = JSON.stringify(doc);
          assert.doesNotMatch(text, PEM_RE, `${name} ${doc._id}`);
          for (const body of [caBody, keyBody, leafBody]) assert.equal(text.includes(body), false, `${name} ${doc._id}`);
        }
      }
      assert.ok(docs > 5);
      for (const line of env.logLines) assert.doesNotMatch(line, PEM_RE, 'logs');
    };
    await scan();
    const run = await store.runs.get(runId);
    assert.equal(run.status, 'running');
    assert.equal(run.config.run.tls.enabled, true);
    await env.controller.stopRun(runId);
    await scan();
    assert.equal(env.spy.made[0].disposed, 1);
  });
});
