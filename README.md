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
