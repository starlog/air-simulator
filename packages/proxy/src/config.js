// Proxy configuration loaded from environment variables.
import { existsSync } from 'node:fs';

/** Version reported by this proxy build (POST /proxy/ready, heartbeat). */
export const PROXY_VERSION = '0.1.0';

const MODES = new Set(['proxy', 'driver']);

/** Default byte cap of the ingest disk spool (AIRSIM_SPOOL_MAX_BYTES), 200 MiB. */
export const DEFAULT_SPOOL_MAX_BYTES = 209715200;

function required(env, name) {
  const v = env[name];
  if (v === undefined || v === null || String(v).trim() === '') {
    throw new Error(`missing required environment variable ${name}`);
  }
  return String(v).trim();
}

function positiveInt(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid ${name}: expected a positive integer, got "${raw}"`);
  return n;
}

/** Default UDP port of the DNS stub (§X12); AIRSIM_DNS_PORT overrides it (tests). */
export const DEFAULT_DNS_PORT = 53;

function flag(env, name) {
  const raw = env[name];
  if (raw === undefined || raw === null) return false;
  const v = String(raw).trim().toLowerCase();
  return v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

function portNumber(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`invalid ${name}: expected a port 0-65535, got "${raw}"`);
  return n;
}

function parseSubnets(raw) {
  let value;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    throw new Error(`invalid AIRSIM_SUBNETS: not JSON (${err.message})`);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid AIRSIM_SUBNETS: expected an object { ctl, sim, svc? }');
  }
  for (const k of ['ctl', 'sim']) {
    if (typeof value[k] !== 'string' || !value[k]) throw new Error(`invalid AIRSIM_SUBNETS: missing "${k}"`);
  }
  if (value.svc !== undefined && value.svc !== null && typeof value.svc !== 'string') {
    throw new Error('invalid AIRSIM_SUBNETS: "svc" must be a string');
  }
  return { ctl: value.ctl, sim: value.sim, svc: value.svc || undefined };
}

/**
 * Parses AIRSIM_TARGET_HOSTS (M4 §X5/§X9): a JSON array of Target IPs (replica order). Absent/empty → null.
 * @param {string|undefined} raw
 * @returns {string[]|null}
 */
export function parseTargetHosts(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  let value;
  try {
    value = JSON.parse(String(raw));
  } catch (err) {
    throw new Error(`invalid AIRSIM_TARGET_HOSTS: not JSON (${err.message})`);
  }
  if (!Array.isArray(value) || value.some((h) => typeof h !== 'string' || !h.trim())) {
    throw new Error('invalid AIRSIM_TARGET_HOSTS: expected a JSON array of host strings');
  }
  const hosts = value.map((h) => h.trim());
  return hosts.length ? hosts : null;
}

/** Mount point of the TLS files (Run CA + terminate leaf certificates) in a proxy container (M4 §X7/§K2). */
export const DEFAULT_TLS_DIR = '/run/airsim/tls';

/**
 * TLS file directory (M4 §X9): AIRSIM_TLS_DIR when set, else DEFAULT_TLS_DIR when that directory exists, else null
 * (no TLS listeners can terminate: M3 behaviour).
 * @param {Record<string, string | undefined>} env
 * @param {(path: string) => boolean} [exists]
 * @returns {string|null}
 */
export function tlsDirOf(env, exists = existsSync) {
  const raw = env?.AIRSIM_TLS_DIR;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') return String(raw).trim();
  try {
    return exists(DEFAULT_TLS_DIR) ? DEFAULT_TLS_DIR : null;
  } catch {
    return null;
  }
}

/**
 * Normalizes the ingest base URL: no trailing slash and no trailing "/ingest/v1".
 * @param {string} url
 * @returns {string}
 */
export function normalizeIngestUrl(url) {
  return String(url).trim().replace(/\/+$/, '').replace(/\/ingest\/v1$/, '');
}

/**
 * Builds an absolute ingest API URL.
 * @param {object} cfg Proxy config ({ ingestUrl }).
 * @param {string} path Path below /ingest/v1, e.g. '/events'.
 * @returns {string}
 */
export function ingestEndpoint(cfg, path) {
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${normalizeIngestUrl(cfg.ingestUrl)}/ingest/v1${p}`;
}

/**
 * Proxy configuration loaded from environment variables.
 * Required: AIRSIM_RUN_ID, AIRSIM_SERVICE_ID, AIRSIM_TOKEN, AIRSIM_INGEST_URL, AIRSIM_SUBNETS (JSON { ctl, sim, svc? }).
 * Optional: AIRSIM_MODE ('proxy' | 'driver', default 'proxy'), AIRSIM_TARGET_HOST (default 'target'),
 * AIRSIM_RING_SIZE (ingest ring buffer capacity, default 10000), AIRSIM_HEARTBEAT_MS (default 5000),
 * AIRSIM_SPOOL_DIR (ingest disk spool directory; unset = spool off), AIRSIM_SPOOL_MAX_BYTES (spool byte cap,
 * default 209715200), AIRSIM_DNS_STUB ('1' enables the DNS stub, §X12), AIRSIM_DNS_PORT (stub UDP port, default 53),
 * AIRSIM_TARGET_HOSTS (M4 §X5: JSON array of Target replica IPs; absent → [targetHost]),
 * AIRSIM_TLS_DIR (M4 §X9: TLS files; default /run/airsim/tls when present, else null),
 * AIRSIM_EGRESS_ALLOW_PRIVATE (M4 §X8/§X9: '1' lets external egress connect to private addresses; default off).
 * @param {Record<string, string | undefined>} [env=process.env]
 * @param {{ exists?: (path: string) => boolean }} [options] `exists` checks the default TLS directory (tests).
 * @returns {object} { runId, serviceId, token, ingestUrl, planUrl, subnets, mode, targetHost, targetHosts, ringSize, heartbeatMs,
 *   spoolDir, spoolMaxBytes, dnsStub, dnsPort, tlsDir, egressAllowPrivate, version }
 */
export function loadProxyConfig(env = process.env, options = {}) {
  const e = env || {};
  const runId = required(e, 'AIRSIM_RUN_ID');
  const serviceId = required(e, 'AIRSIM_SERVICE_ID');
  const token = required(e, 'AIRSIM_TOKEN');
  const ingestRaw = required(e, 'AIRSIM_INGEST_URL');
  const subnets = parseSubnets(required(e, 'AIRSIM_SUBNETS'));
  let ingestUrl;
  try {
    ingestUrl = normalizeIngestUrl(new URL(ingestRaw).toString());
  } catch {
    throw new Error(`invalid AIRSIM_INGEST_URL: "${ingestRaw}"`);
  }
  const mode = (e.AIRSIM_MODE === undefined || e.AIRSIM_MODE === '' ? 'proxy' : String(e.AIRSIM_MODE).trim());
  if (!MODES.has(mode)) throw new Error(`invalid AIRSIM_MODE: "${mode}" (expected proxy or driver)`);
  const cfg = {
    runId,
    serviceId,
    token,
    ingestUrl,
    subnets,
    mode,
    targetHost: (e.AIRSIM_TARGET_HOST && String(e.AIRSIM_TARGET_HOST).trim()) || 'target',
    targetHosts: null,
    ringSize: positiveInt(e, 'AIRSIM_RING_SIZE', 10000),
    heartbeatMs: positiveInt(e, 'AIRSIM_HEARTBEAT_MS', 5000),
    spoolDir: (e.AIRSIM_SPOOL_DIR && String(e.AIRSIM_SPOOL_DIR).trim()) || null,
    spoolMaxBytes: positiveInt(e, 'AIRSIM_SPOOL_MAX_BYTES', DEFAULT_SPOOL_MAX_BYTES),
    dnsStub: flag(e, 'AIRSIM_DNS_STUB'),
    dnsPort: portNumber(e, 'AIRSIM_DNS_PORT', DEFAULT_DNS_PORT),
    tlsDir: tlsDirOf(e, options?.exists),
    egressAllowPrivate: flag(e, 'AIRSIM_EGRESS_ALLOW_PRIVATE'),
    version: PROXY_VERSION,
  };
  cfg.targetHosts = parseTargetHosts(e.AIRSIM_TARGET_HOSTS) || [cfg.targetHost];
  cfg.planUrl = ingestEndpoint(cfg, `/plans/${encodeURIComponent(serviceId)}`);
  return cfg;
}
