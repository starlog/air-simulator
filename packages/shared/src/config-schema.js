// Simulation config schema (airsim/v1) — validation and normalization.
import { isIP } from 'node:net';
import { z } from 'zod';

const API_VERSION = 'airsim/v1';
const RESERVED_IDS = ['target', 'proxy', 'host', 'unknown', 'airsim', 'driver'];
const ID_RE = /^[a-z][a-z0-9-]{1,30}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const DURATION_UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000 };
const MEMORY_UNITS = { '': 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };
const MAX_MEMORY = 8 * 1024 ** 3;
const MAX_CPUS = 4;
const MAX_FULL_BODY_BYTES = 104857600;
const MAX_TCP_PAYLOAD_BYTES = 10485760;
const MAX_REPLICAS = 8;
/** tcp serves[].capture.decoder values (M4 §C). */
export const TCP_DECODERS = Object.freeze(['mongodb', 'redis', 'postgres']);
/** serves[].tls modes (M4 §C). */
export const SERVE_TLS_MODES = Object.freeze(['terminate', 'passthrough']);
/** Ports used by an egress.allow rule without an explicit port. */
const EGRESS_DEFAULT_PORTS = Object.freeze([80, 443]);
/** The one .internal name egress.allow accepts (the server still requires SIM_EGRESS_ALLOW_PRIVATE=true). */
const DOCKER_HOST_NAME = 'host.docker.internal';
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RESERVED_LABEL_PREFIX = 'io.aircode.';
/** CLI-only local file references; the CLI inlines them before sending the config to the server. */
const LOCAL_REFS = {
  compatFile: 'compatFile is a CLI-only local file reference; the CLI inlines it into "compat" before sending',
  envFile: 'envFile is a CLI-only local file reference; the CLI inlines it into "env" before sending',
};

/**
 * Parses one services[].egress.allow entry ("host" or "host:port", host may be "*.<name>").
 * @param {unknown} rule
 * @returns {{ host: string, ports: number[] } | { error: string }} ports is [80, 443] when no port is given.
 */
export function parseEgressRule(rule) {
  if (typeof rule !== 'string') return { error: 'egress.allow entries must be strings ("host" or "host:port")' };
  const raw = rule;
  if (raw === '') return { error: 'egress.allow entry must not be empty' };
  if (raw.startsWith('[') || isIP(raw) === 6) return { error: `IP literals are not allowed in egress.allow ("${rule}"); use a DNS name` };
  let host = raw;
  let ports = [...EGRESS_DEFAULT_PORTS];
  const colon = raw.lastIndexOf(':');
  if (colon !== -1) {
    host = raw.slice(0, colon);
    const p = raw.slice(colon + 1);
    if (host.includes(':')) return { error: `IP literals are not allowed in egress.allow ("${rule}"); use a DNS name` };
    if (!/^\d{1,5}$/.test(p) || Number(p) < 1 || Number(p) > 65535) {
      return { error: `invalid port "${p}" in egress.allow entry "${rule}" (expected 1..65535)` };
    }
    ports = [Number(p)];
  }
  if (host === '*') return { error: 'egress.allow "*" (any host) is not allowed; list the external hosts' };
  if (isIP(host)) return { error: `IP literals are not allowed in egress.allow ("${host}"); use a DNS name` };
  if (host === 'localhost') return { error: 'egress.allow must not contain "localhost"' };
  const wildcard = host.startsWith('*.');
  const name = wildcard ? host.slice(2) : host;
  const labels = name.split('.');
  if (name.length > 253 || !labels.every((l) => DNS_LABEL_RE.test(l))) {
    return { error: `invalid host "${host}" in egress.allow (DNS name with lowercase labels [a-z0-9-], or "*.<name>")` };
  }
  if (labels.length < 2) {
    return { error: wildcard
      ? `wildcard "${host}" must cover a name with at least two labels (e.g. "*.example.com")`
      : `host "${host}" must have at least two labels (e.g. "api.example.com")` };
  }
  if (host !== DOCKER_HOST_NAME && /\.(local|internal)$/.test(name)) {
    return { error: `private names ending in .local or .internal are not allowed in egress.allow ("${host}")` };
  }
  return { host, ports };
}

/** Parses "500ms" / "2s" / "5m" / "8h" (or a number of ms) to milliseconds; null when invalid. */
function parseDurationMs(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== 'string') return null;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(v.trim());
  return m ? Math.round(Number(m[1]) * DURATION_UNITS[m[2]]) : null;
}

/** Parses "256m" / "2g" / "1024k" / "512" (bytes) to bytes; null when invalid. */
function parseMemoryBytes(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? Math.round(v) : null;
  if (typeof v !== 'string') return null;
  const m = /^(\d+(?:\.\d+)?)([kmg]?)b?$/i.exec(v.trim());
  return m ? Math.round(Number(m[1]) * MEMORY_UNITS[m[2].toLowerCase()]) : null;
}

const duration = z.union([z.string(), z.number()]).transform((v, ctx) => {
  const ms = parseDurationMs(v);
  if (ms === null) {
    ctx.addIssue({ code: 'custom', message: `invalid duration "${v}" (expected e.g. "500ms", "2s", "5m", "8h")` });
    return z.NEVER;
  }
  return ms;
});

const memory = z.union([z.string(), z.number()]).transform((v, ctx) => {
  const b = parseMemoryBytes(v);
  if (b === null) {
    ctx.addIssue({ code: 'custom', message: `invalid memory size "${v}" (expected e.g. "256m", "2g")` });
    return z.NEVER;
  }
  return b;
});

const port = z.number().int().min(1).max(65535);
const strictObj = (shape) => z.strictObject(shape);
const strMap = z.record(z.string(), z.string());
const strArr = z.array(z.string());
const PROTOCOL_VERSION_KEYWORDS = ['latest', 'latest-pre', 'current'];
const semverOrLatest = z.string().refine((s) => PROTOCOL_VERSION_KEYWORDS.includes(s) || SEMVER_RE.test(s), {
  message: 'must be a semver version, "latest", "latest-pre" or "current"',
});
const semverOrNone = z.string().refine((s) => s === 'none' || SEMVER_RE.test(s), {
  message: 'must be a semver version or "none"',
});

const jsonObject = z.record(z.string(), z.unknown());

const request = strictObj({
  path: z.string(),
  query: z.record(z.string(), z.unknown()).optional(),
  headers: strMap.optional(),
  body: z.unknown().optional(),
  wsPayload: jsonObject.optional(),
});

/** Bytes as an integer or a memory string ("64k", "10m"); normalized to an integer number of bytes. */
const bytesUpTo = (max, label) => memory.refine((b) => b <= max, { message: `${label} must not exceed ${max} bytes` });

const resources = strictObj({
  cpus: z.number().positive().max(MAX_CPUS).optional(),
  memory: memory.refine((b) => b <= MAX_MEMORY, { message: 'memory must not exceed 8g' }).optional(),
  memoryReservation: memory.optional(),
});

const healthcheck = strictObj({
  http: strictObj({ port, path: z.string().optional() }).optional(),
  tcp: strictObj({ port }).optional(),
  interval: duration.optional(),
  timeout: duration.optional(),
  retries: z.number().int().min(0).optional(),
}).refine((h) => !(h.http && h.tcp), { message: 'healthcheck must use either http or tcp, not both' });

const channelMessage = z.string().regex(/^.+ › .+$/, { message: 'must match "<channel> › <message>"' });

const trigger = strictObj({
  message: channelMessage,
  protocol: z.string().optional(),
  onConnect: z.literal(true, { message: 'onConnect must be true' }).optional(),
  interval: duration.optional(),
  after: channelMessage.optional(),
  delay: duration.optional(),
}).superRefine((t, ctx) => {
  const forms = ['onConnect', 'interval', 'after'].filter((k) => t[k] !== undefined);
  if (forms.length !== 1) {
    ctx.addIssue({ code: 'custom', message: 'exactly one of onConnect, interval or after is required' });
  }
  if (t.delay !== undefined && t.after === undefined) {
    ctx.addIssue({ code: 'custom', path: ['delay'], message: 'delay is only allowed together with after' });
  }
});

/** Fixed or uniform delay: { fixedMs } | { minMs, maxMs }; values accept "200ms"/"1s" or a number of ms. */
const latencySchema = strictObj({
  fixedMs: duration.optional(),
  minMs: duration.optional(),
  maxMs: duration.optional(),
}).superRefine((l, ctx) => {
  const has = (k) => l[k] !== undefined;
  if (has('fixedMs') && (has('minMs') || has('maxMs'))) {
    ctx.addIssue({ code: 'custom', message: 'latency must be either { fixedMs } or { minMs, maxMs }' });
  } else if (!has('fixedMs') && !(has('minMs') && has('maxMs'))) {
    ctx.addIssue({ code: 'custom', message: 'latency requires fixedMs, or both minMs and maxMs' });
  } else if (has('minMs') && l.minMs > l.maxMs) {
    ctx.addIssue({ code: 'custom', path: ['maxMs'], message: 'maxMs must not be less than minMs' });
  }
});

const faultsSchema = strictObj({
  rate: z.number().min(0).max(1),
  status: z.number().int().min(100).max(599).optional(),
  rpcError: strictObj({ code: z.number().int(), message: z.string() }).optional(),
});

const stubMatch = strictObj({
  headers: strMap.optional(),
  query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  body: z.record(z.string(), z.unknown()).superRefine((b, ctx) => {
    for (const k of Object.keys(b)) {
      if (!/^\$(\.|\[|$)/.test(k)) ctx.addIssue({ code: 'custom', path: [k], message: 'body match keys must be JSON paths starting with "$"' });
    }
  }).optional(),
});

const operationSetting = strictObj({
  operation: z.string().min(1),
  protocol: z.string().optional(),
  latency: latencySchema.optional(),
  faults: faultsSchema.optional(),
}).refine((o) => o.latency !== undefined || o.faults !== undefined, {
  message: 'operationSettings entries need latency or faults',
});

const simulation = strictObj({
  changedClientPolicy: z.enum(['forward', 'simulate', 'drop']).optional(),
  changedPushPolicy: z.enum(['synthesize', 'forward', 'drop']).optional(),
  strictTransform: z.boolean().optional(),
  enumMap: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  wsRejectClose: z.number().int().min(1000).max(4999).nullable().optional(),
  triggers: z.array(trigger).optional(),
  changeSensitivity: z.enum(['any', 'impact']).optional(),
  addedPolicy: z.enum(['simulate', 'reject']).optional(),
  changedPolicy: z.enum(['simulate', 'bypass', 'adapt']).optional(),
  removedPolicy: z.enum(['reject', 'bypass']).optional(),
  unknownPolicy: z.enum(['bypass', 'reject']).optional(),
  legacyPathPolicy: z.enum(['bypass', 'reject']).optional(),
  pendingPolicy: z.enum(['simulate', 'reject']).optional(),
  validateRequests: z.enum(['off', 'log', 'enforce']).optional(),
  enforceAuth: z.boolean().optional(),
  scopePolicy: z.enum(['reject', 'unknown']).optional(),
  stateful: z.boolean().optional(),
  latency: latencySchema.optional(),
  faults: faultsSchema.optional(),
  // Service level only (rejected under defaults in crossValidate).
  operationSettings: z.array(operationSetting).optional(),
  rejectResponse: strictObj({
    rest: strictObj({ status: z.number().int().min(100).max(599).optional() }).optional(),
    jsonrpc: strictObj({ code: z.number().int().optional() }).optional(),
    wsHandshake: strictObj({ status: z.number().int().min(100).max(599).optional() }).optional(),
  }).optional(),
  overrides: z.array(strictObj({
    operation: z.string(),
    decision: z.enum(['bypass', 'simulate', 'reject']),
    protocol: z.string().optional(),
  })).optional(),
  stubs: z.array(strictObj({
    operation: z.string(),
    protocol: z.string().optional(),
    match: stubMatch.optional(),
    respond: strictObj({
      status: z.number().int().optional(),
      headers: strMap.optional(),
      body: z.unknown().optional(),
      bodyRaw: z.string().optional(),
      rpcError: z.unknown().optional(),
    }),
  })).optional(),
});

const capture = strictObj({
  maxBodyBytes: z.number().int().min(0).optional(),
  redact: strArr.optional(),
  redactDefaults: z.boolean().optional(),
  bodySampleRate: z.number().min(0).max(1).optional(),
  fullBody: z.boolean().optional(),
  fullBodyMaxBytes: bytesUpTo(MAX_FULL_BODY_BYTES, 'fullBodyMaxBytes').optional(),
  // Share of load-mode events kept (M4 §C / §X4).
  loadSampleRate: z.number().min(0).max(1).optional(),
});

const proxy = strictObj({
  decisionHeader: z.boolean().optional(),
  upstreamTimeout: duration.optional(),
});

const restart = z.string().regex(/^(no|on-failure(:\d+)?)$/, {
  message: 'must be "no", "on-failure" or "on-failure:N"',
});

const tunables = {
  resources: resources.optional(),
  pidsLimit: z.number().int().positive().optional(),
  healthcheck: healthcheck.optional(),
  startupTimeout: duration.optional(),
  failFast: z.boolean().optional(),
  restart: restart.optional(),
  stopGracePeriod: duration.optional(),
  proxy: proxy.optional(),
  simulation: simulation.optional(),
  capture: capture.optional(),
  strictMetadata: z.boolean().optional(),
  pullPolicy: z.enum(['never', 'ifNotPresent']).optional(),
};
const TUNABLE_KEYS = Object.keys(tunables);

const selector = z.string().min(1, { message: 'selector must not be empty' });

const serveEntry = strictObj({
  protocol: z.string().min(1),
  port,
  basePath: z.string().optional(),
  targetBasePath: z.string().optional(),
  supportedVersion: semverOrNone.optional(),
  systemPaths: strArr.optional(),
  extraFeatures: z.unknown().optional(),
  pendingFeatures: z.unknown().optional(),
  featuresVersion: z.string().optional(),
  declaredBasePath: z.string().optional(),
  // Set by CLI overlays (--declare); read by the metadata resolver as the declaration source.
  declaredSource: z.enum(['config', 'cli']).optional(),
  scope: strictObj({
    include: z.array(selector).optional(),
    exclude: z.array(selector).optional(),
  }).optional(),
  // tcp serves only (checked below).
  capture: strictObj({
    payload: z.boolean().optional(),
    maxBytesPerDirection: bytesUpTo(MAX_TCP_PAYLOAD_BYTES, 'maxBytesPerDirection').optional(),
    decoder: z.enum(TCP_DECODERS, { message: `decoder must be one of ${TCP_DECODERS.join(', ')}` }).nullable().optional(),
  }).optional(),
  // Non-tcp serves only (checked below): proxy -> Target uses h2c.
  http2: z.boolean().optional(),
  // Requires run.tls.enabled: true (checked in crossValidate).
  tls: z.enum(SERVE_TLS_MODES, { message: `tls must be one of ${SERVE_TLS_MODES.join(', ')}` }).optional(),
}).superRefine((s, ctx) => {
  if (s.extraFeatures !== undefined && s.pendingFeatures !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['pendingFeatures'], message: 'extraFeatures and pendingFeatures cannot be used in the same serves entry' });
  }
  if (s.extraFeatures !== undefined && s.featuresVersion === undefined) {
    ctx.addIssue({ code: 'custom', path: ['featuresVersion'], message: 'featuresVersion is required when extraFeatures is set' });
  }
  if (s.capture !== undefined && s.protocol !== 'tcp') {
    ctx.addIssue({ code: 'custom', path: ['capture'], message: 'serves[].capture is only allowed on tcp serves' });
  }
  if (s.http2 !== undefined && s.protocol === 'tcp') {
    ctx.addIssue({ code: 'custom', path: ['http2'], message: 'serves[].http2 is not allowed on tcp serves' });
  }
});

const egressRule = z.string().superRefine((rule, ctx) => {
  const r = parseEgressRule(rule);
  if (r.error) ctx.addIssue({ code: 'custom', message: r.error });
});

const fileEntry = strictObj({
  path: z.string(),
  content: z.string(),
  mode: z.union([z.string(), z.number()]).optional(),
  uid: z.number().int().optional(),
  gid: z.number().int().optional(),
  from: z.unknown().optional(),
}).superRefine((f, ctx) => {
  if (f.from !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['from'], message: '"from" must be resolved by the CLI before validation; use "content"' });
  }
});

const serviceSchema = strictObj({
  id: z.string().regex(ID_RE, { message: 'id must match ^[a-z][a-z0-9-]{1,30}$' })
    .refine((id) => !RESERVED_IDS.includes(id), { message: `id is reserved (${RESERVED_IDS.join(', ')})` }),
  image: z.string().min(1).optional(),
  virtual: z.boolean().optional(),
  // Absent = 1; replicas > 1 with virtual: true is rejected in crossValidate.
  replicas: z.number().int().min(1).max(MAX_REPLICAS).optional(),
  egress: strictObj({
    allow: z.array(egressRule).optional(),
  }).optional(),
  env: strMap.optional(),
  secretEnv: strMap.optional(),
  tmpfs: z.record(z.string(), z.string()).superRefine((t, ctx) => {
    for (const k of Object.keys(t)) {
      if (!k.startsWith('/')) ctx.addIssue({ code: 'custom', path: [k], message: 'tmpfs paths must be absolute' });
    }
  }).optional(),
  user: z.string().min(1).optional(),
  labels: z.record(z.string(), z.string()).superRefine((l, ctx) => {
    for (const k of Object.keys(l)) {
      if (k.toLowerCase().startsWith(RESERVED_LABEL_PREFIX)) {
        ctx.addIssue({ code: 'custom', path: [k], message: `label keys starting with "${RESERVED_LABEL_PREFIX}" are reserved` });
      }
    }
  }).optional(),
  command: strArr.optional(),
  entrypoint: strArr.optional(),
  workingDir: z.string().optional(),
  files: z.array(fileEntry).optional(),
  volumes: strArr.optional(),
  privileged: z.boolean().optional(),
  pidMode: z.string().optional(),
  dockerSocket: z.boolean().optional(),
  serves: z.array(serveEntry).optional(),
  metadata: strictObj({
    serverName: z.string(),
    releaseVersion: z.string(),
    protocols: z.unknown().optional(),
    endpoint: z.string().optional(),
  }).optional(),
  metadataOverride: z.boolean().optional(),
  dependsOn: z.array(strictObj({
    service: z.string(),
    condition: z.enum(['started', 'healthy']),
  })).optional(),
  expose: z.array(strictObj({ port, hostPort: port.optional() })).optional(),
  consumes: strArr.optional(),
  ui: strictObj({
    group: z.string().optional(),
    order: z.number().optional(),
    size: z.enum(['s', 'm', 'l']).optional(),
    pinnedOperations: strArr.optional(),
    color: z.string().optional(),
    icon: z.string().optional(),
    hidden: z.boolean().optional(),
    widgets: z.array(z.string().min(1)).optional(),
  }).optional(),
  ...tunables,
});

const topSchema = strictObj({
  apiVersion: z.literal(API_VERSION, { message: `apiVersion must be "${API_VERSION}"` }),
  name: z.string().min(1),
  description: z.string().optional(),
  protocols: z.array(strictObj({
    ref: z.string(),
    version: semverOrLatest,
    allowDraft: z.boolean().optional(),
  }).superRefine((p, ctx) => {
    if (p.version === 'current' && p.allowDraft !== true) {
      ctx.addIssue({ code: 'custom', path: ['version'], message: 'version "current" (Designer working copy) requires allowDraft: true' });
    }
  })).optional(),
  compat: z.array(strictObj({
    serverName: z.string(),
    releaseRange: z.string(),
    protocol: z.string(),
    protocolVersion: z.string(),
  })).optional(),
  extends: z.union([z.string(), strArr]).optional(),
  conformance: strictObj({
    fixtures: z.array(strictObj({
      operation: z.string(),
      protocol: z.string().optional(),
      request: request.optional(),
    })).optional(),
    auth: strictObj({
      protocol: z.string().optional(),
      headers: strMap.optional(),
      ws: strictObj({ message: channelMessage, payload: jsonObject.optional() }).optional(),
    }).optional(),
    timeout: duration.optional(),
  }).optional(),
  run: strictObj({
    audit: strictObj({ onViolation: z.enum(['stop', 'warn']).optional() }).optional(),
    cleanupOnFailure: z.boolean().optional(),
    keepContainers: z.boolean().optional(),
    allowUnsafe: z.boolean().optional(),
    ttl: duration
      .refine((ms) => ms <= 24 * 3600000, { message: 'ttl must be at most 24h' })
      .optional(),
    idleTimeout: duration.optional(),
    archive: z.boolean().optional(),
    // Absent = disabled: issue a Run CA and inject it into every Target.
    tls: strictObj({ enabled: z.boolean().optional() }).optional(),
  }).optional(),
  defaults: strictObj(tunables).optional(),
  services: z.array(serviceSchema).optional(),
});

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

/**
 * Built-in defaults merged under every parsed config (durations in ms, memory in bytes).
 * @type {Record<string, unknown>}
 */
export const BUILTIN_DEFAULTS = deepFreeze({
  resources: { cpus: 2, memory: 2 * 1024 ** 3, memoryReservation: 256 * 1024 ** 2 },
  pidsLimit: 1024,
  healthcheck: { interval: 2000, timeout: 1000, retries: 3 },
  startupTimeout: 120000,
  failFast: true,
  restart: 'no',
  stopGracePeriod: 10000,
  proxy: { decisionHeader: true, upstreamTimeout: 30000 },
  simulation: {
    changeSensitivity: 'any',
    addedPolicy: 'simulate',
    changedPolicy: 'simulate',
    removedPolicy: 'reject',
    unknownPolicy: 'bypass',
    legacyPathPolicy: 'bypass',
    pendingPolicy: 'simulate',
    validateRequests: 'log',
    enforceAuth: false,
    scopePolicy: 'reject',
    stateful: false,
    rejectResponse: { rest: { status: 410 }, jsonrpc: { code: -32601 }, wsHandshake: { status: 404 } },
    changedClientPolicy: 'forward',
    changedPushPolicy: 'synthesize',
    strictTransform: false,
    enumMap: {},
    wsRejectClose: null,
    overrides: [],
    stubs: [],
    triggers: [],
  },
  capture: {
    maxBodyBytes: 65536,
    redact: [],
    redactDefaults: true,
    bodySampleRate: 1,
    fullBody: false,
    fullBodyMaxBytes: 10485760,
    loadSampleRate: 0.01,
  },
  strictMetadata: false,
  pullPolicy: 'never',
  run: {
    audit: { onViolation: 'stop' },
    cleanupOnFailure: true,
    keepContainers: false,
    allowUnsafe: false,
    ttl: 8 * 3600000,
    idleTimeout: 2 * 3600000,
    archive: true,
  },
  conformance: { timeout: 10000 },
  // Not merged into services: filled into simulation.faults / operationSettings[].faults when they are set.
  faults: { status: 503, rpcError: { code: -32000, message: 'injected fault' } },
  // Not merged into services: filled into tcp serves[].capture when it is set.
  tcpCapture: { payload: false, maxBytesPerDirection: 65536, decoder: null },
});

const isPlain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Deep merge: objects merge, arrays and scalars replace; undefined in b is skipped. Always clones. */
function deepMerge(a, b) {
  if (b === undefined) return clone(a);
  if (isPlain(a) && isPlain(b)) {
    const out = {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out[k] = deepMerge(a[k], b[k]);
    return out;
  }
  return clone(b);
}

function clone(v) {
  if (Array.isArray(v)) return v.map(clone);
  if (isPlain(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)]));
  return v;
}

function fmtPath(path) {
  let s = '';
  for (const seg of path) {
    if (typeof seg === 'number') s += `[${seg}]`;
    else s += s ? `.${String(seg)}` : String(seg);
  }
  return s;
}

const arr = (v) => (Array.isArray(v) ? v : []);
const obj = (v) => (isPlain(v) ? v : {});

/** Cross-field checks, run defensively on the raw input so they report alongside structural errors. */
function crossValidate(input, add) {
  const root = obj(input);
  const allowUnsafe = obj(root.run).allowUnsafe === true;
  const tlsEnabled = obj(obj(root.run).tls).enabled === true;
  const services = arr(root.services);
  const ids = new Map();
  services.forEach((s, i) => {
    const id = obj(s).id;
    if (typeof id !== 'string') return;
    if (ids.has(id)) add(`services[${i}].id`, `duplicate service id "${id}" (also services[${ids.get(id)}])`);
    else ids.set(id, i);
  });

  if (isPlain(obj(root.defaults).simulation) && root.defaults.simulation.triggers !== undefined) {
    add('defaults.simulation.triggers', 'triggers are only allowed on a service, not under defaults');
  }
  if (isPlain(obj(root.defaults).simulation) && root.defaults.simulation.operationSettings !== undefined) {
    add('defaults.simulation.operationSettings', 'operationSettings are only allowed on a service, not under defaults');
  }

  const tcpOwners = new Map(); // port -> first service index
  const graph = new Map();

  services.forEach((raw, i) => {
    const s = obj(raw);
    const base = `services[${i}]`;
    if (s.virtual !== true && (s.image === undefined || s.image === null || s.image === '')) {
      add(`${base}.image`, 'image is required unless virtual: true');
    }
    if (s.virtual === true && typeof s.replicas === 'number' && s.replicas > 1) {
      add(`${base}.replicas`, 'replicas > 1 is not allowed on a virtual service (it has no Target)');
    }
    if (!allowUnsafe) {
      if (Array.isArray(s.volumes) && s.volumes.length) add(`${base}.volumes`, 'volumes require run.allowUnsafe: true');
      if (s.privileged !== undefined && s.privileged !== false) add(`${base}.privileged`, 'privileged requires run.allowUnsafe: true');
      if (s.pidMode !== undefined) add(`${base}.pidMode`, 'pidMode requires run.allowUnsafe: true');
      if (s.dockerSocket !== undefined && s.dockerSocket !== false) add(`${base}.dockerSocket`, 'dockerSocket requires run.allowUnsafe: true');
    }

    arr(s.files).forEach((f, k) => {
      if (obj(f).from !== undefined) {
        add(`${base}.files[${k}].from`, '"from" must be resolved by the CLI before validation; use "content"');
      }
    });

    const servedPorts = new Set();
    arr(s.serves).forEach((sv, k) => {
      const e = obj(sv);
      if (Number.isInteger(e.port)) servedPorts.add(e.port);
      if (e.tls !== undefined && !tlsEnabled) {
        add(`${base}.serves[${k}].tls`, 'serves[].tls requires run.tls.enabled: true');
      }
      if (e.tls === 'terminate' && e.protocol === 'tcp') {
        add(`${base}.serves[${k}].tls`, 'tls terminate is only supported on HTTP-based serves; use passthrough for tcp');
      }
      if (e.protocol === 'tcp' && Number.isInteger(e.port)) {
        if (tcpOwners.has(e.port) && tcpOwners.get(e.port) !== i) {
          add(`${base}.serves[${k}].port`, `tcp port ${e.port} is served by more than one service`);
        } else if (!tcpOwners.has(e.port)) tcpOwners.set(e.port, i);
      }
    });

    arr(s.expose).forEach((ex, k) => {
      const e = obj(ex);
      if (e.hostPort !== undefined && !allowUnsafe) {
        add(`${base}.expose[${k}].hostPort`, 'hostPort requires run.allowUnsafe: true');
      }
      if (Number.isInteger(e.port) && !servedPorts.has(e.port)) {
        add(`${base}.expose[${k}].port`, `port ${e.port} is not declared in this service's serves`);
      }
    });

    arr(s.consumes).forEach((c, k) => {
      if (typeof c === 'string' && !ids.has(c)) add(`${base}.consumes[${k}]`, `unknown service "${c}"`);
    });

    const deps = [];
    arr(s.dependsOn).forEach((d, k) => {
      const name = obj(d).service;
      if (typeof name !== 'string') return;
      if (!ids.has(name)) add(`${base}.dependsOn[${k}].service`, `unknown service "${name}"`);
      else deps.push({ name, k });
    });
    if (typeof s.id === 'string') graph.set(s.id, deps);
  });

  // External egress ports must not collide with a serve port of another service (the peer egress listener wins).
  services.forEach((raw, i) => {
    arr(obj(obj(raw).egress).allow).forEach((rule, j) => {
      if (typeof rule !== 'string') return;
      const r = parseEgressRule(rule);
      if (r.error) return;
      for (const port of r.ports) {
        const peer = services.find((o, n) => n !== i && arr(obj(o).serves).some((sv) => obj(sv).port === port));
        if (peer) {
          add(`services[${i}].egress.allow[${j}]`,
            `port ${port} is also served by ${obj(peer).id}; use another port for the external host`);
          break;
        }
      }
    });
  });

  // Cycle detection (DFS with colors); report once per cycle at the edge that closes it.
  const state = new Map();
  const stack = [];
  const visit = (id) => {
    state.set(id, 1);
    stack.push(id);
    for (const { name, k } of graph.get(id) || []) {
      if (state.get(name) === 1) {
        const cyc = [...stack.slice(stack.indexOf(name)), name].join(' -> ');
        add(`services[${ids.get(id)}].dependsOn[${k}].service`, `dependsOn cycle detected: ${cyc}`);
      } else if (!state.has(name)) visit(name);
    }
    stack.pop();
    state.set(id, 2);
  };
  for (const id of graph.keys()) if (!state.has(id)) visit(id);
}

const withFaultDefaults = (f) => deepMerge(BUILTIN_DEFAULTS.faults, f);

/** latency/faults replace (not merge) the defaults-level value; faults get status/rpcError defaults. */
function normalizeSimulation(sim, dv, sv) {
  const lat = sv.latency ?? dv.latency;
  if (lat === undefined) delete sim.latency;
  else sim.latency = clone(lat);
  const faults = sv.faults ?? dv.faults;
  if (faults === undefined) delete sim.faults;
  else sim.faults = withFaultDefaults(faults);
  if (Array.isArray(sim.operationSettings)) {
    sim.operationSettings = sim.operationSettings.map((o) => (
      o.faults === undefined ? o : { ...o, faults: withFaultDefaults(o.faults) }));
  }
}

/** Validation warnings (not errors), computed on the raw input. */
function collectWarnings(input) {
  const warnings = [];
  arr(obj(input).services).forEach((raw, i) => {
    arr(obj(raw).serves).forEach((sv, k) => {
      if (obj(obj(sv).capture).payload === true) {
        warnings.push({
          code: 'tcp-payload-unmasked',
          path: `services[${i}].serves[${k}].capture.payload`,
          message: 'raw TCP payload capture is enabled; JSON-path masking (capture.redact) cannot apply to raw bytes',
        });
      }
      if (obj(sv).tls === 'passthrough') {
        warnings.push({
          code: 'tls-passthrough-uninspected',
          path: `services[${i}].serves[${k}].tls`,
          message: 'tls: passthrough relays encrypted bytes; no HTTP decisions, validation or body capture apply on this serve',
        });
      }
    });
    const hosts = arr(obj(obj(raw).egress).allow).filter((h) => typeof h === 'string');
    if (hosts.length) {
      warnings.push({
        code: 'external-egress',
        path: `services[${i}].egress.allow`,
        message: `the service may reach external hosts: ${hosts.join(', ')}`,
      });
    }
  });
  return warnings;
}

function applyDefaults(data) {
  const defaults = obj(data.defaults);
  const config = {
    ...data,
    run: deepMerge(BUILTIN_DEFAULTS.run, data.run),
    conformance: deepMerge(BUILTIN_DEFAULTS.conformance, data.conformance),
    protocols: data.protocols ?? [],
    compat: data.compat ?? [],
  };
  config.services = arr(data.services).map((svc) => {
    const out = { ...svc };
    for (const key of TUNABLE_KEYS) {
      let dv = defaults[key];
      const sv = svc[key];
      if (key === 'healthcheck' && isPlain(dv) && isPlain(sv)) {
        // A service's probe kind replaces the one inherited from defaults.
        dv = { ...dv };
        if (sv.http) delete dv.tcp;
        if (sv.tcp) delete dv.http;
      }
      out[key] = deepMerge(deepMerge(BUILTIN_DEFAULTS[key], dv), sv);
      if (key === 'simulation') normalizeSimulation(out.simulation, obj(dv), obj(sv));
    }
    out.virtual = svc.virtual === true;
    out.env = svc.env ?? {};
    out.files = svc.files ?? [];
    out.serves = (svc.serves ?? []).map((sv) => (
      isPlain(sv.capture) ? { ...sv, capture: deepMerge(BUILTIN_DEFAULTS.tcpCapture, sv.capture) } : sv));
    out.dependsOn = svc.dependsOn ?? [];
    out.expose = svc.expose ?? [];
    out.consumes = svc.consumes ?? [];
    out.metadataOverride = svc.metadataOverride === true;
    return out;
  });
  return config;
}

/**
 * Validates and normalizes a raw simulation config object.
 * @param {unknown} input Raw config (already parsed from YAML/JSON).
 * @returns {{ ok: boolean, config: object | null, errors: Array<{ path: string, message: string }>,
 *   warnings: Array<{ code: string, path: string, message: string }> }}
 *   ok is true when there are no errors; config is the normalized config (null when invalid);
 *   warnings never make the config invalid (codes 'tcp-payload-unmasked', 'external-egress',
 *   'tls-passthrough-uninspected').
 */
export function parseConfig(input) {
  const errors = [];
  const seen = new Set();
  const add = (path, message) => {
    const key = `${path}\u0000${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    errors.push({ path, message });
  };

  if (!isPlain(input)) {
    add('', 'config must be an object');
    return { ok: false, config: null, errors, warnings: [] };
  }
  const warnings = collectWarnings(input);

  const res = topSchema.safeParse(input);
  if (!res.success) {
    for (const issue of res.error.issues) {
      if (issue.code === 'unrecognized_keys') {
        for (const k of issue.keys) add(fmtPath([...issue.path, k]), LOCAL_REFS[k] ?? `unknown field "${k}"`);
      } else {
        add(fmtPath(issue.path), issue.message);
      }
    }
  }
  crossValidate(input, add);

  if (errors.length) return { ok: false, config: null, errors, warnings };

  const config = applyDefaults(res.data);
  config.services.forEach((s, i) => {
    if (s.resources.memoryReservation > s.resources.memory) {
      add(`services[${i}].resources.memoryReservation`, 'memoryReservation must not exceed memory');
    }
  });
  if (errors.length) return { ok: false, config: null, errors, warnings };
  return { ok: true, config, errors: [], warnings };
}

/**
 * JSON Schema of the config as it is written (durations and memory sizes as strings), for tools and AI assistants.
 * Cross-field rules (see crossValidate) are not part of it: parseConfig stays the authority.
 * @returns {object}
 */
export function configJsonSchema() {
  return z.toJSONSchema(topSchema, { io: 'input', unrepresentable: 'any' });
}
