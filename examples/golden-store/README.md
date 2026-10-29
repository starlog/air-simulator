# Golden store scenario

A small "online store" topology used by tests and demos: `store-api` (REST, Online Store API),
`store-db` (MongoDB, tcp passthrough) and `store-web` (a client that calls `store-api`).

## Build the images

Requires Docker and `npm install` at the repo root (esbuild is bundled from there).

```sh
bash examples/golden-store/fixtures/build.sh
```

Images produced: `aircode/store-api:3.4.1`, `3.6.0-dev.2` (1.1.0 plus partial 2.0.0 payments),
`3.6.0`, `nolabel`, `3.4.1-drift` (drops the first required response field) and
`aircode/store-web:5.0.0-rc.2`, plus (M2):

- `aircode/store-api:3.4.1-meta`: the 3.4.1 stub whose labels declare Online Store API 1.1.0 and
  `io.aircode.sim.meta.endpoint=:8080/.well-known/air-meta`, while that endpoint answers an `air-meta/v1`
  document declaring 2.0.0 (metadata mismatch, AC-8). Any stub serves `META_JSON` from the endpoint when set.
- `aircode/fleet-gw:1.8.0`: a Fleet Dispatch Realtime API 1.0.0 WebSocket server on port 9000 (`fixtures/ws-stub`,
  built on `ws`). `GET /health`, `GET /__messages` (recorded client messages `[{ channel, type, data }]`),
  `DELETE /__messages`; WebSocket on `/v1/<channel>` with `{ type, data }` envelopes. Messages with a reply get
  the reply's sample payload; after `watchTrip` it also pushes a `driverLocation` with `accuracyM: 12.7`.

`store-api` images read their Designer snapshot from the image;
labels are applied with `--label` by `build.sh`.

## Run

```sh
airsim validate examples/golden-store/sim-rest.yaml
airsim plan examples/golden-store/sim-rest.yaml
airsim up examples/golden-store/sim-rest.yaml
# try another module build:
STORE_API_IMAGE=aircode/store-api:3.6.0 airsim up examples/golden-store/sim-rest.yaml
# conformance runs against a running Run (use the run id printed by `airsim up` / `airsim status`):
airsim conform <runId> --service store-api
```

`baseline.yaml` adds a `fleet-gw` service and is only used by overlay tests (`--only` virtualizes it).
`compat.yaml` maps `store-api` releases to Online Store API versions (referenced by the top-level
`compatFile`, which the CLI inlines into `compat`).

The stub exposes `GET /__requests` (recorded requests), `DELETE /__requests` and `GET /health`.
`POST /__crash?code=<n>` (default 1) answers `202 {"crashing":true,"code":n}` and exits the process with that
code about 50 ms later, so a Target can fail by itself (AC-13: Docker's `on-failure` restart policy applies to this,
not to `docker kill`; exit code 0 is not restarted).
Set `REQUIRE_BEARER=<token>` in a service's `env` to make its protocol routes answer `401` unless
`Authorization: Bearer <token>` is sent (used to test conformance `failed(auth)`).

## Full golden config (M2)

- `sim.yaml`: the full scenario (PRD 6.1.1): store-api, store-db, `fleet-gw` (Fleet Dispatch Realtime API,
  two triggers), the virtual `ledger` service (Wallet Ledger RPC on 7000) and `store-web` consuming
  `store-api` and `fleet-gw`. `compat.yaml` also maps `fleet-gw` `>=1.0.0 <2.0.0` to Fleet Dispatch 1.0.0.
- `meta-mismatch.yaml`: only `store-api` (`aircode/store-api:3.4.1-meta`) with T = Online Store API 2.0.0;
  runtime metadata (2.0.0) disagrees with the image labels (1.1.0).

```sh
airsim validate examples/golden-store/sim.yaml
airsim up examples/golden-store/meta-mismatch.yaml
```
