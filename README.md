# AIR Simulator

AIR Simulator runs module containers behind enforced proxies (`air-proxy`) so that a module
implementing protocol version **S** can take part in a Run that targets protocol version **T**.
For every operation the proxy decides whether to **bypass** it (forward to the module, which
already implements it), **simulate** it (synthesize a response from the T schema), **reject** it
(operation removed in T) or pass it through (system paths, egress hops, http/tcp passthrough
services). All traffic is logged to the **Protocol Server**, which also hosts the API and the GUI.

Protocol definitions come from [Protocol Designer](../protocol) and are read from its MongoDB
database.

## Prerequisites

- Node.js 22+ (`.nvmrc`)
- Docker
- A MongoDB docker container named `mongodb` (default URI `mongodb://localhost:27017`)
- A Protocol Designer checkout at `~/aircode/protocol` (i.e. `../protocol` next to this repo),
  or set `PROTOCOL_DESIGNER_DIR` to its location before `npm install`
- The base image for module/proxy containers: `docker pull node:22-alpine`

## Setup

```sh
npm install            # postinstall links node_modules/protocol-designer
npm run build:client   # optional: build the GUI
npm start              # Protocol Server (admin http://localhost:4300, ingest :4310)
```

## Repository layout

| Package | Name | Purpose |
| --- | --- | --- |
| `packages/shared` | `@airsim/shared` | Config schema, operation keys, semver, overlays, event helpers, plan enums |
| `packages/protocol-server` | `@airsim/protocol-server` | API, Plan Compiler, Run controller, ingest, GUI (`client/`) |
| `packages/proxy` | `@airsim/proxy` | `air-proxy` container (ingress/egress enforcement, simulation, capture) |
| `packages/cli` | `@airsim/cli` | `airsim` command line client |

## Scripts

| Script | Description |
| --- | --- |
| `npm run postinstall` | Create/replace the `node_modules/protocol-designer` symlink (`scripts/link-designer.mjs`) |
| `npm test` | Unit tests (`node --test "packages/*/test/**/*.test.js"`) |
| `npm run test:e2e` | End-to-end tests with Docker (`AIRSIM_E2E=1 AIRSIM_DOCKER_TESTS=1`) |
| `npm run bench:proxy` | Single-hop bypass overhead benchmark (`scripts/bench/bypass-overhead.mjs --assert`, autocannon; AC-15, see below) |
| `npm run build:client` | Build the GUI into `packages/protocol-server/client/dist` |
| `npm run build:proxy` | Bundle the proxy and build the `aircode/air-proxy:0.1.0` image |
| `npm start` | Start the Protocol Server |

Helper: `node scripts/check-syntax.mjs <file...>` checks JS/JSX syntax with esbuild.

Tests that need MongoDB use `MONGODB_URI` (default `mongodb://127.0.0.1:27018`): a throwaway test database
in the Docker container `airsim-test-mongo` (data in tmpfs) that `npm test` / `npm run test:e2e` start automatically
via `scripts/test-mongo.mjs` (run it yourself before `node --test <file>`). Tests create and drop hundreds of
databases, which jams a MongoDB whose data directory is a macOS bind mount, so they never use the regular
`mongodb` container. Set `MONGODB_URI` to use another server. Tests that need Docker run only with
`AIRSIM_DOCKER_TESTS=1`.

## Protocols

The proxy dispatches each request by protocol (`selectProtocol`):

- **REST**: operation keys `METHOD /path`; bypass / simulate / reject, T-to-S base path rewrite, schema validation.
- **JSON-RPC 2.0** over HTTP POST: operation key is the method name. Single calls and batches are decided per element
  (a mixed batch is split: bypass elements go to the Target as a smaller batch, simulated ones are synthesized, and the
  responses are merged in the original order). Notifications, `-32700` / `-32600` / `-32601` / `-32603` errors and
  stub `rpcError`s are supported. Events: `jsonrpc` per element and `jsonrpc-batch` per batch.
- **WebSocket**: channels and messages are keyed `<channel> › <message>`. The proxy relays frames to the Target, transforms
  payloads between the S and T shapes (events carry a `transform` list), synthesizes channels that exist only in T
  (with `triggers`: `onConnect`, `interval`, `after`), rejects the handshake of removed channels (404), and records
  `ws-connection` (open/closed) and `ws-message` events.

- **HTTP/2 (h2c)**: every non-TCP ingress listener accepts HTTP/1.1 and h2c prior knowledge on the same port; events carry `http.version: "2"`
  for HTTP/2. The Target is reached over HTTP/1.1 unless the serve sets `http2: true`.
- **TLS**: with `run.tls.enabled: true` a per-run CA is issued; the proxy terminates TLS for `serves[].tls: terminate` with peer-name
  certificates (`passthrough` relays L4) and the Target gets the CA (`/etc/airsim/ca.pem`, `NODE_EXTRA_CA_CERTS`).
- **TCP decoders**: `serves[].capture.decoder` = `mongodb` | `redis` | `postgres` turns TCP traffic into `tcp-message` events linked to the
  connection; undecodable bytes fall back to raw capture (`tcp.decoder.status: fallback`).
- **External egress**: `services[].egress.allow` lets a Target reach listed external hosts through the proxy (HTTP by Host, HTTPS by SNI, L4).

Details and limits: [docs/m1-acceptance.md](docs/m1-acceptance.md), [docs/m2-acceptance.md](docs/m2-acceptance.md), [docs/m3-acceptance.md](docs/m3-acceptance.md), [docs/m4-acceptance.md](docs/m4-acceptance.md).

## CLI commands (M3)

| Command | Description |
| --- | --- |
| `airsim swap <runId> <svc> --image <ref>` / `--virtual` | Swap one service's Target image (or switch it to the virtual stub) while the run is live; progress is shown until `done`, `failed` or `rolled-back` |
| `airsim assert <runId> [--service id] [--max-simulate-ratio n] [--max-violations n] [--conformance pass]` | CI gate over `GET /api/sim/runs/:runId/assert`; exit 0 when all thresholds hold, 8 when the assertion fails, 2 on bad arguments |
| `airsim scenario run <runId> <file> [--service svc] [--json]` | Run a YAML scenario (`steps`) against a run and print per-step results; exit 8 when a step fails |
| `airsim archive ls [--all]` / `get <runId> [-o file]` / `import <runId>` | List, download and restore run archives (imported runs are read-only) |

## New config keys (M3)

Per-service `simulation` and `serves[]` settings (see `packages/shared/src/config-schema.js`):

- `simulation.changedPolicy`: `simulate` (default) | `bypass` | `adapt` (adapt changed operations towards the S shape).
- `simulation.stateful`: `true` keeps state across simulated calls (used with scenarios that capture values).
- `serves[].capture.payload`: raw TCP payload capture; produces the `tcp-payload-unmasked` warning because JSON-path masking cannot apply.
- `run.archive`: set `false` to skip archiving the run on stop.
- `pullPolicy: ifNotPresent` on a service pulls a missing image when its registry is allowed (`SIM_ALLOWED_REGISTRIES`).

## New environment keys (M3)

| Variable | Default | Purpose |
| --- | --- | --- |
| `SIM_ALLOWED_REGISTRIES` | (none) | Comma separated image prefixes the server may pull from |
| `SIM_REGISTRY_AUTH` | `{}` | JSON `{ "<registry>": { "username", "password" } }` for pulls |
| `SIM_DNS_STUB` | `false` | Proxies answer DNS; external names are blocked and recorded |
| `SIM_DESIGNER_POLL_MS` | `10000` | Designer new-version watch interval |
| `SIM_MEMORY_HEADROOM` | `0.8` | Fraction of host memory that runs may reserve (429 `capacity-exceeded`) |
| `SIM_SERVICE_MAX_RUNS` | `4` | Concurrent runs per service token |
| `SIM_IMAGE_GC_DAYS` | `14` | Unused pushed images older than this are removed (`0` = no age threshold; negative = default) |
| `SIM_IMAGE_STORAGE_QUOTA` | 200 GiB | Pushed image storage limit (413 `storage-quota-exceeded`) |
| `SIM_SECRET_KEY` | random per process | 32 byte hex key encrypting run secrets |
| `SIM_ARCHIVE_DIR` / `SIM_ARCHIVE_DAYS` / `SIM_ARCHIVE_QUOTA` | `.airsim/archives` / 90 / 500 GiB | Run archive location, retention and quota |
| `SIM_EXPOSE_GATEWAY_PORT` / `SIM_EXPOSE_DOMAIN` | (disabled) | Authenticated wildcard expose gateway |
| `SIM_PROXY_SPOOL` / `SIM_PROXY_SPOOL_MAX_BYTES` | `true` / proxy default | Proxy disk spool while the ingest is unreachable |

Details: [docs/team-server.md](docs/team-server.md). Acceptance map: [docs/m3-acceptance.md](docs/m3-acceptance.md).

## CLI commands (M4)

| Command | Description |
| --- | --- |
| `airsim replay <runId> <eventId> [--json]` | Re-send a recorded event (HTTP, JSON-RPC, WebSocket) through the same proxy; masked headers are skipped and listed; prints the new event id and `replayOf`. Run owner or admin only; stopped/imported runs answer 409 `run-not-running` |
| `airsim mcp` | stdio MCP server that bridges to `/api/sim/mcp` with the CLI token. Tools: `sim_list_runs`, `sim_get_run`, `sim_start_run`, `sim_stop_run`, `sim_query_events`, `sim_get_coverage`, `sim_preview_plan` |
| `airsim scenario run <runId> <file> --load --concurrency N --duration 60s` | Repeat the scenario with N workers for the duration and print iterations, errors and per-step percentiles (`--concurrency` and `--duration` need `--load`) |
| `airsim scenario stop <runId> <reportId>` | Stop a running load report |

## New config keys (M4)

- `services[].replicas`: 1..8 Target containers behind one proxy (round-robin); not with `virtual: true`.
- `services[].egress.allow`: list of `host` or `host:port` (host may be `*.name`; default ports 80 and 443). `*` alone, IP literals and private
  names are rejected (private names only with `SIM_EGRESS_ALLOW_PRIVATE=true`).
- `serves[].http2`: forward to the Target over h2c (not for tcp serves).
- `serves[].tls`: `terminate` | `passthrough` (needs `run.tls.enabled: true`).
- `run.tls.enabled`: issue a per-run CA and inject it into the Targets.
- `serves[].capture.decoder` (tcp serves): `mongodb` | `redis` | `postgres`; `redact` applies to decoded documents.
- `capture.loadSampleRate`: share of load-mode events stored (default `0.01`; errors and rejects are always kept).
- Baseline Slack webhook: `PUT /api/sim/baselines/:name/notify` with `{ "slack": { "webhook": "<url>" } }` (GUI: baselines page).

## New environment keys (M4)

| Variable | Default | Purpose |
| --- | --- | --- |
| `SIM_LOAD_MAX_CONCURRENCY` | `50` | Upper bound of load-mode concurrency (400 above) |
| `SIM_LOAD_MAX_DURATION` | `30m` | Upper bound of a load-mode duration |
| `SIM_EGRESS_ALLOW_PRIVATE` | `false` | Allow private names (e.g. `host.docker.internal`) in `egress.allow` and private addresses on relay |
| `SIM_NOTIFY_ALLOW_HTTP` | `false` | Accept `http://` Slack webhook URLs (only https otherwise) |
| `SIM_MCP_ENABLED` | `true` | Serve `/api/sim/mcp` (404 when `false`) |

Details: [docs/team-server.md](docs/team-server.md). Acceptance map: [docs/m4-acceptance.md](docs/m4-acceptance.md).

## GUI render tests

`packages/protocol-server/test/client` renders the real React pages with happy-dom (no browser, no Docker):

- `harness.js` (tested by `harness.test.js`): mounts a page or component, serves recorded API responses through
  `fixtureFetch`, provides a fake `EventSource` (`sse(runId).emit(...)`), and fails the test on `console.error` or when
  a server object is rendered as a React child.
- `fixtures/*.json`: real API responses recorded as `{ "_recorded": { "at", "request" }, "body": ... }`. Refresh them with
  `AIRSIM_E2E=1 node packages/protocol-server/test/client/record-fixtures.mjs` (needs Docker, the proxy image, the golden
  fixture images from `bash examples/golden-store/fixtures/build.sh`, and `node scripts/test-mongo.mjs`), or the
  JSON-RPC/WebSocket events with `node packages/protocol-server/test/client/record-rpc-ws-events.mjs`.
- The `*.test.js` files (dashboard layout, run dashboard, service page, logs, topology, widgets, images, baselines) run with `npm test`.

Visual checks (1920x1080 without horizontal scroll, live status pill change) still need a manual browser check.

## Proxy overhead benchmark (AC-15)

`npm run bench:proxy` compares a direct request with the same request through the real proxy ingress (autocannon,
1000 req/s, 50 connections, Target and proxy in separate processes) and fails when the p95 overhead exceeds 3 ms.
Options: `--rate --duration --connections --rounds --json --assert --h2c`, `--profile <dir>` (V8 CPU profile of the proxy),
`--baseline` (also measure a minimal keep-alive Node proxy to separate the cost of a process hop from air-proxy itself).
AC-15 is **not met** on the development Mac (p95 overhead 4.12 ms; a bare Node proxy hop already costs 2.78 ms) and
must be re-measured on the Linux team server. Numbers: [docs/m2-acceptance.md](docs/m2-acceptance.md).
`npm run bench:proxy -- --h2c` measures the same with HTTP/2 prior-knowledge sessions (p95 overhead 0.169 ms on the development Mac).
