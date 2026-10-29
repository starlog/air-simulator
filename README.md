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

Details and limits: [docs/m1-acceptance.md](docs/m1-acceptance.md), [docs/m2-acceptance.md](docs/m2-acceptance.md).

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
Options: `--rate --duration --connections --rounds --json --assert`, `--profile <dir>` (V8 CPU profile of the proxy),
`--baseline` (also measure a minimal keep-alive Node proxy to separate the cost of a process hop from air-proxy itself).
AC-15 is **not met** on the development Mac (p95 overhead 4.12 ms; a bare Node proxy hop already costs 2.78 ms) and
must be re-measured on the Linux team server. Numbers: [docs/m2-acceptance.md](docs/m2-acceptance.md).
