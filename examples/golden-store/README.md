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
`aircode/store-web:5.0.0-rc.2`. `store-api` images read their Designer snapshot from the image;
labels are applied with `--label` by `build.sh`.

## Run

```sh
airsim validate examples/golden-store/sim-rest.yaml
airsim plan examples/golden-store/sim-rest.yaml
airsim up examples/golden-store/sim-rest.yaml
# try another module build:
STORE_API_IMAGE=aircode/store-api:3.6.0 airsim up examples/golden-store/sim-rest.yaml
airsim conform examples/golden-store/sim-rest.yaml
```

`baseline.yaml` adds a `fleet-gw` service and is only used by overlay tests (`--only` virtualizes it).
`compat.yaml` maps `store-api` releases to Online Store API versions (referenced by the top-level
`compatFile`, which the CLI inlines into `compat`).

The stub exposes `GET /__requests` (recorded requests), `DELETE /__requests` and `GET /health`.
