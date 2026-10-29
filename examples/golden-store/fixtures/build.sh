#!/usr/bin/env bash
# Builds the Golden scenario fixture images (aircode/store-api:*, aircode/store-web:*).
set -euo pipefail
cd "$(dirname "$0")"

ARCH="$(docker info -f '{{.Architecture}}' | sed s/x86_64/amd64/ | sed s/aarch64/arm64/)"
PLATFORM="linux/${ARCH}"

node module-stub/build.mjs
node web-client/build.mjs
node ws-stub/build.mjs
node rpc-stub/build.mjs

S1='online-store-api@1.1.0.json'
S2='online-store-api@2.0.0.json'
SEL='["POST /orders/*/payments","GET /orders/*/payments"]'
PROTO='[{"name":"Online Store API","version":"1.1.0","featuresVersion":"2.0.0","extraFeatures":["POST /orders/*/payments","GET /orders/*/payments"]}]'

# stub_image <tag> <snapshot> <name> <version> <protocols-label> <extra-snapshot> <extra-selectors> <mode> [<meta-json> [<meta-endpoint>]]
# An empty <name> produces an image without any io.aircode.sim.* labels.
stub_image() {
  local tag="$1" snap="$2" name="$3" ver="$4" proto="$5" xsnap="$6" xsel="$7" mode="$8" meta="${9:-}" mep="${10:-}"
  local labels=()
  [ -n "$name" ] && labels+=(--label "io.aircode.sim.server.name=$name" --label "io.aircode.sim.server.version=$ver")
  [ -n "$proto" ] && labels+=(--label "io.aircode.sim.protocols=$proto")
  [ -n "$mep" ] && labels+=(--label "io.aircode.sim.meta.endpoint=$mep")
  docker build --platform "$PLATFORM" -t "$tag" \
    --build-arg "META_JSON=$meta" \
    --build-arg "SERVER_NAME=$name" --build-arg "SERVER_VERSION=$ver" --build-arg "PROTOCOLS_LABEL=$proto" \
    --build-arg "SNAPSHOT_FILE=$snap" --build-arg "EXTRA_SNAPSHOT_FILE=$xsnap" \
    --build-arg "EXTRA_SELECTORS=$xsel" --build-arg "FIXTURE_MODE=$mode" \
    ${labels[@]+"${labels[@]}"} module-stub
}

stub_image aircode/store-api:3.4.1 "$S1" store-api 3.4.1 '' '' '' ''
stub_image aircode/store-api:3.6.0-dev.2 "$S1" store-api 3.6.0-dev.2 "$PROTO" "$S2" "$SEL" ''
stub_image aircode/store-api:3.6.0 "$S2" store-api 3.6.0 '' '' '' ''
stub_image aircode/store-api:nolabel "$S1" '' '' '' '' '' ''
stub_image aircode/store-api:3.4.1-drift "$S1" store-api 3.4.1 '' '' '' drop-required

# 3.4.1 stub whose labels say Online Store API 1.1.0 while /.well-known/air-meta answers 2.0.0 (AC-8).
META_STORE='{"apiVersion":"air-meta/v1","serverName":"store-api","releaseVersion":"3.4.1","protocols":[{"name":"Online Store API","version":"2.0.0","port":8080}]}'
PROTO_META='[{"name":"Online Store API","version":"1.1.0","port":8080}]'
stub_image aircode/store-api:3.4.1-meta "$S1" store-api 3.4.1 "$PROTO_META" '' '' '' "$META_STORE" ':8080/.well-known/air-meta'

# Fleet Dispatch Realtime API 1.0.0 WebSocket server (S of fleet-gw 1.8.0).
docker build --platform "$PLATFORM" -t aircode/fleet-gw:1.8.0 \
  --label io.aircode.sim.server.name=fleet-gw --label io.aircode.sim.server.version=1.8.0 \
  --build-arg SERVER_NAME=fleet-gw --build-arg SERVER_VERSION=1.8.0 ws-stub

# Wallet Ledger RPC 1.1.0 JSON-RPC server (S of ledger 1.1.0).
docker build --platform "$PLATFORM" -t aircode/ledger:1.1.0 \
  --label io.aircode.sim.server.name=ledger --label io.aircode.sim.server.version=1.1.0 \
  --build-arg SERVER_NAME=ledger --build-arg SERVER_VERSION=1.1.0 rpc-stub

docker build --platform "$PLATFORM" -t aircode/store-web:5.0.0-rc.2 \
  --label io.aircode.sim.server.name=store-web --label io.aircode.sim.server.version=5.0.0-rc.2 \
  --build-arg SERVER_NAME=store-web --build-arg SERVER_VERSION=5.0.0-rc.2 web-client

echo "done"
