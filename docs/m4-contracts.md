# M4 contracts (후속, P2)

Authoritative shapes for every M4 task (PRD §13.3 AC-P2-1~12, decisions §14.2 Q9~Q13). Section ids (`§X.n`) are
referenced by the task prompts. When a detail is not listed here, read the existing code; never guess the other side
of a boundary. Existing names, signatures and behaviour stay unchanged unless a section says otherwise: a config that
uses no M4 key must produce the same plans, events and API answers as M3 (AC-P2-12).

## §E Existing code facts (M3 state, read before changing anything)

- **M3 contracts still hold**: docs/m3-contracts.md §E/§C/§P/§X/§S describe the code M4 extends (event model,
  control channel, ingest API, controller, scenarios, conformance, bodies/GridFS `event_bodies` with `bodyRef
  { fileId, size, sha256 }`, archives, secrets (`ctx.secrets.encrypt/decrypt/maskRun`, `ENC_PREFIX`), stream hub).
- **Config schema** (`packages/shared/src/config-schema.js`, zod `strictObj`): `serveEntry` has `capture { payload,
  maxBytesPerDirection }` for tcp serves only; service has no `replicas`/`egress`; `run` has `audit, cleanupOnFailure,
  keepContainers, allowUnsafe, ttl, idleTimeout, archive`; `capture` tunable has `maxBodyBytes, redact,
  redactDefaults, bodySampleRate, fullBody, fullBodyMaxBytes`. `BUILTIN_DEFAULTS.tcpCapture = { payload: false,
  maxBytesPerDirection: 65536 }`. Parse results carry `warnings[]` (`{ code, path, message }`).
- **Topology** (`server/runs/topology.js` `planTopology`): per service `networks.svc = { name, proxyIp, targetIp }`
  (svc /26: gateway start+1, proxy start+2, target start+3), `containers.target` = `airsim_<run>_<svc>`,
  `targetAlias: 'target'`, `egress: [{ port, mode: 'tcp'|'http'|'protocol', destinations: [{ serviceId, simIp, port }] }]`,
  `proxyAliasesOnSvc` = other service ids (the Target reaches peers by name through its proxy's svc IP).
- **Controller** (`server/runs/controller.js`): `targetSpec(rt, s)` builds one Target (`network { name, ip:
  svcNet.targetIp, aliases: ['target'] }`, `dns: [svcNet.proxyIp]` when `config.dnsStub`); `createTarget` →
  `services.docker.targetId`; health/audit/restart/swap/log collection all assume ONE target id. Proxy env includes
  `AIRSIM_RUN_ID|SERVICE_ID|TOKEN|INGEST_URL|MODE|SUBNETS|SPOOL_DIR|DNS_STUB|RING_SIZE|HEARTBEAT_MS`;
  `docker.putFiles(id, tar)` exists (used for `files`). DNS stub names: `prepare.js dnsStubNames(topology, serviceId)`
  → `{ <serviceId>: proxySvcIp }` stored in `plan.system.dnsStub.names`.
- **Docker adapter** errors: every engine error is `HttpError(502, 'docker-error', msg, { engineStatus })`; read
  `err.details?.engineStatus` (never `err.statusCode`). Fakes in tests must throw that shape.
- **Proxy** (`packages/proxy/src`): `main.js` `createControlHandlers(ctx)` handles `plan.updated, flush, probe.meta,
  conform.run, scenario.run, swap.begin, swap.end, ws.inject, shutdown`; ack = handler return value. `deps = { cfg,
  ips, plan, matcher, validator, capture, swapping (liveRefs), ingest, metrics, targetHost }`. Listeners:
  `startIngress` (node:http on sim+ctl IPs), `startEgress` (svc IP, Host-based destination choice), `startTcpRelay`
  (`tcp.js`: `capture.tcpOpen({ direction, peer, payload })` → rec `{ event, opened(), payloadAdd(dir, buf),
  finishPayload(), setError, close(reason, { bytesIn, bytesOut }) }`, `dir` 'in' = client→server), `startDnsStub`
  (`dns.js`: `namesOf(plan)`, `answerQuery(query, names)`, NXDOMAIN + `blockedEvent` `kind:'dns'`,
  `decisionReason/error.code 'egress-blocked'`). `ws.js` `injectMessage({ connectionId, message, payload })`,
  `openConnectionIds()`. `driver.js` `runConformance(job, deps)`, `runScenario(job, deps)` → `{ results, vars }`.
  `capture.js` `createCapture(plan)` → `{ startHttp, tcpOpen, startEvent, openConnection, peerOf, traceId,
  maskHeaders }`; masked header values look like `Bearer ****abcd` / `****` (see `maskHeaders`).
  The proxy is bundled with esbuild (`packages/proxy/build.mjs`) into the image: npm deps are bundled.
- **Scenarios** (`server/scenarios/index.js`): `POST /api/sim/runs/:runId/scenarios { scenario }` → 202 `{ reportId }`
  (`sc-<uuid>`), control `{ type: 'scenario.run', reportId, job }` to the driver, report in `reports`
  (`kind:'scenario'`, `status`, `results[]`, `summary`), hub `scenario.finished { reportId, scenario, status, summary }`.
  GUI shows scenario reports in `ConformancePage.jsx`.
- **Hub events** (`server/stream/hub.js`): `run.status { runId, status, reason }` (cleanup frames repeat the final
  status with `leftovers`), `conformance.finished { reportId, ... }`, `scenario.finished`, `alert { kind:
  'target-update', serviceId, protocolId, current, available }` (catalog/watcher.js), `layout.updated`. In-process
  listeners wrap `hub.publish` (see `readiness/index.js attach()`); M4 adds `hub.on(fn)` instead (§S4).
- **Baselines** (`server/baselines/index.js`, routes `baselines.js`): docs `{ name, description, maintainers[],
  revision, ... }`, audit actions `baseline.create|save|update|delete`; `canMaintain(user, doc)`. A run created from a
  baseline stores `run.baseline = { name, revision }`.
- **CLI** (`packages/cli`): `COMMANDS` in `bin/airsim.js`; `src/commands/<name>.js` export `run(args, ctx)`;
  `ctx.api = createApi()` → `{ server, get, post, put, delete, del, download, ... }` with bearer token from
  `AIRSIM_TOKEN` / user config. Exit codes: 0 ok, 1 error, 2 usage, 7 quota, 8 assertion.
- **GUI**: React 19 pages in `client/src/pages`; `LogsPage.jsx` holds the event list AND the detail drawer (tabs
  incl. `payload` for tcp); `BaselinesPage.jsx` `BaselineDetail`; `RunDashboardPage.jsx`; `ServicePage.jsx`.

## §D Dependencies and images (installed by the orchestrator BEFORE the run; workers have no network)

- `packages/protocol-server`: `@modelcontextprotocol/sdk` (MCP server, Streamable HTTP), `node-forge` (Run CA and
  leaf certificates; Node has no X.509 writer).
- `packages/cli`: `@modelcontextprotocol/sdk` (stdio bridge).
- `packages/proxy`: `bson` (MongoDB OP_MSG decoding; already in node_modules via mongodb).
- Docker images pulled: `redis:7`, `postgres:16` (plus the existing `mongo:7`).
- No task edits package.json / package-lock.json.

## §C Config (packages/shared/src/config-schema.js)

| Key | Level | Type / rule | Default |
| --- | --- | --- | --- |
| `services[].replicas` | service | int 1..8. Error when `virtual: true` and replicas > 1 | 1 |
| `services[].egress.allow` | service | array of `host` or `host:port`. host = DNS name (labels `[a-z0-9-]`, ≥ 2 labels) or `*.` + name with ≥ 2 labels. Errors: `*` alone, IP literal (v4/v6), `localhost`, names ending `.local`/`.internal` except `host.docker.internal` (allowed only with server `SIM_EGRESS_ALLOW_PRIVATE=true`, checked by the server, §S7). port 1..65535; no port = 80 and 443 | — |
| `serves[].http2` | serve (non-tcp) | boolean: proxy → Target uses h2c | false |
| `serves[].tls` | serve | `'terminate'` (clients use TLS, proxy terminates, Target speaks plain) or `'passthrough'` (Target serves its own TLS; proxy relays L4 and records SNI). Requires `run.tls.enabled: true` (error otherwise) | — |
| `run.tls.enabled` | run | boolean: issue a Run CA and inject it into every Target | false |
| `serves[].capture.decoder` | serve (tcp) | `'mongodb'` \| `'redis'` \| `'postgres'` (tcp serves only, like `payload`) | — |
| `capture.loadSampleRate` | tunable | number 0..1: share of load-mode events kept (§X4) | 0.01 |

Warnings (parse result `warnings[]`, never invalid): `external-egress` (path `services[i].egress.allow`) listing the
hosts; `tls-passthrough-uninspected` for `serves[].tls: 'passthrough'` (no HTTP decisions on that serve).
`BUILTIN_DEFAULTS.tcpCapture` gains `decoder: null`; `capture.loadSampleRate` default 0.01.

## §P Plan additions (server/compiler/plan.js + controller → proxy)

- tcp ingress listener `capture` gains `decoder` (from the tcp serves entry, default null).
- `plan.capture.loadSampleRate` (merged tunable, default 0.01).
- ingress listeners (non-tcp) gain `http2: boolean` (from `serves[].http2`) and `tls: 'terminate'|'passthrough'|null`.
- egress entries (topology) gain `tls: 'terminate'|'passthrough'|null` per destination port: when the destination
  serve has `tls`, the caller's egress listener on that port speaks TLS to the Target (§X7).
- `plan.system.externalEgress = { allow: [{ host, ports: [int] }], allowPrivate: boolean }` when the service has
  `egress.allow` (controller fills it like `system.dnsStub`; kept across recompiles like dnsStub).
- `plan.system.dnsStub.names` additionally maps every allowed external host (wildcards kept as `*.example.com`) to the
  proxy svc IP; a service with `egress.allow` gets the DNS stub even when `SIM_DNS_STUB` is off.
- Plans without these keys are byte-identical to M3 plans (golden compiler tests stay green).

## §V Event fields (proxy → ingest → events collection; GUI and query read them)

- `kind: 'tcp-message'` (one per decoded command/response pair): common fields like tcp events (`runId, serviceId,
  direction, peer, traceId` = the connection's traceId, `ts`, `endTs`, `decision: 'passthrough'`), plus
  `tcpMessage: { connectionEventId, seq, direction: 'in'|'out', command, summary, document?, rows?, error? }`.
  `command`: mongodb `find|insert|update|delete|aggregate|<first key>`; redis upper-case command (`SET`); postgres
  `query`/`parse`/`execute`. `summary` ≤ 200 chars, e.g. `find products (1 doc)`, `SET user:1 (OK)`,
  `SELECT 3`. `document` ≤ 16 KiB JSON (BSON → EJSON relaxed; redis reply; postgres query text), redacted with
  `capture.redact` paths (`****`). `rows` (postgres CommandComplete count). Per connection at most 1000 messages
  (then `tcp.decoder.status: 'capped'`).
- tcp connection event: `tcp.decoder = { name, status: 'ok'|'fallback'|'capped', messages, error? }` when a decoder ran.
  `fallback` = the stream could not be decoded (TLS bytes, bad frame): no more tcp-message events for the connection,
  raw payload capture (if enabled) continues unchanged.
- `replayOf: <eventId>` and `decidedBy` as normal on replayed requests (§X3); `request.headers` never contain
  `x-air-replay-of`.
- `target: { replica: int, host: string }` on every ingress event that reached a Target when the service has
  replicas > 1 (absent otherwise).
- `http: { version: '1.1'|'2' }` on http/jsonrpc ingress events when the request was HTTP/2 (absent for 1.1 to keep
  M3 shapes).
- `tls: { sni, version, mode: 'terminate'|'passthrough' }` on events of TLS listeners; failure: `kind: 'tcp'`,
  `error.code 'tls-handshake-failed'`.
- External egress: HTTP → `kind:'http'`, `direction:'egress'`, `peer.to: 'external:<host>'`, `decision:
  'passthrough'`; HTTPS → `kind:'tcp'`, `peer.to: 'external:<host>'`, `tls.sni`; private-address refusal →
  `error.code 'egress-private-blocked'`.
- `load: { reportId }` on events of load-mode requests (§X4).

## §X Proxy behaviour

- **§X1 Decoders** (`packages/proxy/src/decoders/{index,mongodb,redis,postgres}.js`): `createDecoder(name, opts)` →
  `{ push(dir, buf) → Message[], end() → Message[], status, error }`; pure, incremental (frames split across chunks),
  never throws (bad input → `status 'fallback'`). `Message = { dir, command, summary, document?, rows?, error? }`,
  requests and their responses paired in order (mongodb by `requestID/responseTo`, redis/postgres FIFO).
  `index.js`: `DECODERS = ['mongodb','redis','postgres']`, `createDecoder`, `redactDocument(doc, paths)`.
- **§X2 tcp-message wiring** (`tcp.js`, `capture.js`): when the listener `capture.decoder` is set, the relay feeds
  every chunk (not only the first 64 KiB) to the decoder and enqueues one `tcp-message` event per completed pair
  (`capture.tcpMessage(rec, message)` builds it); the connection close event gets `tcp.decoder`.
- **§X3 Replay** (control `{ type: 'replay', requestId, eventId, request }`): `request = { kind: 'http'|'ws-message',
  method, path, query, headers, bodyBase64?, wsDirection?, connectionId?, message?, payload? }` built by the server
  (§S1). HTTP/JSON-RPC: the proxy sends the request to its own ingress listener (sim IP, original port) with header
  `x-air-replay-of: <eventId>`; capture strips that header and sets `replayOf`. WS: `wsDirection 'server'` →
  `injectMessage`; `'client'` → `replayToTarget({ connectionId, payload })` (new export of ws.js) sends the frame to
  the Target over the open connection (`409`-style ack error `connection-not-found`). Ack `{ ok: true, eventId }`
  (the new event's id) or error text `replay-failed: <reason>`.
- **§X4 Load mode** (driver `runLoad(job, deps)` in driver.js; control `{ type: 'scenario.run', reportId, job }` with
  `job.load = { concurrency, durationMs, progressMs: 1000 }`; control `{ type: 'scenario.stop', reportId }`): N
  workers repeat `runScenario`-style iterations until the duration ends or stop; every request carries header
  `x-air-load: <reportId>`. Every `progressMs` the driver POSTs ingest `/ingest/v1/load/progress { reportId,
  elapsedMs, iterations, requests, errors, rps }`. Ack result `{ load: { iterations, requests, errors, durationMs,
  steps: [{ step, operation, count, errors, p50, p95, p99 }], decisions: { bypass, simulate, ... } }, results: [] }`
  (latencies ms). Capture (all proxies): an event whose request has `x-air-load` gets `load: { reportId }` and is
  enqueued only with probability `plan.capture.loadSampleRate`, except status ≥ 400, decision reject, validation
  violations or errors (always kept). Metrics/heartbeat counters count every request.
- **§X5 Replicas**: env `AIRSIM_TARGET_HOSTS` = JSON array of Target IPs (absent → `[targetHost]`). New
  `packages/proxy/src/targets.js` `createTargetPool(hosts)` → `{ pick() → { host, replica }, markDown(replica, ms),
  size }`: round-robin over healthy replicas; a connect error (ECONNREFUSED/EHOSTUNREACH before any byte was sent)
  marks the replica down for 5 s and the request is retried once on the next replica. Used by ingress HTTP forward,
  JSON-RPC forward, WS upgrade and tcp ingress relay. Events get `target` (§V) when `size > 1`. Health probes keep
  using the first healthy replica.
- **§X6 h2c**: ingress listeners accept HTTP/1.1 and HTTP/2 prior knowledge on the same port (peek the 24-byte
  preface `PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n`, hand the socket to an `http2.createServer()` or the existing http
  server via `emit('connection')`). HTTP/2 requests go through the same handler (compat API) and decisions;
  `http.version '2'` on events. Upstream uses h2c (`http2.connect`) only when the listener `http2` is true.
- **§X7 TLS**: files mounted by the controller at `/run/airsim/tls/` (§S6): `ca.pem`, `<serviceId>.pem` +
  `<serviceId>-key.pem` for every TLS-terminate service the proxy fronts. Egress listener on a port whose `tls` is
  `terminate` is a `tls.Server` (SNI → cert of the destination serviceId, default the first); after termination the
  request follows the normal egress path (plain HTTP to the destination proxy). Ingress ctl (expose) listener of a
  `terminate` serve also speaks TLS. `passthrough` serves are relayed L4 like tcp (SNI recorded from the
  ClientHello, `tls.mode 'passthrough'`). Handshake failure → `tls-handshake-failed` tcp event.
- **§X8 External egress**: when `plan.system.externalEgress` exists the proxy listens on the svc IP for every allowed
  port not already used; per connection it peeks the first byte: `0x16` → TLS: read SNI, must match an allowed host
  (exact or `*.` suffix) and port, then L4-relay to `<sni>:<port>` via the default route (ctl network); otherwise
  HTTP: Host header must match, relay the request (keep-alive per request) and record an `http` egress event with
  bodies like other egress events. Before connecting the proxy resolves the name (node:dns) and refuses
  private/loopback/link-local addresses (`egress-private-blocked`) unless `allowPrivate`. Not allowed → close and a
  `dns`-style `egress-blocked` event. DNS stub answers allowed names (wildcards) with the svc IP.
- **§X9 Proxy env** (config.js `loadProxyConfig`): `AIRSIM_TARGET_HOSTS` (JSON array), `AIRSIM_TLS_DIR` (default
  `/run/airsim/tls` when present), `AIRSIM_EGRESS_ALLOW_PRIVATE` ('1'). Unknown/absent → M3 behaviour.

## §S Server

- **§S1 Replay** (`server/replay/index.js` `createReplay(ctx)` → `{ replay(runId, eventId, { user }) }`; route
  `POST /api/sim/runs/:runId/events/:eventId/replay` → 200 `{ eventId: <new>, replayOf, skippedHeaders: [names] }`):
  owner/admin only (403 `forbidden`); run must be `running|degraded` (409 `run-not-running`; imported/archived runs
  too); event kinds `http`, `jsonrpc`, `jsonrpc-batch` (direction ingress) and `ws-message` (409
  `not-replayable` otherwise). Masked headers (value containing `****`) and hop-by-hop headers are dropped and listed
  in `skippedHeaders`. Body: inline body when not truncated; else the full body from `ctx.bodies` (bodyRef) when
  present; else 409 `body-truncated`. Control send to the event's service proxy (`ctx.ingest.control.send(runId,
  serviceId, { type: 'replay', eventId, request })`, timeout 15 s → 504 `replay-timeout`). Audit `event.replay`.
- **§S2 Load** (`server/scenarios/index.js` + routes): `POST /:runId/scenarios { scenario, load?: { concurrency,
  duration } }` (`duration` like config durations, e.g. `60s`, max 30 min). `concurrency` 1..`SIM_LOAD_MAX_CONCURRENCY`
  (default 50) else 400 `load-invalid`. Report `kind: 'scenario'`, `mode: 'load'`, `load` = driver ack load object,
  `status: 'passed'` when errors = 0 else `'failed'`; `stopped: true` when stopped. `POST
  /:runId/scenarios/:reportId/stop` → 202 (control `scenario.stop`). Ingest `POST /ingest/v1/load/progress` (proxy
  token of the driver) → hub `load.progress { reportId, elapsedMs, iterations, requests, errors, rps }`. One load
  test per run at a time (409 `load-running`).
- **§S3 MCP** (`server/mcp/index.js` `createMcpTools(ctx)` → `[{ name, description, inputSchema (zod), handler(args,
  { user }) }]`; `server/routes/mcp.js` Streamable HTTP at `POST|GET|DELETE /api/sim/mcp`, stateless, behind the normal
  auth middleware (PAT/service token; local mode loopback only)). Tools (results are JSON text content):
  `sim_list_runs { status?, limit? }` → runs list as `GET /runs`; `sim_get_run { runId }`; `sim_start_run { config?
  (object), baseline?, name? }` → `{ runId }` (same validation/capacity/quota as POST /runs); `sim_stop_run { runId }`
  (canControlRun); `sim_query_events { runId, filter?: { service, direction, decision, kind, trace, operation },
  limit? (≤ 200) }` → `{ items }` with bodies; `sim_get_coverage { runId, serviceId? }`; `sim_preview_plan { config }`
  → plan preview as `POST /api/sim/plans/preview` (routes/plans.js). Secrets masked exactly like the REST answers (`ctx.secrets.maskRun`).
- **§S4 Notify** (`server/notify/index.js` `createNotifier(ctx)` → `{ start(), stop(), notify(kind, data) }`;
  `hub.on(fn)` added to hub.js: `fn(runId, type, data)` called after every publish, returns an unsubscribe):
  events → kinds: `run.status failed` (`run-failed`), `conformance.finished` with failed > 0 (`conformance-failed`),
  baseline save/update (`baseline-changed`, published by the baselines routes as hub global `baseline.changed { name,
  revision, actor }`), `alert target-update` (`protocol-update`). Target webhook = `baseline.notify.slack.webhook` of
  the run's baseline (`run.baseline.name`) or of the changed baseline. Payload `{ text, blocks: [{ type: 'section',
  text: { type: 'mrkdwn', text } }] }` (Korean, includes run id/name, link `${PUBLIC_URL}/#/runs/<id>`). Dedupe key
  `<kind>:<runId|baseline>:<reportId|revision|protocol@available>` kept 24 h; 3 retries (1 s, 4 s, 16 s); final failure
  → audit `notify.failed`. Baseline API: `PUT /api/sim/baselines/:name/notify { slack: { webhook: string|null } }`
  (maintainer/admin, audit `baseline.notify`), stored encrypted (`ctx.secrets.encrypt`); `GET` baseline returns
  `notify.slack.webhook` decrypted for maintainers/admin and `MASK` otherwise. Webhook URL must be https (tests may
  use http only when `SIM_NOTIFY_ALLOW_HTTP=true`).
- **§S5 Replicas** (controller): N Targets `airsim_<run>_<svc>` (replica 0, unchanged name) and `..._<svc>-r<i>`;
  IPs svc start+3+i; aliases: replica 0 keeps `target`. `services.docker.targetIds[]` (+ `targetId` = replica 0),
  `services.replicas = [{ replica, containerId, ip, state, restarts }]`. Health: service `healthy` when all replicas
  are healthy, `degraded` when some are, `unhealthy` when none. Audit/restart/stop/prune/log collection iterate all
  replicas; capacity reservation × replicas; `restartService` restarts all. Swap of a service with replicas > 1 →
  422 `swap-replicas-unsupported`. Proxy env `AIRSIM_TARGET_HOSTS` when replicas > 1.
- **§S6 TLS / Run CA** (`server/tls/index.js` `createRunTls()` → `{ ca: { certPem }, issue(names) → { certPem,
  keyPem }, dispose() }` with node-forge, RSA 2048, CA valid 2 days, leaf SAN = DNS names): when `run.tls.enabled`
  the controller creates one CA per run in memory (never stored in Mongo, logs, exports or archives); puts
  `/etc/airsim/ca.pem` into every Target (putFiles) with env `NODE_EXTRA_CA_CERTS=/etc/airsim/ca.pem`,
  `AIRSIM_CA_FILE=/etc/airsim/ca.pem`, and `SSL_CERT_FILE=/etc/airsim/ca.pem` only for services without
  `egress.allow` (it would replace the public trust store); puts `/run/airsim/tls/{ca.pem,<svc>.pem,<svc>-key.pem}`
  into every proxy that fronts a terminate service (its own ingress, and callers' egress); disposes on stop. After a
  server restart, running TLS runs keep working (files are in the containers); new TLS swaps then fail with 409
  `tls-ca-unavailable`.
- **§S7 External egress (server)**: controller fills `plan.system.externalEgress` and DNS names (§P); the server
  rejects `host.docker.internal` / private names unless `SIM_EGRESS_ALLOW_PRIVATE=true` (400 `config-invalid`, path
  `services[i].egress.allow[j]`); run doc `externalEgress: [{ serviceId, hosts }]`; audit `run.external-egress` at
  start; proxy env `AIRSIM_EGRESS_ALLOW_PRIVATE=1` when allowed.
- **§S8 Server env** (config.js): `SIM_LOAD_MAX_CONCURRENCY` (50), `SIM_LOAD_MAX_DURATION` (`30m`),
  `SIM_EGRESS_ALLOW_PRIVATE` (false), `SIM_NOTIFY_ALLOW_HTTP` (false), `SIM_MCP_ENABLED` (true).

## §W Wiring done by `server-wiring-m4` (feature tasks fill these files; they do not edit app.js / index.js / config.js)

Stub modules (JSDoc signatures from §S, stubs return `null`/no-op or throw `HttpError(501, 'not-implemented')`):
`server/replay/index.js`, `server/notify/index.js`, `server/mcp/index.js`, `server/tls/index.js`. Routers:
`server/routes/replay.js` (run-scoped, mounted before the runs router), `server/routes/mcp.js` (`/api/sim/mcp`),
`server/routes/notify.js` (`/api/sim/baselines/:name/notify`, mounted before the baselines router),
`server/routes/ingest-load.js` (ingest app `/ingest/v1/load/progress`). ctx members `ctx.replay`, `ctx.notifier`
(start/stop in the server lifecycle), `ctx.mcp`; `hub.on` exists (no-op subscribers list) — implemented here because
several tasks use it. Config keys of §S8. The wiring test asserts mounting only: every new path answers something
other than the `/api` catch-all 404 and 405, the modules export the documented names. It never asserts 501.

## §L CLI

- `airsim replay <runId> <eventId> [--json]` → POST replay; prints new event id and skipped headers.
- `airsim scenario run <runId> <file> [--service] [--load --concurrency N --duration 60s]`: load mode prints progress
  (SSE `load.progress` via `/api/sim/runs/:id/stream`, or polling the report every 2 s) and the final table (step,
  count, errors, p50/p95/p99); exit 0 when the report passed, 8 when failed. `airsim scenario stop <runId> <reportId>`.
- `airsim mcp`: stdio MCP server that forwards `tools/list` and `tools/call` to the server's `/api/sim/mcp` with the
  CLI token (SDK `Client` + `StreamableHTTPClientTransport` on the server side, `Server` + `StdioServerTransport` on
  stdin/stdout). Nothing else is printed to stdout.
- args.js options: `load` (boolean), `concurrency` (string), `duration` (string).

## §G GUI (render tests with recorded fixtures, harness.js)

- Logs drawer (`LogsPage.jsx`): "Replay" button for replayable events (owner/admin, running run) → shows the new
  event link and skipped headers; `tcp-message` rows show `command`/`summary`; the tcp connection drawer gets a
  "메시지" tab listing its tcp-messages (query `connectionId=<connection event id>` is not available for tcp: use
  `kind=tcp-message&trace=<traceId>`); badges for `http.version 2`, `tls`, `target.replica`, `replayOf`, `load`.
  Fixtures `fixtures/logs-m4.json` from `record-logs-m4.mjs`.
- Conformance page scenario section: load reports show iterations, rps, error rate, per-step p50/p95/p99 and live
  `load.progress`; "중지" button for a running load test. Fixtures `fixtures/load-m4.json`.
- Baselines page detail: "알림" panel to set/clear the Slack webhook (maintainers; others see the mask).
  Fixtures `fixtures/notify-m4.json`.
- Run dashboard / service page: "외부 egress" badge with the allowed hosts; replica count and per-replica state on the
  service card and ServicePage container tab; TLS badge on TLS serves. Fixtures `fixtures/run-m4.json`.

## §T Golden fixtures added by `fixtures-m4`

- module-stub: `POST /__mongo { op: 'find'|'insert', collection, filter?, docs? }` (minimal OP_MSG client over
  `MONGO_URL` host:port, bson bundled), `POST /__redis { cmd: ['SET','k','v'] }` (RESP over `REDIS_ADDR`),
  `POST /__pg { sql }` (startup + simple query over `PG_ADDR`, trust auth). `GET /__whoami` → `{ hostname }`.
- web-client: `/call` accepts `base` (e.g. `https://store-api:8443`) and `http2=1` (h2c prior knowledge via
  `http2.connect`); TLS verification stays on (Node honours `NODE_EXTRA_CA_CERTS`).
- configs: `tcp-decoders.yaml` (store-api + store-db mongo:7 decoder mongodb + cache redis:7 decoder redis + pg
  postgres:16 `POSTGRES_HOST_AUTH_METHOD=trust` decoder postgres), `replicas.yaml` (store-api replicas 3),
  `tls.yaml` (run.tls.enabled, store-api serve `tls: terminate` on 8443), `egress-allow.yaml` (store-web
  `egress.allow: ["host.docker.internal:<port from env EXT_PORT>"]`).

## §K Spike (M4-C, before network tasks)

`spikes/m4-network/` scripts + `RESULTS.md` on macOS Docker Desktop: (1) h2c preface sniffing and http/1.1 on one
port inside the proxy image; (2) node-forge CA + leaf, Node client in a container trusting it via
`NODE_EXTRA_CA_CERTS` through a peer alias; (3) a Target with `dns` = proxy stub resolving `host.docker.internal` and
an allowed external name to the proxy svc IP (does Docker Desktop's /etc/hosts entry bypass the stub?), proxy relaying
to the host over the ctl network, SNI peek + L4 relay. The network tasks follow RESULTS.md; if an approach fails the
spike documents the replacement and the contract deviation.

## §K2 Spike results (spikes/m4-network/RESULTS.md, 43/43 on macOS Docker Desktop 29.8.2) — these override §S6/§X6/§X7/§X8 where they differ

- **TLS files in proxies (§S6/§X7)**: the proxy rootfs is read-only and the engine refuses `putFiles` into
  `/run/airsim/tls` (also tmpfs paths). Mount a named volume `airsim_<run>_<svc>_tls` at `/run/airsim/tls` (labels and
  removal like the spool volume, add it to `spoolVolumesOf`-style cleanup), and put the files after create / before
  start with archive path `/run/airsim/tls` (path `/` is refused). The docker adapter gets a backward-compatible third
  argument `putFiles(id, files, { path = '/' } = {})`. Key files: uid/gid 10001, mode 0600 (certs 0644).
- **Target CA file**: `/etc/airsim/ca.pem` must be put between create and start on EVERY path that creates a Target
  (create, replicas, restartService, swap); Node reads `NODE_EXTRA_CA_CERTS` only at process start.
- **h2c sniffing (§X6)**: after peeking the preface, `server.emit('connection', sock)` must be followed by
  `sock.resume()` for the HTTP/1.1 path (node:http reads from the handle); HTTP/2 works without it.
- **h2c upstream**: strip hop-by-hop headers (connection, keep-alive, proxy-connection, transfer-encoding, upgrade,
  te except trailers), set `:method`, `:path`, `:authority`; remove pseudo-headers from the response.
- **tls-handshake-failed (§V)**: a client rejecting the certificate shows only `tlsClientError ECONNRESET` on the
  proxy (no reason); plain HTTP on a TLS port is `ERR_SSL_HTTP_REQUEST`. Record both as `tls-handshake-failed` with
  the error code in `error.message`.
- **External egress (§X8)**: `host.docker.internal` goes through the DNS stub (no /etc/hosts entry in Targets) and
  resolves to 192.168.65.254 (private → needs allowPrivate). Buffer the whole first TLS record (Node's ClientHello is
  ~1.6 KB) before parsing SNI. Refusals: plain HTTP → 502 `egress-private-blocked` / `egress-blocked` response;
  TLS → close the socket. The non-root proxy can bind 53 and 443 (Docker sets ip_unprivileged_port_start=0).
