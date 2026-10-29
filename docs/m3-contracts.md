# M3 contracts (팀 확장, P1)

Authoritative shapes for every M3 task. Section ids (`§X.n`) are referenced by the task prompts. When a detail is
not listed here, read the existing code; never guess the other side of a boundary. Existing names and signatures stay
unchanged unless a section says otherwise.

## §E Existing code facts (read before changing anything)

- **Server store** (`server/store/index.js`): collections `runs`, `services` (`_id = runId:serviceId`), `plans`
  (`_id = runId:serviceId:revision`), `events` (dedupe by `_id`; a `closed` phase replaces an open one), `metrics`
  (time series), `heartbeat_state`, `reports`. Team store (`store/team.js`): `sim_users`, `sim_tokens`, `sim_images`,
  `sim_image_repos`, `sim_baselines`, `sim_baseline_revs`, `sim_audit`. No GridFS yet.
- **App** (`server/app.js`): `/api/sim/health`, `/api/sim/auth` (public), then `ctx.auth.middleware`, then routers;
  run-scoped routers are mounted on `/api/sim/runs` before `createRunsRouter`. `createIngestApp` mounts `/ingest/v1`.
  Errors: `new HttpError(status, code, message?, details?)` → `{ error: message, code, ...details }`.
- **Controller** (`server/runs/controller.js`): `createRunController(ctx)` → `{ prepare, createRun, getRun, listRuns,
  stopRun, restartService, deleteRun, reconcile, orphans, listOrphans, prune, audit, settled, close }`. Labels
  `io.aircode.sim.run|service|role(proxy|target|driver)|network(ctl|sim|svc)`. `docker.createContainer(spec)` accepts
  `{ name, image, env, cmd, entrypoint, workingDir, labels, network:{name,ip,aliases}, publish, resources:{nanoCpus,
  memory, memoryReservation, pidsLimit}, restart:{name,maximumRetryCount}, securityOpt, capDrop, capAdd,
  readonlyRootfs, tmpfs, user, dns }` (no binds/volumes, no pull). Target image is pinned to `services.image.id`.
  Plan revisions > 1 are produced only by `server/runs/meta-verify.js` (save → services.upsert planRevision →
  `ctx.ingest.control.send(runId, serviceId, { type: 'plan.updated', revision })` → hub `plan.updated`).
  Run doc already has `swaps: []`, `owner: { kind: 'user', id, email }`.
- **S/T resolution** (`server/runs/prepare.js`, `server/metadata/index.js`): `resolveSupportedVersion({ serve,
  metadata, compat, released })`; compat rules come only from `compatRules(config)` (prepare.js and meta-verify.js).
  T: `catalog.getVersion(ref, version|'latest')`; `'latest'` = highest non-pre-release.
- **Catalog** (`server/catalog/index.js`): `createCatalog(designerDb)` → `{ listProtocols, resolveProtocol,
  listVersions, getVersion, releasedVersionStrings, diff }`; read-only, no polling.
- **Conformance** (`server/conformance/index.js`): REST only; job sent to the driver as control command
  `{ type: 'conform.run', reportId, job }`, `job = { runId, serviceId, planRevision, includeUnsafe, timeoutMs,
  destination:{simIp,port}, operations:[{ key, protocolId, method, path, basePath, target, models, fixtures, auth?,
  safe }] }`; the driver (`packages/proxy/src/driver.js` `runConformance(job, deps)`) answers the ack with
  `{ results: [{ operation, protocolId?, status, reason?, violations?, traceId }] }`. Reports in `reports`
  (`_id 'cf-<uuid>'`, `kind:'conformance'`, `summary`, `results`, `finishedAt`).
- **Ingest** (`/ingest/v1`, proxy bearer token): `GET /plans/:serviceId`, `GET /control` (SSE commands
  `{ type, requestId, ...payload }`), `POST /control/ack { requestId, ok, result|error }`, `POST /proxy/ready`,
  `POST /events` (gzip NDJSON), `POST /heartbeat`, `POST /probe/meta`. Events are stored as sent.
- **Query** (`server/query/index.js`): `{ buildFilter, listEvents, iterateEvents, searchEvents, getEvent,
  metricsSeries, coverage, toHarEntry, harKinds }`; filters include `trace`, `batchId`, `connectionId`, `kind`
  (comma list).
- **Stream hub** (`server/stream/hub.js`): `{ publish(runId,type,data), publishGlobal, subscribe(runId,res), close,
  subscriberCount }`; frames have no `id:` line.
- **Auth** (`server/auth/index.js`): `req.user = { id, email, name, role }`; `canControlRun(user, run)`;
  `audit(req, action, target, detail)`; PAT `airsim_pat_…` in `sim_tokens { userId, name, tokenHash, createdAt,
  expiresAt, lastUsedAt, revokedAt }`.
- **Images** (`server/images/index.js`): `sim_images { _id, refs[], sizeBytes, platform, metadata, uploadedBy,
  uploadedAt, lastUsedAt (never updated today), tagHistory[] }`; `usedBy(ref)` covers active runs and baseline
  revision imageIds.
- **Proxy** (`packages/proxy/src`): `synthesize(operation, request, ctx)` uses only the first stub (no `match`);
  REST flow `onRequest → handleProtocol | selectHandler → forward | local → completeExchange`; `'adapt'` is mapped to
  `'bypass'` in ingress.js, matcher.matchRpc and jsonrpc.js; `requestValidation` honours only `validateRequests
  'off'`; `local(..., { rejectInvalid })` answers 400 `request-invalid`. `capture.startHttp` rec has no
  `setTransform`; `startEvent` has it. `tcpOpen(info)` → `{ event, opened, addBytes, setError, close }`.
  `ingest-client.js` ring buffer, no spool. Control handlers in `main.js`: `plan.updated`, `flush`, `probe.meta`,
  `conform.run`, `shutdown`; `deps = { cfg, ips, plan, matcher, validator, capture (liveRefs), ingest, metrics,
  targetHost }`. ws.js keeps no connection registry; `sendSynthesized(op, reason, echoFrom)` is a closure in
  `runConnection`. No DNS code. `loadProxyConfig(env)` reads `AIRSIM_RUN_ID|SERVICE_ID|TOKEN|INGEST_URL|SUBNETS|MODE|
  TARGET_HOST|RING_SIZE|HEARTBEAT_MS`.
- **CLI** (`packages/cli`): `COMMANDS` in bin/airsim.js; command modules `src/commands/<name>.js` export
  `run(args, ctx)`, `args = { command, positionals, options, errors }`, `ctx = { api, out, err, stdout, stderr, cwd,
  env, loadConfigFile }`; `createApi()` → `{ get, post, put, head, upload, delete, stream, download }`; tests use an
  in-process fake HTTP server (see `test/cli-commands.test.js`).
- **GUI**: hash routes in `client/src/App.jsx parseRoute`; api helpers `getJSON/postJSON/apiPut/apiDelete/openStream`;
  i18n `t()/addMessages/getLanguage`; components `ui.jsx`, `widgets.jsx`, `Topology.jsx`. Render tests:
  `test/client/harness.js` (`renderPage`, `renderComponent`, `fixtureFetch`, `loadFixture`, `assertNoErrors`).
- **E2E**: `test/e2e/helpers.js` (`startStack`, `loadGolden`, `api`, `call`, `expose`, `waitForStatus`, `docker`),
  `team-helpers.js` (`startTeamStack`, `login`, `as`). Golden images from `examples/golden-store/fixtures/build.sh`.

## §C Config (packages/shared/src/config-schema.js)

All keys optional; durations normalize to ms; defaults go to `BUILTIN_DEFAULTS`.

1. `protocols[]`: `version` also accepts `'latest-pre'` (highest version including pre-releases) and `'current'`
   (Designer working copy; requires `allowDraft: true` on the same entry).
2. `simulation` (service and defaults):
   - `changedPolicy` adds `'adapt'`; `validateRequests` adds `'enforce'`; `enforceAuth: boolean` (false).
   - `scopePolicy: 'reject'|'unknown'` ('reject').
   - `stateful: boolean` (false).
   - `latency: { fixedMs } | { minMs, maxMs }`; `faults: { rate (0..1), status? (100..599), rpcError?: { code,
     message } }` (status for REST, rpcError for JSON-RPC; default status 503, rpcError `{ code: -32000,
     message: 'injected fault' }`).
   - service level only: `operationSettings: [{ operation, protocol?, latency?, faults? }]` (per-operation override).
   - `stubs[]` gains `match?: { headers?: { name: value }, query?: { name: value }, body?: { '<$.json.path>': value } }`
     (all listed entries must match; header names case-insensitive; first stub whose match passes wins; a stub
     without `match` matches everything).
3. `capture` (service and defaults): `bodySampleRate` (0..1, default 1), `fullBody: boolean` (false),
   `fullBodyMaxBytes` (default 10485760, max 104857600).
4. `serves[]`: `scope: { include?: selector[], exclude?: selector[] }`; tcp entries:
   `capture: { payload: boolean, maxBytesPerDirection (default 65536, max 10485760) }`.
5. Service: `tmpfs: { '<path>': '<options>' }`, `user: string`, `labels: { k: v }` (keys starting with
   `io.aircode.` are a validation error), `secretEnv: { KEY: value }`, `pullPolicy: 'never'|'ifNotPresent'`
   ('never'); CLI-only `envFile: path` (the CLI inlines it into `env`; `env` wins on conflicts; a server-side config
   with `envFile` is an error like `compatFile`).
6. `run.archive: boolean` (true). `ui.widgets: string[]` (replaces the widgets of the card's first protocol tab).
7. `conformance.auth.ws: { message: '<channel> › <message>', payload: object }`;
   `conformance.fixtures[].request.wsPayload: object`.
8. Validation warnings (returned with the parse result as `warnings[]`, not errors): `tcp-payload-unmasked` when
   any `serves[].capture.payload` is true (JSON-path masking cannot apply to raw TCP bytes).

## §P Plan additions (server/compiler → proxy)

1. `operations[]`: `decision` may be `'adapt'` (REST and JSON-RPC only, when `changedPolicy: adapt` and the op is
   `changed`; WS ops never get adapt). New op fields: `latency?: { fixedMs } | { minMs, maxMs }`, `faults?: { rate,
   status?, rpcError? }` (operationSettings over service level), `stubs[]` keep `match`.
2. Scope: a protocol entry gains `scope: { include, exclude, outOfScope: [operationKey] }` when `serves[].scope` is
   set. Out-of-scope operations are removed from `operations`; their keys are listed in `outOfScope` so the proxy can
   answer them with `scopePolicy` (REST 404 `{ code: 'out-of-scope' }`, JSON-RPC -32601; `'unknown'` = treat as
   unknown operation). Declarations and policies apply only to in-scope operations.
3. `policies` adds `enforceAuth`, `scopePolicy`, `stateful`; `validateRequests` may be `'enforce'`.
4. `capture` adds `bodySampleRate`, `fullBody`, `fullBodyMaxBytes`; `ingress[]` tcp listeners add
   `capture: { payload, maxBytesPerDirection }`.
5. `system` adds `dnsStub: { names: { '<serviceId>': '<proxy svc ip or sim ip>' } }` when the controller enables the
   DNS stub (§S5).

## §X Proxy behaviour

1. Stub choice: `chooseStub(stubs, request)` (synth.js) returns the first stub whose `match` passes
   (§C2); `synthesize` / `synthesizeRpc` use it (request = `{ headers, query, body }`).
2. Latency/faults (synth.js helpers `delayFor(op)`, `faultFor(op, protocolType)`): delay `fixedMs` or uniform
   `[minMs, maxMs]` before answering (simulate and bypass); a fault with probability `rate` replaces the answer
   (REST `status` + `{ code: 'injected-fault' }`, JSON-RPC element error `rpcError`); events set
   `timing.simulatedDelayMs` and `error: { code: 'injected-fault' }`.
3. Stateful (`packages/proxy/src/stateful.js`, enabled by `policies.stateful`): per proxy process, keyed by
   `protocolId` + collection path (the path up to and excluding the last `{param}`; e.g. `/orders` for
   `POST /orders` and `GET /orders/{orderId}`, `/orders/{orderId}/payments` for payments). Simulated `POST`
   stores the synthesized body under its `id` (or `<param>` value); simulated `GET item` returns the stored item when
   present (404 `{ code: 'not-found' }` only if the collection has items but not this id, else the synthesized
   sample); `GET collection` returns stored items merged into the synthesized list shape; `PUT/PATCH` merge;
   `DELETE` removes. JSON-RPC stateful is out of scope.
4. Adapt (REST): forward the request converted to S (`transformValue` from transform.js on the JSON body), buffer
   the Target response (max 10 MiB, identity encoding only; otherwise fall back to plain bypass with
   `transform: [{ path: '', action: 'failed', reason }]`), convert it to the T response schema of the operation's
   first matching status, recompute content-length, send it, and record `transform` on the event (startHttp rec gains
   `setTransform(list)`). JSON-RPC adapt converts params T→S and result S→T per element.
5. `validateRequests: 'enforce'`: REST answers 400 with the T `Error` model sample merged with
   `{ code: 'request-invalid', violations }` (bypass included: the request is not forwarded); JSON-RPC element error
   `-32602 Invalid params` with `data.violations`.
6. `enforceAuth`: when the T operation requires auth (Designer endpoint/method `auth` true or a protocol auth scheme
   that applies) and the request has no `authorization` header (REST) → 401 `{ code: 'unauthenticated' }`; JSON-RPC
   → error `-32001 Unauthorized`.
7. Swapping: `deps.swapping` (liveRef → boolean) set by control commands `{ type: 'swap.begin' }` /
   `{ type: 'swap.end' }`. While true, bypass/adapt REST requests get `503 { code: 'swapping' }` + `Retry-After: 2`,
   JSON-RPC bypass elements get error `-32050 swapping`; simulate keeps working; open WS connections are not touched.
8. WS inject: control command `{ type: 'ws.inject', connectionId, message: '<channel> › <message>', payload? }`
   → ack result `{ ok: true, eventId }` or error `connection-not-found` / `message-not-server-direction`. ws.js keeps
   `Map(connectionId → { protocol, channel, sendSynthesized })`; the injected frame is a `ws-message` event with
   `decision: 'simulate'`, `decidedBy: 'override'`, `reason: 'injected'`.
9. Disk spool (ingest-client.js): env `AIRSIM_SPOOL_DIR` (default unset = off) and `AIRSIM_SPOOL_MAX_BYTES`
   (default 209715200). When the ring buffer is full, or the ingest is unreachable for more than 5 s, batches are
   appended to segment files `<dir>/spool-<seq>.ndjson` (≤ 4 MiB each, oldest segment deleted past the cap, counted in
   `dropped`); on recovery segments are replayed oldest first before new events. Heartbeat adds `spool: { bytes,
   segments }`.
10. Full body (capture.js + ingest-client.js): when `capture.fullBody`, bodies beyond `maxBodyBytes` up to
    `fullBodyMaxBytes` are written to `/tmp/airsim-bodies/<eventId>.<part>` while streaming; after the event is
    enqueued the client uploads `PUT /ingest/v1/bodies/:eventId/:part` (`part` = `request|response|tcp-in|tcp-out`,
    raw bytes, headers `content-length`, `x-air-sha256`), then deletes the file. The event carries
    `request.bodyRef` / `response.bodyRef` = `{ pending: true, size }` until the server sets the real ref (§S1).
    JSON bodies are masked (§E capture redact) before upload. `bodySampleRate`: with probability `1 - rate` the event
    keeps metadata only (`request.body`/`response.body` omitted, `bodySampled: false`).
11. TCP payload (tcp.js): when the ingress tcp listener has `capture.payload`, record the first
    `maxBytesPerDirection` bytes per direction with chunk timestamps; on close upload them as parts `tcp-in`
    (client→server) / `tcp-out` with body format = concatenated raw bytes and a JSON sidecar header
    `x-air-chunks: [{ offset, length, ts }]` (base64-encoded JSON); the tcp event gets
    `tcp.payload: { in: { pending, size }, out: { pending, size }, truncated }`.
12. DNS stub (`packages/proxy/src/dns.js`, env `AIRSIM_DNS_STUB=1`): UDP/53 on the proxy svc IP; A queries for a
    name in `plan.system.dnsStub.names` (service ids, also `<id>.` FQDN) answer that IP (TTL 5); any other name →
    NXDOMAIN and one `kind: 'dns'` event `{ direction: 'egress', decision: 'reject', peer: { from: <serviceId>, to:
    '<name>' }, error: { code: 'egress-blocked' } }`; AAAA/other types → empty NOERROR for known names, NXDOMAIN
    otherwise. Metrics statusClass `blocked` (shared statusClass already supports dns).
13. Conformance JSON-RPC/WS (driver.js): job operations gain `{ kind: 'method'|'message'|'endpoint' }`. Methods:
    POST to `basePath` with `{ jsonrpc: '2.0', id, method, params }` (params from the T params sample + fixtures),
    passed when `result` matches the T result schema, failed `schema-violation` / `rpc-error` (reason) otherwise.
    Messages: one WS connection per channel to `basePath + channel` (path params from fixtures or skipped
    `no-fixture`), first send `conformance.auth.ws` message if configured, then for each client message with a reply
    send the sample (+ `wsPayload` fixture) and wait for the reply (timeout = job timeoutMs) validated against the T
    reply payload schema. Results keep the existing shape.

## §S Server

1. **Bodies** (`server/bodies/index.js`, GridFS bucket `event_bodies`): `createBodies(ctx)` →
   `{ put(runId, eventId, part, readable, { size, sha256, chunks? }), open(runId, eventId, part) → { stream, size,
   sha256, contentType }, remove(runId) }`. Ingest route `PUT /ingest/v1/bodies/:eventId/:part` (proxy token; the event
   must belong to the token's run/service; max `fullBodyMaxBytes` 100 MiB) stores the file and sets
   `<request|response>.bodyRef = { fileId, size, sha256 }` or `tcp.payload.<in|out> = { fileId, size, sha256, chunks }`
   on the event (the event may arrive after the body: keep a pending record and apply when the event is ingested).
   Admin route `GET /api/sim/runs/:runId/events/:eventId/body/:part` streams the bytes (`content-disposition`
   attachment; 404 `body-not-found`). NDJSON export with `?fullBodies=true` adds `fullBody: { request|response:
   base64 }` per event (HAR uses the full text when available).
2. **Traces** (`server/traces/index.js`): `GET /api/sim/runs/:runId/traces/:traceId` →
   `{ traceId, spans: [{ eventId, serviceId, direction, peer, operationKey, decision, status, ts, endTs, durationMs,
   depth, parentEventId }] }`; an egress event and the ingress event with the same traceId and matching
   peer.from/peer.to and time order form one hop; depth follows the hop chain.
3. **Container logs** (`server/logs/index.js`, collection `container_logs { runId, serviceId, ts, stream, line }`,
   TTL = retention): collector polls `docker.logs(containerId, { since })` every 2 s for running Targets/proxies;
   `GET /api/sim/runs/:runId/services/:serviceId/logs?tail=200&since=<iso>&container=target|proxy` →
   `{ items: [{ ts, stream, line }] }`.
4. **Compat registry** (`server/compat/index.js`, collection `compat_rules`): `CompatRule { _id, serverName,
   releaseRange, protocol, protocolVersion, note?, source: 'registry', createdAt, updatedAt, createdBy }`; routes
   `GET/POST /api/sim/compat`, `PUT/DELETE /api/sim/compat/:id` (admins, or members for rules they created) with
   `warnings: [{ code: 'compat-overlap', ruleIds }]` on writes when ranges of the same serverName+protocol overlap;
   `rulesFor()` returns registry rules appended after config rules in prepare.js and meta-verify.js (config first).
5. **Controller M3** (`server/runs/controller.js`, `server/runs/docker.js`):
   - Target spec adds `tmpfs`, `user`, `labels` (merged under the controller labels), `env` + decrypted `secretEnv`.
   - `pullPolicy: ifNotPresent` + image ref under `SIM_ALLOWED_REGISTRIES` (comma list of prefixes) → `docker.pull(ref,
     { auth })` (new helper; credentials from `SIM_REGISTRY_AUTH` JSON `{ "<registry>": { username, password } }`)
     when the image is missing; otherwise unchanged (`images-missing`).
   - DNS stub: when `SIM_DNS_STUB=true` (server config `dnsStub`), proxies get env `AIRSIM_DNS_STUB=1`, Targets get
     `dns: [<own proxy svc ip>]`, and the plan `system.dnsStub.names` maps every serviceId of the run to the proxy's
     svc IP of the calling service (aliases already resolve via Docker; the stub answers the same IP).
   - Spool: proxies get env `AIRSIM_SPOOL_DIR=/spool` and a named docker volume `airsim_<runId>_<serviceId>_spool`
     mounted at `/spool` (docker.js `createContainer` gains `binds`/`mounts`); the volume is removed with the run.
   - `ctx.images?.markUsed?.(imageId)` is called when a Target starts (image GC input).
   - Swap support: export internal helpers needed by §S6 on the controller object: `swapService(runId, serviceId,
     { image } | { virtual: true }, { actor })`.
6. **Swap** (`server/runs/swap.js`, route `POST /api/sim/runs/:runId/services/:serviceId/swap { image } |
   { virtual: true }` → `202 { swapId }`; owner/admin; audit `run.swap`): order = PRD FR-1.12b: validate (image exists
   and platform, metadata, plan compile) without touching the old Target (failure → 422/404 and nothing changes) →
   service status `swapping` + control `{ type: 'swap.begin' }` → stop old Target → save the new plan as revision
   +1 and send `plan.updated` → create/start the new Target (files re-injected) → health → `{ type: 'swap.end' }` →
   status healthy. Failure after the stop → roll back to the previous image id and plan revision (new revision with
   the old plan). Run doc `swaps.push({ swapId, serviceId, from: { image, imageId, planRevision }, to: {...}, actor,
   startedAt, finishedAt, status: 'done'|'failed'|'rolled-back', error? })`; SSE `swap` `{ serviceId, swapId,
   status }`. Other services, proxies and open WS connections are untouched.
7. **Designer watch + recompile** (`server/catalog/watcher.js`, `server/runs/recompile.js`): watcher polls every
   `SIM_DESIGNER_POLL_MS` (10000) the protocols used by running runs; when a newer released version (or newer
   working copy for `allowDraft`) exists than a service's T, publish SSE `alert { kind: 'target-update', serviceId,
   protocolId, current, available }` once per version and store `services.targetUpdate = { protocolId, current,
   available, detectedAt }`. `recompile.js` exports `recompileService(ctx, runId, serviceId, { simulation?,
   targetVersions? })` → saves revision +1, pushes `plan.updated`, publishes SSE, returns `{ revision, plan }`
   (shared by meta-verify style flows). Route `POST /api/sim/runs/:runId/services/:serviceId/plan/recompile
   { simulation?, targetVersions?: { '<protocolId>': '<version>' }, dryRun? }` (owner/admin) → `{ revision, plan }` or
   `{ preview: plan }` when `dryRun`. Catalog adds `'latest-pre'` and `'current'` (working copy from the Designer
   `protocols` document; plan warning `draft`).
8. **Readiness** (`server/readiness/index.js`, collection `readiness`): entries per PRD 6.8 `ReadinessEntry`
   keyed by `(baseline, protocolId, version, serviceId, operation)`; recorded when a run stops and when a
   conformance report finishes (state rules of FR-8.21: verified = bypass decided by classification
   (unchanged/cosmetic) or declared + latest conformance passed + no violations; unverified = same bypass without a
   passing report; overridden = bypass by override/policy/impact; declared-pending; simulated (simulate/virtual);
   failed = conformance failed or violations). `baseline` = run.baseline name or `'(none)'`. Route
   `GET /api/sim/readiness?baseline=&protocol=&version=` → `{ protocol: { id, name, version }, baseline,
   operations: [key], modules: [serviceId], cells: [{ operation, serviceId, state, serverName, releaseVersion,
   imageId, evidence: { runId, reportId?, at } }], progress: { verified, total }, remaining: [{ operation,
   serviceId }] }`; per module the semver-highest releaseVersion (pre-release included; ties → newest) wins; with
   scope, the owner module of an operation is the one whose plan contains it.
9. **Capacity + service tokens + admin** (`server/runs/capacity.js`, `server/auth/service-tokens.js`):
   - Capacity: reservation of a run = Σ(target `resources.memoryReservation` default 256 MiB) + 128 MiB × proxies +
     128 MiB driver; running runs are summed from their stored reservation (`runs.reservationBytes`); limit =
     `docker.info().memTotal × SIM_MEMORY_HEADROOM` (0.8); exceeding → `429 { code: 'capacity-exceeded', requested,
     reserved, limit }` at `POST /runs` and baseline runs. `GET /api/sim/admin/capacity` → `{ memTotal, limit,
     reserved, runs: [{ runId, owner, reservationBytes, status }], usage: { memBytes, cpuPercent } }` (usage from
     `docker.stats` of run containers, best effort).
   - Service tokens: `sim_tokens` docs with `userId: null`, `kind: 'service'`, `maintainers: [email]`, `name`;
     `GET/POST /api/sim/admin/service-tokens`, `DELETE /api/sim/admin/service-tokens/:id` (admin); POST returns
     the raw token once (`airsim_svc_<43 base64url>`). A request with it gets `req.user = { id: 'svc:<tokenId>',
     kind: 'service', name, role: 'member', maintainers }`; runs created with it have `owner = { kind: 'service',
     id: <tokenId>, name }`; `canControlRun` also allows admins and token maintainers for service-owned runs; limit
     `SIM_SERVICE_MAX_RUNS` (4) concurrent runs per service token.
   - `GET /api/sim/admin/audit?actor=&action=&from=&to=&limit=` (exists for admin page; keep) .
   - Forward-auth: `GET /api/sim/auth/verify` → 204 with `x-airsim-user: <email>` when the session cookie or bearer
     is valid, else 401 (public router, no CSRF).
10. **Image GC + storage quota** (`server/images/gc.js`): `markUsed(imageId)` sets `lastUsedAt`; daily GC (and
    `runOnce()`) deletes registered images (in `sim_images`) whose `lastUsedAt ?? uploadedAt` is older than
    `SIM_IMAGE_GC_DAYS` (14) and that are not referenced by an active/retained run or any baseline revision; never
    touches images not in `sim_images`. Storage quota `SIM_IMAGE_STORAGE_QUOTA` (bytes, default 200 GiB): before
    accepting a push, if `Σ sizeBytes + incoming > quota`, delete the oldest unused GC candidates; still over →
    `413 { code: 'storage-quota-exceeded', quota, used }`. Disabled entirely in local mode (`authMode !== 'google'`).
    Audit `image.gc`.
11. **Secrets** (`server/secrets/index.js`, key `SIM_SECRET_KEY` (32-byte hex; random per process when unset with a
    warning)): `encrypt(value) → 'enc:v1:<base64 iv|tag|data>'`, `decrypt`, `maskConfig(config, viewer, run)`;
    stored run configs keep `secretEnv` values and env values whose key matches `/(SECRET|TOKEN|PASSWORD|KEY)/i`
    encrypted; API responses (GET run, list, baselines) show `'****'` for them unless the viewer is the owner or an
    admin (then decrypted). The controller decrypts when creating containers.
12. **Archives** (`server/archives/index.js`, dir `SIM_ARCHIVE_DIR` (default `<cwd>/.airsim/archives`), retention
    `SIM_ARCHIVE_DAYS` (90), quota `SIM_ARCHIVE_QUOTA` (500 GiB)): on run `stopped|failed` with `run.archive !== false`
    write `<runId>.tar.zst` (zstd via `node:zlib` when available, else `<runId>.tar.gz`) containing `run.json`,
    `events.ndjson.gz`, `bodies/<eventId>.<part>`, `metrics.ndjson.gz`, `conformance.json`, `audit.ndjson`; the
    archive index lives in collection `archives { _id: runId, file, sizeBytes, createdAt, expiresAt, runName, owner }`.
    Routes `GET /api/sim/archives`, `GET /api/sim/archives/:runId` (download), `POST /api/sim/archives/:runId/import`
    → restores a read-only run (`runs.archived = true`, status kept, events/metrics/reports/bodies re-inserted;
    controller refuses control operations on archived runs with `409 run-archived`). Retention runs the archiver
    before purging a run's events. Audit `archive.import`.
13. **Layout overrides** (`server/layout/index.js`, `routes/layout.js`): `PUT /api/sim/runs/:runId/layout/overrides
    { cards: { '<serviceId>': { size?, order?, hidden? } }, reuseForName?: boolean }` (owner/admin) stored on the run
    (`runs.layoutOverrides`) and, with `reuseForName`, in collection `layout_overrides { _id: <config name> }` applied
    to later runs of the same name; `buildLayout` applies overrides after the config `ui` values; `ui.widgets`
    replaces the first protocol tab's widgets. Publishes `layout.updated`.
14. **Stream replay** (`server/stream/hub.js`): every frame gets `id: <runId>:<seq>`; the hub keeps the last 60 s per
    run; `subscribe(runId, res, { lastEventId })` replays newer frames before live ones (the route passes the
    `Last-Event-ID` header).
15. **Baseline revisions/diff**: `GET /api/sim/baselines/:name/revisions` → `{ items: [{ revision, note, author,
    createdAt }] }`; `GET /api/sim/baselines/:name/diff?from=&to=` → `{ from, to, lines: [{ op: ' '|'+'|'-', text }] }`
    (line diff of the stored YAML texts).
16. **Scenarios** (`server/scenarios/index.js`): `POST /api/sim/runs/:runId/scenarios { scenario }` (owner/admin) →
    `202 { reportId }`; scenario = `{ name, steps: [{ call: '<operationKey>', service, request?: { path?, query?,
    headers?, body? } (templates `{{var}}`), capture?: { var: '$.json.path' }, expect?: { status?, schema?: true,
    jsonPath?: { '$.x': value } } }] }`; executed by the driver (control `{ type: 'scenario.run', reportId, job }`,
    driver.js `runScenario(job, deps)`); report `kind: 'scenario'`, `scenario: name`, `results[]` one per step
    (`operation`, `status`, `reason?`, `captured?`), same storage as conformance reports.
17. **Assert summary**: `GET /api/sim/runs/:runId/assert?service=` → `{ runId, services: [{ serviceId, operations,
    simulate, reject, bypass, simulateRatio, violations: { request, response }, conformance: { reportId, status:
    'pass'|'fail'|'none', summary } }] }` (simulateRatio = (simulate+reject)/operations from the latest plan;
    violations from metrics; conformance = latest finished report: pass when failed = 0 and passed > 0).
18. **Expose gateway** (`server/expose-gateway.js`, `SIM_EXPOSE_GATEWAY_PORT` unset = off, `SIM_EXPOSE_DOMAIN`):
    an HTTP/WS reverse proxy that maps `Host: <serviceId>--<runId>.<domain>` to the run's expose URL after checking
    the platform session (same rules as GET run); 401 without session, 404 unknown run/service.
19. **WS inject route**: `POST /api/sim/runs/:runId/services/:serviceId/ws/:connectionId/inject { message, payload? }`
    (owner/admin) → control `ws.inject` (§X8) → `200 { eventId }` / 404.

## §W Wiring done by `server-wiring-m3` (feature tasks fill these files, they do not edit app.js / index.js / config.js)

- Stub modules with the signatures above (every function throws `HttpError(501, 'not-implemented')` or returns a
  no-op): `server/bodies/index.js`, `server/traces/index.js`, `server/logs/index.js`, `server/compat/index.js`,
  `server/catalog/watcher.js`, `server/runs/recompile.js`, `server/readiness/index.js`, `server/runs/capacity.js`,
  `server/auth/service-tokens.js`, `server/images/gc.js`, `server/secrets/index.js`, `server/archives/index.js`,
  `server/scenarios/index.js`, `server/runs/swap.js`, `server/expose-gateway.js`.
- Stub routers (501): `routes/bodies.js` (+ ingest `routes/ingest-bodies.js`), `routes/traces.js`,
  `routes/logs.js`, `routes/compat.js`, `routes/recompile.js`, `routes/readiness.js`, `routes/admin-m3.js`
  (capacity, service-tokens), `routes/archives.js`, `routes/scenarios.js`, `routes/swap.js`, `routes/assert.js`,
  `routes/ws-inject.js`; mounted in `app.js` at the paths of §S (run-scoped ones on `/api/sim/runs` before the runs
  router; `/api/sim/auth/verify` lives in the existing auth router task (§S9)).
- `server/index.js` builds `ctx.bodies, ctx.traces, ctx.logs, ctx.compat, ctx.designerWatch, ctx.readiness,
  ctx.capacity, ctx.serviceTokens, ctx.imageGc, ctx.secrets, ctx.archives, ctx.scenarios, ctx.swap,
  ctx.exposeGateway` and calls `start()`/`stop()` where they exist.
- `server/config.js` adds every env key named in §S (with the defaults given there) and `dnsStub`.
- `routes/runs.js`: `POST /runs` calls `await ctx.capacity?.check?.(config, req.user)` before creating the run and
  maps responses through `ctx.secrets?.maskRun?.(run, req.user) ?? run`.

## §G GUI

- New pages (stubs created by `gui-shell-m3`, filled by feature tasks): `ReadinessPage` (`#/readiness`),
  `CompatPage` (`#/compat`), `TracePage` (`#/runs/:runId/traces/:traceId`), `ArchivesPage` (`#/archives`),
  `PlanGapPage` (`#/runs/:runId/services/:serviceId/plan`). Nav links: Readiness, Compat, Archives (all users).
- Every GUI task records the real responses of the endpoints it renders with its own script
  `test/client/record-<feature>.mjs` (real server modules in-process on the test Mongo, or a Docker stack with
  `AIRSIM_E2E=1`) into its own fixture file(s) `test/client/fixtures/<feature>-*.json`, and never edits fixtures it
  does not own.

## §T Golden fixtures added by `fixtures-m3`

- `web-client`: forwards an inbound `x-air-trace-id` header to its upstream call; `GET /blob?bytes=N` returns N
  deterministic bytes (`application/octet-stream`, byte i = i mod 251).
- `module-stub`: `POST /__tcp?target=host:port&data=<text>&timeoutMs=` opens a TCP connection, writes `data`,
  returns `{ bytesOut, bytesIn, hex }` of what it read before close/timeout.
- `rpc-stub` image `aircode/ledger:1.1.0`: Wallet Ledger RPC 1.1.0 server (snapshot) on 7000, path `/rpc`, answers
  every method with its result sample, labels `io.aircode.sim.server.name=ledger`, `server.version=1.1.0`;
  `GET /health`, `GET/DELETE /__requests`.
- Configs: `examples/golden-store/scope-split.yaml` (catalog: store-api:3.6.0 with scope include
  `tag:Catalog,tag:Reviews`; order: store-api:3.6.0 with `tag:Orders,tag:Payments,tag:Customers`),
  `examples/golden-store/trace-chain.yaml` (web-a → web-b → store-api using two web-client instances,
  `STORE_API_URL` pointing at the next hop), `examples/golden-store/ledger.yaml` (ledger as a real module) and
  `scenarios/order-payment.yaml` (create order → pay → get order, using captures).
