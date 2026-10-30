#!/usr/bin/env node
// Spike §K(2): node-forge Run CA + leaf certificates, TLS termination inside the proxy image (files under
// /run/airsim/tls, SNI -> cert), Node Targets trusting the CA via NODE_EXTRA_CA_CERTS through a peer alias.
//
//   node tls.mjs                host orchestrator (needs node-forge from the root node_modules)
//   node tls.mjs server ...     (in the proxy image) TLS-terminating listener
//   node tls.mjs client ...     (in node:22-alpine) https checks, one JSON line per check
//   node tls.mjs client-late .. (in node:22-alpine) waits for /etc/airsim/ca.pem, then runs the checks
//
// Every resource is labelled io.aircode.sim.spike=m4 and named airsim-spike4-tls-*; only those are removed.
import { execFileSync, spawnSync } from 'node:child_process';
import { X509Certificate, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TLS_DIR = '/run/airsim/tls';

// ---------------------------------------------------------------------------------------------------------------
// container role: TLS terminate listener (what the proxy egress / expose listener would do)
// ---------------------------------------------------------------------------------------------------------------
async function roleServer(host, port, ...serviceIds) {
  const read = (f) => fs.readFileSync(path.join(TLS_DIR, f));
  const probe = {};
  for (const f of fs.readdirSync(TLS_DIR)) {
    try { fs.readFileSync(path.join(TLS_DIR, f)); probe[f] = 'readable'; } catch (err) { probe[f] = err.code; }
  }
  console.log(`FILES ${JSON.stringify(probe)} uid=${process.getuid()}`);
  const ctxs = new Map();
  for (const id of serviceIds) {
    ctxs.set(id, tls.createSecureContext({ cert: read(`${id}.pem`), key: read(`${id}-key.pem`) }));
  }
  const first = serviceIds[0];
  const server = https.createServer({
    cert: read(`${first}.pem`),
    key: read(`${first}-key.pem`),
    SNICallback: (name, cb) => cb(null, ctxs.get(name) || ctxs.get(first)),
  }, (req, res) => {
    const s = req.socket;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ terminated: true, sni: s.servername || null, version: s.getProtocol(), path: req.url }));
  });
  server.on('secureConnection', (s) => console.log(`SECURE sni=${s.servername || '-'} version=${s.getProtocol()} from=${s.remoteAddress}`));
  server.on('connection', (raw) => { raw.spikeFrom = raw.remoteAddress; });
  server.on('tlsClientError', (err, s) => console.log(`TLSERR code=${err.code || '-'} reason=${err.reason || err.message} `
    + `from=${s?.remoteAddress || s?._parent?.spikeFrom || s?._parent?.remoteAddress || '?'}`));
  await new Promise((resolve) => server.listen({ host, port: Number(port) }, resolve));
  console.log(`READY tls ${host}:${port} certs=${serviceIds.join(',')} uid=${process.getuid()}`);
}

// ---------------------------------------------------------------------------------------------------------------
// container role: client checks
// ---------------------------------------------------------------------------------------------------------------
function get(url) {
  return new Promise((resolve) => {
    const req = https.get(url, { timeout: 6000 }, (res) => {
      const authorized = res.socket?.authorized;
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        let j = {};
        try { j = JSON.parse(text); } catch { /* ignore */ }
        resolve({ ok: true, status: res.statusCode, authorized, ...j });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
    req.on('error', (err) => resolve({ ok: false, code: err.code || err.message }));
  });
}

async function roleClient(...pairs) {
  // pairs: "<id>=<url>" ; special url "openssl:<url>" re-runs the request in `node --use-openssl-ca`.
  for (const pair of pairs) {
    const i = pair.indexOf('=');
    const id = pair.slice(0, i);
    let url = pair.slice(i + 1);
    let r;
    if (url.startsWith('openssl:')) {
      url = url.slice('openssl:'.length);
      const child = spawnSync(process.execPath, ['--use-openssl-ca', fileURLToPath(import.meta.url), 'client', `${id}=${url}`],
        { encoding: 'utf8', timeout: 15000 });
      const line = (child.stdout || '').split('\n').find((l) => l.startsWith('{'));
      r = line ? JSON.parse(line).r : { ok: false, code: `child failed ${child.stderr}` };
    } else {
      r = await get(url);
    }
    console.log(JSON.stringify({ id, url, r }));
  }
}

async function roleClientLate(...pairs) {
  const until = Date.now() + 20000;
  while (!fs.existsSync('/etc/airsim/ca.pem') && Date.now() < until) await sleep(200);
  console.log(`LATE ca.pem present=${fs.existsSync('/etc/airsim/ca.pem')}`);
  await roleClient(...pairs);
}

// ---------------------------------------------------------------------------------------------------------------
// host: node-forge Run CA (the shape of server/tls/index.js createRunTls, §S6)
// ---------------------------------------------------------------------------------------------------------------
async function createRunTls() {
  const { default: forge } = await import('node-forge');
  const { pki, md } = forge;
  const serial = () => {
    const b = randomBytes(16);
    b[0] &= 0x7f; // positive INTEGER
    return b.toString('hex');
  };
  const now = Date.now();
  const caKeys = pki.rsa.generateKeyPair({ bits: 2048 });
  const ca = pki.createCertificate();
  ca.publicKey = caKeys.publicKey;
  ca.serialNumber = serial();
  ca.validity.notBefore = new Date(now - 60_000);
  ca.validity.notAfter = new Date(now + 2 * 24 * 3600_000);
  const caSubject = [{ name: 'commonName', value: 'airsim Run CA spike-m4' }, { name: 'organizationName', value: 'air-simulator' }];
  ca.setSubject(caSubject);
  ca.setIssuer(caSubject);
  ca.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  ca.sign(caKeys.privateKey, md.sha256.create());
  const caPem = pki.certificateToPem(ca);
  return {
    ca: { certPem: caPem },
    issue(names) {
      const keys = pki.rsa.generateKeyPair({ bits: 2048 });
      const cert = pki.createCertificate();
      cert.publicKey = keys.publicKey;
      cert.serialNumber = serial();
      cert.validity.notBefore = new Date(now - 60_000);
      cert.validity.notAfter = new Date(now + 2 * 24 * 3600_000);
      cert.setSubject([{ name: 'commonName', value: names[0] }]);
      cert.setIssuer(caSubject);
      cert.setExtensions([
        { name: 'basicConstraints', cA: false },
        { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
        { name: 'extKeyUsage', serverAuth: true },
        { name: 'subjectAltName', altNames: names.map((value) => ({ type: 2, value })) },
        { name: 'authorityKeyIdentifier', keyIdentifier: ca.generateSubjectKeyIdentifier().getBytes() },
      ]);
      cert.sign(caKeys.privateKey, md.sha256.create());
      return { certPem: pki.certificateToPem(cert), keyPem: pki.privateKeyToPem(keys.privateKey) };
    },
    dispose() { /* in-memory only */ },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// host orchestrator
// ---------------------------------------------------------------------------------------------------------------
const LABEL = 'io.aircode.sim.spike=m4';
const P = 'airsim-spike4-tls';
const PROXY_IMAGE = process.env.SPIKE_PROXY_IMAGE || 'aircode/air-proxy:0.1.0';
const NODE_IMAGE = process.env.SPIKE_NODE_IMAGE || 'node:22-alpine';
const NET = { name: `${P}-net`, subnet: '10.247.4.64/26', proxy: '10.247.4.74', t1: '10.247.4.80', t2: '10.247.4.81', t3: '10.247.4.82' };
const VOL = `${P}-vol`;
const HARDEN = ['--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true'];

function docker(args, { allowFail = false, input } = {}) {
  try {
    return execFileSync('docker', args, { encoding: input ? undefined : 'utf8', stdio: ['pipe', 'pipe', 'pipe'], input, timeout: 120000 })
      .toString().trim();
  } catch (err) {
    if (allowFail) return `ERR ${(err.stderr || err.message || '').toString().trim()}`;
    throw new Error(`docker ${args.join(' ')}: ${(err.stderr || err.message).toString().trim()}`);
  }
}

function cleanup() {
  const ids = docker(['ps', '-aq', '--filter', `label=${LABEL}`, '--filter', `name=${P}`], { allowFail: true });
  if (ids && !ids.startsWith('ERR')) docker(['rm', '-f', ...ids.split(/\s+/)], { allowFail: true });
  const nets = docker(['network', 'ls', '-q', '--filter', `label=${LABEL}`, '--filter', `name=${P}`], { allowFail: true });
  if (nets && !nets.startsWith('ERR')) docker(['network', 'rm', ...nets.split(/\s+/)], { allowFail: true });
  const vols = docker(['volume', 'ls', '-q', '--filter', `label=${LABEL}`, '--filter', `name=${P}`], { allowFail: true });
  if (vols && !vols.startsWith('ERR')) docker(['volume', 'rm', ...vols.split(/\s+/)], { allowFail: true });
}

async function waitLog(name, re, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const logs = docker(['logs', name], { allowFail: true });
    const m = logs.match(re);
    if (m) return { match: m[0], logs };
    const state = docker(['inspect', '-f', '{{.State.Status}}', name], { allowFail: true });
    if (state === 'exited') throw new Error(`${name} exited: ${logs.slice(-500)}`);
    await sleep(250);
  }
  throw new Error(`${name}: ${re} not seen`);
}

async function host() {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  // The real controller uses putFiles(id, buildTar(files)) == PUT /containers/{id}/archive?path=/ ; `docker cp -` is
  // the same API call with a tar stream on stdin.
  const { buildTar } = await import(path.join(dir, '../../packages/protocol-server/server/runs/docker.js'));
  const putFiles = (name, files, at = '/') => docker(['cp', '-', `${name}:${at}`], { input: buildTar(files), allowFail: true });

  const DESC = {
    T1: 'node-forge Run CA (RSA 2048, 2 days) + leaf (SAN DNS) generated; Node X509Certificate accepts the chain',
    T2: 'putFiles into the proxy (readonlyRootfs) at /run/airsim/tls is REFUSED by the engine',
    T3: 'named volume at /run/airsim/tls on the read-only proxy: putArchive works only with archive path = mount point',
    T4: 'key files: tar uid/gid 10001 mode 0600 readable by the proxy user; uid 0 mode 0600 is NOT',
    T5: 'putFiles etc/airsim/ca.pem into a created Target creates the missing /etc/airsim directory',
    T6: 'Target (NODE_EXTRA_CA_CERTS) -> https://store-api:8443 via peer alias: verified, SNI store-api',
    T7: 'same listener picks the billing cert by SNI (https://billing:8443 verified)',
    T8: 'alias not in SAN (https://other-name:8443) is rejected by the client (ERR_TLS_CERT_ALTNAME_INVALID)',
    T9: 'access by IP (no SNI) gets the default cert and fails host verification',
    T10: 'Target WITHOUT NODE_EXTRA_CA_CERTS (only SSL_CERT_FILE) rejects the cert: Node ignores SSL_CERT_FILE',
    T11: 'node --use-openssl-ca honours SSL_CERT_FILE (replaces the public trust store)',
    T12: 'proxy-side view of a client that rejects the cert: tlsClientError ECONNRESET "socket hang up" (no alert reason)',
    T13: 'plain HTTP to the TLS port -> tlsClientError on the proxy (basis of tls-handshake-failed)',
    T14: 'ca.pem put AFTER the Target process started: NODE_EXTRA_CA_CERTS is not re-read (verification fails)',
  };
  const EXPECTED = Object.keys(DESC);
  const results = new Map();
  const report = (id, ok, evidence) => {
    if (results.has(id)) return;
    results.set(id, ok);
    console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${DESC[id]} :: ${String(evidence).replace(/\s+/g, ' ').slice(0, 300)}`);
  };
  const runClient = (raw) => {
    const map = {};
    for (const line of raw.split('\n')) {
      if (!line.startsWith('{')) continue;
      try { const j = JSON.parse(line); map[j.id] = j.r; } catch { /* ignore */ }
    }
    return map;
  };

  cleanup();
  try {
    // T1
    const t0 = Date.now();
    const runTls = await createRunTls();
    const leafApi = runTls.issue(['store-api']);
    const leafBilling = runTls.issue(['billing']);
    const ms = Date.now() - t0;
    {
      const ca = new X509Certificate(runTls.ca.certPem);
      const leaf = new X509Certificate(leafApi.certPem);
      const days = (Date.parse(ca.validTo) - Date.parse(ca.validFrom)) / 86400000;
      const ok = ca.ca && !leaf.ca && leaf.checkIssued(ca) && leaf.verify(ca.publicKey) && leaf.checkHost('store-api') === 'store-api'
        && !leaf.checkHost('other-name');
      report('T1', ok, `CA+2 leaves in ${ms} ms; ca.ca=${ca.ca} validity=${days.toFixed(2)}d leaf SAN="${leaf.subjectAltName}" `
        + `checkIssued=${leaf.checkIssued(ca)} keyPem=${leafApi.keyPem.split('\n')[0]}`);
    }
    const tlsFiles = (uid, keyMode) => [
      { path: `${TLS_DIR}/ca.pem`, content: runTls.ca.certPem, mode: 0o644, uid, gid: uid },
      { path: `${TLS_DIR}/store-api.pem`, content: leafApi.certPem, mode: 0o644, uid, gid: uid },
      { path: `${TLS_DIR}/store-api-key.pem`, content: leafApi.keyPem, mode: keyMode, uid, gid: uid },
      { path: `${TLS_DIR}/billing.pem`, content: leafBilling.certPem, mode: 0o644, uid, gid: uid },
      { path: `${TLS_DIR}/billing-key.pem`, content: leafBilling.keyPem, mode: keyMode, uid, gid: uid },
    ];

    docker(['network', 'create', '--label', LABEL, '--internal', '--subnet', NET.subnet, NET.name]);
    const mount = ['-v', `${dir}:/spike:ro`];

    // T2: read-only rootfs proxy without a volume
    docker(['create', '--name', `${P}-ro`, '--label', LABEL, '--network', NET.name, ...HARDEN, '--entrypoint', 'sleep', PROXY_IMAGE, '60']);
    const ro = putFiles(`${P}-ro`, tlsFiles(10001, 0o600));
    report('T2', /read-only/i.test(ro), ro || '(accepted)');

    // T3/T4: named volume at /run/airsim/tls; keys for the proxy uid, plus one root-owned 0600 key as a control
    docker(['volume', 'create', '--label', LABEL, VOL]);
    docker(['create', '--name', `${P}-proxy`, '--label', LABEL, '--network', NET.name, '--ip', NET.proxy,
      '--network-alias', 'store-api', '--network-alias', 'billing', '--network-alias', 'other-name', ...HARDEN, ...mount,
      '--mount', `type=volume,src=${VOL},dst=${TLS_DIR}`,
      '--entrypoint', 'node', PROXY_IMAGE, '/spike/tls.mjs', 'server', '0.0.0.0', '8443', 'store-api', 'billing']);
    const keyFiles = [
      ...tlsFiles(10001, 0o600),
      { path: `${TLS_DIR}/root-owned-key.pem`, content: leafApi.keyPem, mode: 0o600, uid: 0, gid: 0 },
    ];
    // putFiles as implemented today (archive path '/', entries run/airsim/tls/...) vs archive path = the mount point.
    const putRoot = putFiles(`${P}-proxy`, keyFiles);
    const put = putFiles(`${P}-proxy`, keyFiles.map((f) => ({ ...f, path: path.basename(f.path) })), TLS_DIR);
    report('T3', putRoot.startsWith('ERR') && !put.startsWith('ERR'),
      `archive path "/" -> ${putRoot || 'accepted'}; archive path "${TLS_DIR}" (entries ca.pem, ...) -> ${put || 'accepted'}`);
    docker(['start', `${P}-proxy`]);
    let files = {};
    try {
      const { match } = await waitLog(`${P}-proxy`, /FILES .*/);
      files = JSON.parse(match.slice(6, match.lastIndexOf('}') + 1));
      await waitLog(`${P}-proxy`, /READY.*/);
    } catch (err) {
      report('T4', false, err.message);
    }
    report('T4', files['store-api-key.pem'] === 'readable' && files['root-owned-key.pem'] === 'EACCES',
      `store-api-key.pem(10001,0600)=${files['store-api-key.pem']} root-owned-key.pem(0,0600)=${files['root-owned-key.pem']}`);

    // T5-T9: trusting Target (create -> putFiles ca.pem -> start), env as §S6
    const caFile = [{ path: '/etc/airsim/ca.pem', content: runTls.ca.certPem, mode: 0o644 }];
    docker(['create', '--name', `${P}-t1`, '--label', LABEL, '--network', NET.name, '--ip', NET.t1, ...mount,
      '-e', 'NODE_EXTRA_CA_CERTS=/etc/airsim/ca.pem', '-e', 'AIRSIM_CA_FILE=/etc/airsim/ca.pem',
      NODE_IMAGE, 'node', '/spike/tls.mjs', 'client',
      'T6=https://store-api:8443/a', 'T7=https://billing:8443/b', 'T8=https://other-name:8443/c', `T9=https://${NET.proxy}:8443/d`]);
    const putT = putFiles(`${P}-t1`, caFile);
    report('T5', !putT.startsWith('ERR'), putT || 'etc/airsim/ca.pem extracted into a created node:22-alpine container');
    const r1 = runClient(docker(['start', '-a', `${P}-t1`], { allowFail: true }));
    const ev = (r) => (r ? JSON.stringify(r) : 'no result');
    report('T6', r1.T6?.ok && r1.T6.status === 200 && r1.T6.sni === 'store-api', ev(r1.T6));
    report('T7', r1.T7?.ok && r1.T7.sni === 'billing', ev(r1.T7));
    report('T8', r1.T8 && !r1.T8.ok && r1.T8.code === 'ERR_TLS_CERT_ALTNAME_INVALID', ev(r1.T8));
    report('T9', r1.T9 && !r1.T9.ok && r1.T9.code === 'ERR_TLS_CERT_ALTNAME_INVALID', ev(r1.T9));

    // T10-T12: Target with SSL_CERT_FILE only
    const before = docker(['logs', `${P}-proxy`], { allowFail: true }).split('\n').length;
    docker(['create', '--name', `${P}-t2`, '--label', LABEL, '--network', NET.name, '--ip', NET.t2, ...mount,
      '-e', 'SSL_CERT_FILE=/etc/airsim/ca.pem', NODE_IMAGE, 'node', '/spike/tls.mjs', 'client',
      'T10=https://store-api:8443/e', 'T11=openssl:https://store-api:8443/f']);
    putFiles(`${P}-t2`, caFile);
    const r2 = runClient(docker(['start', '-a', `${P}-t2`], { allowFail: true }));
    report('T10', r2.T10 && !r2.T10.ok && /SELF_SIGNED|UNABLE_TO|CERT/.test(r2.T10.code), ev(r2.T10));
    report('T11', r2.T11?.ok && r2.T11.status === 200, ev(r2.T11));
    await sleep(500);
    const afterT2 = docker(['logs', `${P}-proxy`], { allowFail: true }).split('\n').slice(before);
    const fromT2 = afterT2.filter((l) => l.includes(`from=${NET.t2}`));
    report('T12', fromT2.some((l) => /^TLSERR code=ECONNRESET/.test(l)),
      `proxy log lines for the untrusting client: ${fromT2.join(' | ') || '(none)'}`);

    // T13: plain HTTP to the TLS port
    docker(['run', '--rm', '--name', `${P}-plain`, '--label', LABEL, '--network', NET.name, NODE_IMAGE, 'node', '-e',
      "fetch('http://store-api:8443/').then(r=>console.log(r.status)).catch(e=>console.log(e.cause?.code||e.message))"], { allowFail: true });
    await sleep(500);
    const errLines = docker(['logs', `${P}-proxy`], { allowFail: true }).split('\n').filter((l) => l.startsWith('TLSERR'));
    report('T13', errLines.length > 0, errLines.join(' | ') || 'no tlsClientError logged');

    // T14: ca.pem arrives after the Target process started
    docker(['create', '--name', `${P}-t3`, '--label', LABEL, '--network', NET.name, '--ip', NET.t3, ...mount,
      '-e', 'NODE_EXTRA_CA_CERTS=/etc/airsim/ca.pem', NODE_IMAGE, 'node', '/spike/tls.mjs', 'client-late', 'T14=https://store-api:8443/g']);
    docker(['start', `${P}-t3`]);
    await sleep(1500);
    putFiles(`${P}-t3`, caFile);
    docker(['wait', `${P}-t3`], { allowFail: true });
    const logs3 = docker(['logs', `${P}-t3`], { allowFail: true });
    const r3 = runClient(logs3);
    const warn = (logs3.match(/Warning: Ignoring extra certs[^\n]*/) || [''])[0];
    report('T14', r3.T14 && !r3.T14.ok, `${ev(r3.T14)} ${warn}`);
    runTls.dispose();
  } catch (err) {
    console.log(`setup error: ${err.message}`);
  } finally {
    for (const id of EXPECTED) if (!results.has(id)) report(id, false, 'no result (setup failed)');
    if (process.env.SPIKE_KEEP !== '1') cleanup();
  }
  return EXPECTED.every((id) => results.has(id)) ? 0 : 1;
}

const [role, ...args] = process.argv.slice(2);
if (role === 'server') await roleServer(...args);
else if (role === 'client') await roleClient(...args);
else if (role === 'client-late') await roleClientLate(...args);
else process.exitCode = await host();
