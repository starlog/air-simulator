// Protocol Server configuration loaded from environment variables.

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

/**
 * Loads the Protocol Server configuration.
 * @param {Record<string, string | undefined>} [env=process.env]
 * @returns {{
 *   host: string, port: number, publicUrl: string, ingestHost: string, ingestPort: number,
 *   authMode: string, mongoUri: string, dbName: string, designerMongoUri: string, designerDbName: string,
 *   subnetPool: string, exposeHost: string, exposePortRange: [number, number], retentionDays: number,
 *   maxEventsPerRun: number, maxRuns: number, proxyImage: string, ingestUrlForProxies: string,
 *   proxyRingSize?: number, proxyHeartbeatMs?: number
 * }}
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
  };
  if (cfg.authMode === 'none' && !isLoopback(cfg.host)) {
    throw new Error(`AUTH_MODE=none requires a loopback HOST (got "${cfg.host}")`);
  }
  return cfg;
}
