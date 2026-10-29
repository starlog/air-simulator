import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadServerConfig } from '../server/config.js';

test('team defaults', () => {
  const c = loadServerConfig({});
  assert.equal(c.authMode, 'none');
  assert.deepEqual(c.authAllowedDomains, []);
  assert.deepEqual(c.authAdmins, []);
  assert.equal(c.oidcIssuer, 'https://accounts.google.com');
  assert.equal(c.oidcClientId, undefined);
  assert.equal(c.oidcClientSecret, undefined);
  assert.match(c.sessionSecret, /^[0-9a-f]{64}$/);
  assert.equal(c.userMaxRuns, 2);
  assert.equal(c.retainTtlMs, 86400000);
  assert.equal(c.lifecycleTickMs, 30000);
  assert.equal(c.ttlWarningMs, 900000);
  assert.equal(c.immutableReleaseTags, true);
  assert.equal(c.maxImageUpload, 10737418240);
  assert.equal(c.serverPlatform, undefined);
  assert.equal(c.publicUrl, 'http://localhost:4300');
});

test('every env override', () => {
  const c = loadServerConfig({
    AUTH_MODE: 'google', HOST: '0.0.0.0', PUBLIC_URL: 'https://sim.example.com',
    AUTH_ALLOWED_DOMAINS: ' Example.com, ,Foo.org ', AUTH_ADMINS: 'A@Example.com,b@example.com',
    AUTH_OIDC_ISSUER: 'https://idp.example.com', AUTH_CLIENT_ID: 'cid', AUTH_CLIENT_SECRET: 'sec',
    SIM_SESSION_SECRET: 'shh', SIM_USER_MAX_RUNS: '5', SIM_RETAIN_TTL: '2h', SIM_LIFECYCLE_TICK_MS: '10s',
    SIM_TTL_WARNING: '5m', SIM_IMMUTABLE_RELEASE_TAGS: 'false', SIM_MAX_IMAGE_UPLOAD: '1024',
    SIM_SERVER_PLATFORM: 'linux/arm64',
  });
  assert.equal(c.authMode, 'google');
  assert.equal(c.publicUrl, 'https://sim.example.com');
  assert.deepEqual(c.authAllowedDomains, ['example.com', 'foo.org']);
  assert.deepEqual(c.authAdmins, ['a@example.com', 'b@example.com']);
  assert.equal(c.oidcIssuer, 'https://idp.example.com');
  assert.equal(c.oidcClientId, 'cid');
  assert.equal(c.oidcClientSecret, 'sec');
  assert.equal(c.sessionSecret, 'shh');
  assert.equal(c.userMaxRuns, 5);
  assert.equal(c.retainTtlMs, 7200000);
  assert.equal(c.lifecycleTickMs, 10000);
  assert.equal(c.ttlWarningMs, 300000);
  assert.equal(c.immutableReleaseTags, false);
  assert.equal(c.maxImageUpload, 1024);
  assert.equal(c.serverPlatform, 'linux/arm64');
});

test('duration parsing', () => {
  const d = (v) => loadServerConfig({ SIM_RETAIN_TTL: v }).retainTtlMs;
  assert.equal(d('1500'), 1500);
  assert.equal(d('500ms'), 500);
  assert.equal(d('30s'), 30000);
  assert.equal(d('15m'), 900000);
  assert.equal(d('24h'), 86400000);
  assert.throws(() => d('abc'), /SIM_RETAIN_TTL/);
  assert.throws(() => d('5d'), /SIM_RETAIN_TTL/);
});

test('boolean parsing', () => {
  const b = (v) => loadServerConfig({ SIM_IMMUTABLE_RELEASE_TAGS: v }).immutableReleaseTags;
  assert.equal(b('true'), true);
  assert.equal(b('1'), true);
  assert.equal(b('0'), false);
  assert.equal(b('false'), false);
  assert.throws(() => b('maybe'), /SIM_IMMUTABLE_RELEASE_TAGS/);
});

test('google mode validation', () => {
  assert.throws(() => loadServerConfig({ AUTH_MODE: 'google', AUTH_CLIENT_ID: 'x' }), /AUTH_ALLOWED_DOMAINS/);
  assert.throws(() => loadServerConfig({ AUTH_MODE: 'google', AUTH_ALLOWED_DOMAINS: 'a.com' }), /AUTH_CLIENT_ID/);
  assert.doesNotThrow(() => loadServerConfig({ AUTH_MODE: 'google', AUTH_ALLOWED_DOMAINS: 'a.com', AUTH_CLIENT_ID: 'x', HOST: '0.0.0.0' }));
  assert.throws(() => loadServerConfig({ AUTH_MODE: 'bogus' }), /AUTH_MODE/);
});

test('AC-43: AUTH_MODE=none requires loopback HOST', () => {
  assert.throws(() => loadServerConfig({ AUTH_MODE: 'none', HOST: '0.0.0.0' }), /loopback/);
  assert.equal(loadServerConfig({ AUTH_MODE: 'none', HOST: '127.0.0.1' }).host, '127.0.0.1');
});
