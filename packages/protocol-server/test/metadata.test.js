import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readImageMetadata, resolveSupportedVersion } from '../server/metadata/index.js';

const inspect = (labels, env) => ({
  Id: 'sha256:abc',
  Os: 'linux',
  Architecture: 'amd64',
  RepoTags: ['acme/shop:1'],
  Config: { Labels: labels, Env: env },
});
const NAME = 'io.aircode.sim.server.name';
const VER = 'io.aircode.sim.server.version';
const PROTO = 'io.aircode.sim.protocols';
const released = ['1.0.0', '1.1.0', '2.0.0-rc.1'];

test('labels only resolved by compat', () => {
  const md = readImageMetadata(inspect({ [NAME]: 'shop', [VER]: 'v3.2.0' }));
  assert.equal(md.releaseVersion, '3.2.0');
  assert.equal(md.platform, 'linux/amd64');
  assert.equal(md.sources.serverName, 'label');
  assert.deepEqual(md.protocols, []);
  const compat = [
    { serverName: 'shop', protocol: 'Shop API', range: '>=3.0.0', supportedVersion: '1.0.0' },
    { serverName: 'shop', protocol: 'shop api', range: '>=3.1.0 <4', supportedVersion: '1.1.0' },
  ];
  const r = resolveSupportedVersion({ serve: { protocol: 'Shop API' }, metadata: md, compat, released });
  assert.equal(r.version, '1.1.0');
  assert.equal(r.resolvedBy, 'compat:1');
});

test('unknown when no compat rule matches', () => {
  const md = readImageMetadata(inspect({ [NAME]: 'shop', [VER]: '9.0.0' }));
  assert.throws(() => resolveSupportedVersion({ serve: { protocol: 'x' }, metadata: md, compat: [], released }), { code: 'supported-version-unknown' });
});

test('labels with protocols and extraFeatures', () => {
  const md = readImageMetadata(
    inspect({ [NAME]: 'shop', [VER]: '1.0.0', [PROTO]: JSON.stringify([{ name: 'shop api', version: 'v1.1.0', extraFeatures: ['a'] }]) }),
  );
  const r = resolveSupportedVersion({ serve: { protocol: 'Shop API' }, metadata: md, released });
  assert.equal(r.version, '1.1.0');
  assert.equal(r.resolvedBy, 'metadata');
  assert.deepEqual(r.declared.extraFeatures, ['a']);
  assert.equal(r.declared.source, 'label');
});

test('declaration conflict', () => {
  const md = readImageMetadata(inspect({ [NAME]: 's', [VER]: '1.0.0' }));
  assert.throws(
    () => resolveSupportedVersion({ serve: { protocol: 'p', supportedVersion: '1.0.0', extraFeatures: ['a'], pendingFeatures: ['b'] }, metadata: md, released }),
    { code: 'declaration-conflict' },
  );
});

test('env fallback', () => {
  const md = readImageMetadata(
    inspect({}, ['AIR_SERVER_NAME=shop', 'AIR_SERVER_VERSION=2.0.0', 'AIR_PROTOCOLS=[{"name":"P","version":"1.0.0"}]']),
  );
  assert.equal(md.sources.serverName, 'env');
  assert.equal(md.protocols[0].version, '1.0.0');
});

test('OCI fallback rejected without both title and semver version', () => {
  assert.throws(() => readImageMetadata(inspect({ 'org.opencontainers.image.version': '22.04' })), { code: 'metadata-missing', status: 422 });
  assert.throws(() => readImageMetadata(inspect({ 'org.opencontainers.image.title': 'mongo', 'org.opencontainers.image.version': '22.04' })), { code: 'metadata-missing' });
  const md = readImageMetadata(inspect({ 'org.opencontainers.image.title': 'mongo', 'org.opencontainers.image.version': '7.0.1' }));
  assert.equal(md.sources.serverName, 'label-oci');
  assert.equal(md.unverified, true);
});

test('invalid protocols label', () => {
  assert.throws(() => readImageMetadata(inspect({ [NAME]: 's', [VER]: '1.0.0', [PROTO]: '{bad' })), { code: 'metadata-invalid' });
});

test('metadataOverride wins', () => {
  const md = readImageMetadata(inspect({ [NAME]: 'x', [VER]: '1.0.0' }), {
    metadataOverride: true,
    override: { serverName: 'custom', releaseVersion: 'v5.0.0', protocols: [{ name: 'P', version: '1.0.0' }] },
  });
  assert.equal(md.serverName, 'custom');
  assert.equal(md.sources.serverName, 'config');
  assert.equal(md.unverified, true);
});

test('floor version with warning, and unreleased error', () => {
  const md = readImageMetadata(inspect({ [NAME]: 's', [VER]: '1.0.0', [PROTO]: JSON.stringify([{ name: 'P', version: '1.5.0' }]) }));
  const r = resolveSupportedVersion({ serve: { protocol: 'P' }, metadata: md, released });
  assert.equal(r.version, '1.1.0');
  assert.equal(r.floorOf, '1.5.0');
  assert.deepEqual(r.warnings, ['floor-version']);
  assert.throws(() => resolveSupportedVersion({ serve: { protocol: 'P', supportedVersion: '0.5.0' }, metadata: md, released }), { code: 'supported-version-unreleased' });
});

test('prerelease range', () => {
  const md = readImageMetadata(inspect({ [NAME]: 's', [VER]: '2.0.0-rc.2' }));
  const compat = [{ serverName: 's', protocol: 'P', range: '>=2.0.0-rc.1 <2.0.0', supportedVersion: '2.0.0-rc.1' }];
  const r = resolveSupportedVersion({ serve: { protocol: 'P' }, metadata: md, compat, released });
  assert.equal(r.version, '2.0.0-rc.1');
  assert.equal(r.resolvedBy, 'compat:0');
});

test('supportedVersion override discards metadata features', () => {
  const md = readImageMetadata(inspect({ [NAME]: 's', [VER]: '1.0.0', [PROTO]: JSON.stringify([{ name: 'P', version: '1.1.0', extraFeatures: ['a'] }]) }));
  const r = resolveSupportedVersion({ serve: { protocol: 'P', supportedVersion: '1.0.0' }, metadata: md, released });
  assert.equal(r.resolvedBy, 'config');
  assert.equal(r.version, '1.0.0');
  assert.equal(r.declared.extraFeatures, undefined);
  const none = resolveSupportedVersion({ serve: { protocol: 'P', supportedVersion: 'none' }, metadata: md, released });
  assert.equal(none.version, 'none');
});
