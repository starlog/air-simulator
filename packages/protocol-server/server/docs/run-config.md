# AIR Simulator Run config (`airsim/v1`) reference

For developers and AI assistants. Use it to write the YAML that the "New Run" editor and `airsim up` accept.
The machine-readable schema is served next to this file: `run-config.schema.json` (JSON Schema of the input).

## What this file is, and is not

A Run config is **not a Dockerfile**. It does not build anything. Like a Docker Compose file, it says which **already
built images** to start and how they talk to each other. It adds what is specific to AIR Simulator: the **protocol
version** each service should behave as. Every service gets a proxy in front of it, and every call goes through proxies.

AIR Simulator compares two versions per protocol:

- **T (target)**: the version the system should behave as, set in `protocols[].version`.
- **S (supported)**: the version the server image really implements, declared by the image (see "Declaring S").

For each operation (REST endpoint, JSON-RPC method, WebSocket message) the proxy decides:

| Operation in S and T | Default decision | Meaning |
| --- | --- | --- |
| Same in both | `bypass` | Forwarded to the real server |
| Only in T (added) | `simulate` | The proxy answers from the T schema; the server is not called |
| Changed between S and T | `simulate` | Same, see `changedPolicy` |
| Only in S (removed) | `reject` | REST `410`, JSON-RPC `-32601` |
| In neither | `bypass` | See `unknownPolicy` |

## Before you write the config

1. **Build the images** with `docker build`. A config cannot build them; `pullPolicy` defaults to `never`, so each image
   must already exist on the Docker host. Declare S in the image (below).
2. **Release the protocols** in Protocol Designer. `protocols[].ref` and `serves[].protocol` must match the released
   protocol name exactly. Plain `http` and `tcp` need no protocol.
3. **Write the config**, then check it (see "Check it").

### Declaring S

A non-virtual service must say what it is. Recommended: labels in its Dockerfile.

```dockerfile
LABEL io.aircode.sim.server.name="inventory-api" \
      io.aircode.sim.server.version="1.0.0" \
      io.aircode.sim.protocols='[{"name":"Inventory API","version":"1.0.0"}]'
```

Other sources: environment variables in the image (`AIR_SERVER_NAME`, `AIR_SERVER_VERSION`, `AIR_PROTOCOLS`), a runtime
endpoint `GET /.well-known/air-meta`, `compat` rules in the config (release range to protocol version), or for third
party images `metadata` with `metadataOverride: true`. An image with no such information fails with `metadata-missing`.

## Minimal example

Two services: `order-web` calls `inventory-api`.

```yaml
apiVersion: airsim/v1
name: my-platform
protocols:
  - ref: Inventory API      # exact name in Protocol Designer
    version: 1.1.0          # T
services:
  - id: inventory-api       # also its network name
    image: demo/inventory-api:1.0.0
    serves:
      - protocol: Inventory API
        port: 8080          # port the container listens on
        systemPaths: [/health]
    healthcheck:
      http: { port: 8080, path: /health }
  - id: order-web
    image: demo/order-web:1.0.0
    serves:
      - protocol: http
        port: 3000
    env:
      INVENTORY_URL: http://inventory-api:8080   # call other services by id and port
    expose:
      - port: 3000          # gives a URL on the host
    consumes: [inventory-api]
    dependsOn:
      - { service: inventory-api, condition: healthy }
```

## Example with all three protocol types and a service without an image

```yaml
apiVersion: airsim/v1
name: delivery
protocols:
  - { ref: Order API, version: 1.1.0 }
  - { ref: Payment RPC, version: 1.1.0 }
  - { ref: Delivery Tracker, version: 1.1.0 }
defaults:
  resources: { memory: 256m, memoryReservation: 64m }
services:
  - id: order-api
    image: demo/order-api:1.0.0
    serves: [{ protocol: Order API, port: 8080, systemPaths: [/health] }]
    healthcheck: { http: { port: 8080, path: /health } }
    consumes: [payment-rpc]
  - id: payment-rpc          # not built yet: the proxy answers everything
    virtual: true
    serves: [{ protocol: Payment RPC, port: 7000 }]
    simulation:
      stubs:
        - operation: payment.charge
          respond: { body: { paymentId: pay-1, status: captured } }
  - id: tracker-gw
    image: demo/tracker-gw:1.0.0
    serves: [{ protocol: Delivery Tracker, port: 9000, systemPaths: [/health] }]
    healthcheck: { http: { port: 9000, path: /health } }
    simulation:
      triggers:
        - { message: "/deliveries/{deliveryId} › etaUpdated", interval: 5s }
  - id: console
    image: demo/console:1.0.0
    serves: [{ protocol: http, port: 3000 }]
    expose: [{ port: 3000 }]
    consumes: [order-api, payment-rpc, tracker-gw]
    dependsOn:
      - { service: order-api, condition: healthy }
      - { service: tracker-gw, condition: healthy }
```

## Rules that are easy to get wrong

- Unknown fields are errors. Do not add fields that are not listed here.
- `apiVersion` must be `airsim/v1`. `name` is required.
- `services[].id` must match `^[a-z][a-z0-9-]{1,30}$`, so no `_`. Reserved: `target`, `proxy`, `host`, `unknown`, `airsim`,
  `driver`.
- `image` is required unless `virtual: true`. A virtual service cannot have `replicas` above 1.
- `expose[].port` must also be in that service's `serves`. `hostPort` needs `run.allowUnsafe: true`.
- `consumes` and `dependsOn` must name services in this config. `dependsOn` must not form a cycle.
- Durations: `500ms`, `2s`, `5m`, `8h`. Memory: `256m`, `2g`. Limits: `cpus` 4, `memory` 8g, `run.ttl` 24h.
- `volumes`, `privileged`, `pidMode` and `dockerSocket` need `run.allowUnsafe: true`, which admins only may set.
- `simulation.triggers` and `simulation.operationSettings` are allowed on a service, not under `defaults`.
- WebSocket message names are `<channel> › <message>`, with the character `›` and a space on each side.
- Operation keys: REST `GET /orders/{orderId}`, JSON-RPC `payment.refund`, WebSocket `/trips/{tripId} › etaUpdated`.
- The editor and the API reject local file references: `compatFile`, `envFile`, `from` under `files`, a local `extends`. Only the
  CLI resolves them. In the editor, inline the content.

## Field reference

### Top level

| Field | Type | Notes |
| --- | --- | --- |
| `apiVersion` | string | Required, `airsim/v1` |
| `name` | string | Required |
| `description` | string | |
| `protocols` | list | `ref` (name), `version` (semver, `latest`, `latest-pre`, or `current` with `allowDraft` set to true) |
| `compat` | list | Derives S from a release: `serverName`, `releaseRange`, `protocol`, `protocolVersion` |
| `extends` | string or list | `baseline:<name>[@rev]`, a config saved on the server |
| `defaults` | object | Any tunable below, applied to every service |
| `services` | list | See "Service" |
| `run` | object | See "Run" |
| `conformance` | object | See "Conformance" |

### Service

| Field | Type | Notes |
| --- | --- | --- |
| `id` | string | Required; other services reach it by this name |
| `image` | string | Required unless virtual |
| `virtual` | bool | No container; the proxy answers every operation |
| `replicas` | int | 1 to 8 |
| `serves` | list | See "Serve" |
| `consumes` | list | Services it calls; draws the expected links in the topology |
| `dependsOn` | list | `service`, `condition` (`started` or `healthy`) |
| `expose` | list | `port`, `hostPort`; gives a URL on the host |
| `egress` | object | `allow`: external hosts it may reach, `host` or `host:port`, also `*.example.com`. No IP addresses |
| `env` | map | Environment variables |
| `secretEnv` | map | Same, stored encrypted and masked for other viewers |
| `command` / `entrypoint` / `workingDir` / `user` | | Override the image |
| `files` | list | Injected files: `path`, `content`, `mode`, `uid`, `gid` |
| `tmpfs` | map | Absolute path to options |
| `labels` | map | Keys starting with `io.aircode.` are reserved |
| `volumes` / `privileged` / `pidMode` / `dockerSocket` | | Need `run.allowUnsafe` |
| `metadata` | object | `serverName`, `releaseVersion`, `protocols`, `endpoint`; used with `metadataOverride: true` |
| `metadataOverride` | bool | Use `metadata` instead of what the image declares |
| `ui` | object | Dashboard: `group`, `order`, `size` (`s`, `m`, `l`), `pinnedOperations`, `color`, `icon`, `hidden`, `widgets` |

### Serve (`services[].serves[]`)

| Field | Type | Notes |
| --- | --- | --- |
| `protocol` | string | Required: released protocol name, `http` or `tcp` |
| `port` | int | Required: port the container listens on |
| `systemPaths` | list | Paths that are not part of the protocol, such as `/health`; forwarded and not counted |
| `supportedVersion` | string | S for this serve, semver or `none` |
| `basePath` / `targetBasePath` | string | Path prefix of S / T; by default the path of the protocol's first server URL |
| `declaredBasePath` | string | Path prefix of S for feature declarations |
| `extraFeatures` | list | Partial work: selectors already implemented as `featuresVersion` defines them |
| `featuresVersion` | semver | Required with `extraFeatures` |
| `pendingFeatures` | list | Partial work: selectors not implemented yet. Not together with `extraFeatures` |
| `declaredSource` | string | `config` or `cli`, set by the CLI's `--declare` |
| `scope` | object | Part of a protocol served by this service: `include`, `exclude` (selectors such as `tag:Orders`) |
| `capture` | object | tcp only: `payload`, `maxBytesPerDirection`, `decoder` (`mongodb`, `redis`, `postgres`) |
| `http2` | bool | Not tcp: the proxy talks h2c to the container |
| `tls` | string | `terminate` or `passthrough`; needs `run.tls.enabled` |

### Tunables (on a service or under `defaults`)

| Field | Default | Notes |
| --- | --- | --- |
| `resources` | `cpus` 2, `memory` 2g, `memoryReservation` 256m | |
| `pidsLimit` | 1024 | |
| `healthcheck` | `interval` 2s, `timeout` 1s, `retries` 3 | `http` (`port`, `path`) or `tcp` (`port`), not both |
| `startupTimeout` | 2m | |
| `failFast` | true | An unhealthy service fails the Run |
| `restart` | `no` | `no`, `on-failure`, `on-failure:N` |
| `stopGracePeriod` | 10s | |
| `strictMetadata` | false | Fail when runtime metadata differs from what the image declared |
| `pullPolicy` | `never` | `never` or `ifNotPresent` |
| `proxy` | | `decisionHeader` (true, adds `x-air-decision`), `upstreamTimeout` (30s) |
| `capture` | | See below |
| `simulation` | | See below |

`capture`: `maxBodyBytes` (65536), `redact` (JSON paths), `redactDefaults` (true), `bodySampleRate` (1), `fullBody` (false),
`fullBodyMaxBytes` (10m), `loadSampleRate` (0.01).

### Simulation (`simulation`)

| Field | Default | Notes |
| --- | --- | --- |
| `addedPolicy` | `simulate` | Only in T: `simulate`, `reject` |
| `changedPolicy` | `simulate` | Changed: `simulate`, `bypass`, `adapt` |
| `removedPolicy` | `reject` | Only in S: `reject`, `bypass` |
| `unknownPolicy` | `bypass` | In neither: `bypass`, `reject` |
| `legacyPathPolicy` | `bypass` | Request on the S path: `bypass`, `reject` |
| `pendingPolicy` | `simulate` | Matches `pendingFeatures`: `simulate`, `reject` |
| `scopePolicy` | `reject` | Outside `scope`: `reject`, `unknown` |
| `changeSensitivity` | `any` | `impact` counts breaking changes only |
| `validateRequests` | `log` | Against the T schema: `off`, `log`, `enforce` |
| `enforceAuth` | false | `401` when T requires credentials and none are sent |
| `stateful` | false | Simulated answers keep state between calls |
| `latency` | | `fixedMs`, or `minMs` and `maxMs` |
| `faults` | | `rate` (0 to 1), `status` (503), `rpcError` (`code`, `message`) |
| `operationSettings` | | Service only. Per operation: `operation`, `protocol`, `latency`, `faults` |
| `overrides` | | Final say per operation: `operation`, `decision` (`bypass`, `simulate`, `reject`), `protocol` |
| `stubs` | | Fixed answers: `operation`, `protocol`, `match` (`headers`, `query`, `body` by JSON path such as `$.id`), `respond` (`status`, `headers`, `body`, `bodyRaw`, `rpcError`) |
| `triggers` | | Service only. Pushed WebSocket messages: `message`, `protocol`, and exactly one of `onConnect` (true), `interval`, `after` (with optional `delay`) |
| `rejectResponse` | | `rest` (`status` 410), `jsonrpc` (`code` -32601), `wsHandshake` (`status` 404) |
| `changedClientPolicy` | `forward` | Changed client WebSocket message: `forward`, `simulate`, `drop` |
| `changedPushPolicy` | `synthesize` | Changed server WebSocket message: `synthesize`, `forward`, `drop` |
| `strictTransform` | false | Drop a forwarded message that cannot be converted |
| `enumMap` | | Enum conversion, `{ "<schemaPath>": { from: to } }` |
| `wsRejectClose` | null | Close code when rejecting a WebSocket message, 1000 to 4999 |

### Run (`run`)

| Field | Default | Notes |
| --- | --- | --- |
| `ttl` | 8h | Stops after this long, at most 24h |
| `idleTimeout` | 2h | Stops when idle |
| `audit` | | `onViolation`: `stop` (default) or `warn` |
| `cleanupOnFailure` | true | |
| `keepContainers` | false | Keep containers after the Run ends |
| `allowUnsafe` | false | Admin only |
| `archive` | true | Archive the Run's records when it ends |
| `tls` | | `enabled`: issue a Run CA and inject it into every container |

### Conformance (`conformance`)

Requests for `airsim conform`, which tests a server against the protocol.

| Field | Notes |
| --- | --- |
| `fixtures` | `operation`, `protocol`, `request` (`path`, `query`, `headers`, `body`, `wsPayload`) |
| `auth` | `protocol`, `headers`, `ws` (`message`, `payload`) |
| `timeout` | Default 10s |

## Check it

Against a running AIR Simulator (`<server>`, for example `http://localhost:4300`; a team server needs a token):

| Purpose | CLI | API |
| --- | --- | --- |
| Validate | `airsim validate sim.yaml` | `POST <server>/api/sim/configs/validate` with `{ "config": "<yaml text>" }` |
| Preview decisions | `airsim plan sim.yaml` | `POST <server>/api/sim/plans/preview` with `{ "config": "<yaml text>" }` |
| Start | `airsim up --detach sim.yaml` | `POST <server>/api/sim/runs` with `{ "config": "<yaml text>" }` |
| Released protocols | | `GET <server>/api/sim/catalog/protocols` |

Validation answers `{ ok, errors: [{ path, message }], warnings }`. Validation does not check that images or protocols
exist: the plan preview does. Without `--detach`, `airsim up` stays attached and Ctrl+C stops the Run.

## Instructions for an AI assistant

1. Ask for what you cannot infer: the images and their ports, which service calls which, the protocol names and versions,
   and what the image declares as S.
2. Use only fields from this document. Never invent protocol names or image names.
3. Prefer the minimal form: leave out anything that equals its default.
4. Give one service a `virtual: true` entry when its image does not exist yet.
5. If you can reach the server, run validate and then the plan preview, and fix what they report.
6. Output the YAML as a single block, ready to paste into the New Run editor.
