// Protocol Server configuration loaded from environment variables.

import { randomBytes } from 'node:crypto';
import path from 'node:path';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

function isLoopback(host) {
  const h = String(host || '').trim().toLowerCase();
  return LOOPBACK_HOSTS.has(h) || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

function str(env, name, fallback) {
  const v = env[name];
  return v === undefined || v === '' ? fallback : String(v);
}

function int(env, name, fallback) {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer (got "${v}")`);
  return n;
}

function portRange(env, name, fallback) {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  const m = /^\s*(\d+)\s*-\s*(\d+)\s*$/.exec(String(v));
  if (!m) throw new Error(`${name} must look like "a-b" (got "${v}")`);
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a < 1 || b > 65535 || a > b) throw new Error(`${name} is not a valid port range (got "${v}")`);
  return [a, b];
}

function list(env, name, fallback = []) {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  return String(v).split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
}

function bool(env, name, fallback) {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  const t = String(v).trim().toLowerCase();
  if (t === 'true' || t === '1') return true;
  if (t === 'false' || t === '0') return false;
  throw new Error(`${name} must be true/false/1/0 (got "${v}")`);
}

function positiveNumber(env, name, fallback) {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a number > 0 (got "${v}")`);
  return n;
}

/** Parses a JSON object; the value is never echoed in the error (it may hold credentials). */
function jsonObject(env, name, fallback) {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  let parsed;
  try {
    parsed = JSON.parse(String(v));
  } catch {
    throw new Error(`${name} must be a JSON object`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${name} must be a JSON object`);
  return parsed;
}

/** 32-byte hex key (64 hex chars); the value is never echoed in the error. */
function hexKey(env, name) {
  const v = env[name];
  if (v === undefined || v === '') return undefined;
  const t = String(v).trim();
  if (!/^[0-9a-fA-F]{64}$/.test(t)) throw new Error(`${name} must be 32 bytes as 64 hex characters`);
  return t.toLowerCase();
}

const GiB = 1024 * 1024 * 1024;

const DURATION_UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000 };

function duration(env, name, fallback) {
  const v = env[name];
  if (v === undefined || v === '') return fallback;
  const m = /^\s*(\d+)\s*(ms|s|m|h)?\s*$/i.exec(String(v));
  if (!m) throw new Error(`${name} must be a duration like 500ms, 30s, 15m, 24h or integer ms (got "${v}")`);
  return Number(m[1]) * DURATION_UNITS[(m[2] || 'ms').toLowerCase()];
}

/**
 * Loads the Protocol Server configuration.
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {{
 *   host: string, port: number, publicUrl: string, ingestHost: string, ingestPort: number,
 *   authMode: string, mongoUri: string, dbName: string, designerMongoUri: string, designerDbName: string,
 *   subnetPool: string, exposeHost: string, exposePortRange: [number, number], retentionDays: number,
 *   maxEventsPerRun: number, maxRuns: number, proxyImage: string, ingestUrlForProxies: string,
 *   proxyRingSize?: number, proxyHeartbeatMs?: number,
 *   authAllowedDomains: string[], authAdmins: string[], oidcIssuer: string, oidcClientId?: string,
 *   oidcClientSecret?: string, sessionSecret: string, userMaxRuns: number, retainTtlMs: number,
 *   lifecycleTickMs: number, ttlWarningMs: number, immutableReleaseTags: boolean,
 *   maxImageUpload: number, serverPlatform?: string,
 *   allowedRegistries: string[], registryAuth: Record<string, { username: string, password: string }>,
 *   proxySpool: boolean, proxySpoolMaxBytes?: number,
 *   dnsStub: boolean, designerPollMs: number, memoryHeadroom: number, serviceMaxRuns: number,
 *   imageGcDays: number, imageStorageQuota: number, secretKey: string, secretKeyEphemeral: boolean,
 *   archiveDir: string, archiveDays: number, archiveQuota: number, exposeGatewayPort?: number,
 *   exposeDomain?: string, loadMaxConcurrency: number, loadMaxDurationMs: number, egressAllowPrivate: boolean,
 *   notifyAllowHttp: boolean, mcpEnabled: boolean
 * }}
 *   secretKeyEphemeral is true when SIM_SECRET_KEY is unset and secretKey is random for this process (the server
 *   logs a warning: encrypted run secrets do not survive a restart).
 * @throws {Error} when authMode is 'none' and host is not a loopback address, or a value is malformed.
 */
export function loadServerConfig(env = process.env) {
  const mongoUri = str(env, 'MONGODB_URI', 'mongodb://localhost:27017');
  const cfg = {
    host: str(env, 'HOST', '127.0.0.1'),
    port: int(env, 'PORT', 4300),
    publicUrl: str(env, 'PUBLIC_URL', 'http://localhost:4300'),
    ingestHost: str(env, 'INGEST_HOST', '127.0.0.1'),
    ingestPort: int(env, 'INGEST_PORT', 4310),
    authMode: str(env, 'AUTH_MODE', 'none'),
    mongoUri,
    dbName: str(env, 'MONGODB_DB', 'air_simulator'),
    designerMongoUri: str(env, 'DESIGNER_MONGODB_URI', mongoUri),
    designerDbName: str(env, 'DESIGNER_MONGODB_DB', 'protocol_designer'),
    subnetPool: str(env, 'SIM_SUBNET_POOL', '10.231.0.0/16'),
    exposeHost: str(env, 'EXPOSE_HOST', '127.0.0.1'),
    exposePortRange: portRange(env, 'SIM_EXPOSE_PORT_RANGE', [20000, 29999]),
    retentionDays: int(env, 'SIM_RETENTION_DAYS', 7),
    maxEventsPerRun: int(env, 'SIM_MAX_EVENTS_PER_RUN', 10000000),
    maxRuns: int(env, 'SIM_MAX_RUNS', 10),
    proxyImage: str(env, 'SIM_PROXY_IMAGE', 'aircode/air-proxy:0.1.0'),
    ingestUrlForProxies: str(env, 'AIRSIM_INGEST_URL', 'http://host.docker.internal:4310'),
    // Optional air-proxy tuning; unset keeps the proxy defaults (ring 10000 events, heartbeat 5 s).
    proxyRingSize: int(env, 'SIM_PROXY_RING_SIZE', undefined),
    proxyHeartbeatMs: int(env, 'SIM_PROXY_HEARTBEAT_MS', undefined),
    // Disk spool of the proxies' ingest client (on by default; off restores pure ring-buffer dropping).
    proxySpool: bool(env, 'SIM_PROXY_SPOOL', true),
    proxySpoolMaxBytes: int(env, 'SIM_PROXY_SPOOL_MAX_BYTES', undefined),
    authAllowedDomains: list(env, 'AUTH_ALLOWED_DOMAINS'),
    authAdmins: list(env, 'AUTH_ADMINS'),
    oidcIssuer: str(env, 'AUTH_OIDC_ISSUER', 'https://accounts.google.com'),
    oidcClientId: str(env, 'AUTH_CLIENT_ID', undefined),
    oidcClientSecret: str(env, 'AUTH_CLIENT_SECRET', undefined),
    sessionSecret: str(env, 'SIM_SESSION_SECRET', randomBytes(32).toString('hex')),
    userMaxRuns: int(env, 'SIM_USER_MAX_RUNS', 2),
    retainTtlMs: duration(env, 'SIM_RETAIN_TTL', 86400000),
    lifecycleTickMs: duration(env, 'SIM_LIFECYCLE_TICK_MS', 30000),
    ttlWarningMs: duration(env, 'SIM_TTL_WARNING', 900000),
    immutableReleaseTags: bool(env, 'SIM_IMMUTABLE_RELEASE_TAGS', true),
    maxImageUpload: int(env, 'SIM_MAX_IMAGE_UPLOAD', 10737418240),
    serverPlatform: str(env, 'SIM_SERVER_PLATFORM', undefined),
    // M3 (docs/m3-contracts.md §S).
    allowedRegistries: list(env, 'SIM_ALLOWED_REGISTRIES'),
    registryAuth: jsonObject(env, 'SIM_REGISTRY_AUTH', {}),
    dnsStub: bool(env, 'SIM_DNS_STUB', false),
    designerPollMs: duration(env, 'SIM_DESIGNER_POLL_MS', 10000),
    memoryHeadroom: positiveNumber(env, 'SIM_MEMORY_HEADROOM', 0.8),
    serviceMaxRuns: int(env, 'SIM_SERVICE_MAX_RUNS', 4),
    imageGcDays: int(env, 'SIM_IMAGE_GC_DAYS', 14),
    imageStorageQuota: int(env, 'SIM_IMAGE_STORAGE_QUOTA', 200 * GiB),
    secretKey: hexKey(env, 'SIM_SECRET_KEY'),
    secretKeyEphemeral: false,
    archiveDir: path.resolve(str(env, 'SIM_ARCHIVE_DIR', path.join(process.cwd(), '.airsim', 'archives'))),
    archiveDays: int(env, 'SIM_ARCHIVE_DAYS', 90),
    archiveQuota: int(env, 'SIM_ARCHIVE_QUOTA', 500 * GiB),
    exposeGatewayPort: int(env, 'SIM_EXPOSE_GATEWAY_PORT', undefined),
    exposeDomain: str(env, 'SIM_EXPOSE_DOMAIN', undefined),
    // M4 (docs/m4-contracts.md §S8).
    loadMaxConcurrency: int(env, 'SIM_LOAD_MAX_CONCURRENCY', 50),
    loadMaxDurationMs: duration(env, 'SIM_LOAD_MAX_DURATION', 30 * 60000),
    egressAllowPrivate: bool(env, 'SIM_EGRESS_ALLOW_PRIVATE', false),
    notifyAllowHttp: bool(env, 'SIM_NOTIFY_ALLOW_HTTP', false),
    mcpEnabled: bool(env, 'SIM_MCP_ENABLED', true),
  };
  if (cfg.loadMaxConcurrency < 1) {
    throw new Error(`SIM_LOAD_MAX_CONCURRENCY must be >= 1 (got "${env.SIM_LOAD_MAX_CONCURRENCY}")`);
  }
  if (cfg.loadMaxDurationMs < 1) {
    throw new Error(`SIM_LOAD_MAX_DURATION must be > 0 (got "${env.SIM_LOAD_MAX_DURATION}")`);
  }
  if (!cfg.secretKey) {
    cfg.secretKey = randomBytes(32).toString('hex');
    cfg.secretKeyEphemeral = true;
  }
  if (cfg.authMode === 'none' && !isLoopback(cfg.host)) {
    throw new Error(`AUTH_MODE=none requires a loopback HOST (got "${cfg.host}")`);
  }
  if (cfg.authMode !== 'none' && cfg.authMode !== 'google') {
    throw new Error(`AUTH_MODE must be "none" or "google" (got "${cfg.authMode}")`);
  }
  if (cfg.authMode === 'google') {
    if (cfg.authAllowedDomains.length === 0) throw new Error('AUTH_MODE=google requires AUTH_ALLOWED_DOMAINS');
    if (!cfg.oidcClientId) throw new Error('AUTH_MODE=google requires AUTH_CLIENT_ID');
  }
  return cfg;
}
