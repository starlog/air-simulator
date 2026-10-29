#!/usr/bin/env bash
# Builds the Golden scenario fixture images (aircode/store-api:*, aircode/store-web:*).
set -euo pipefail
cd "$(dirname "$0")"

ARCH="$(docker info -f '{{.Architecture}}' | sed s/x86_64/amd64/ | sed s/aarch64/arm64/)"
PLATFORM="linux/${ARCH}"

node module-stub/build.mjs
node web-client/build.mjs

S1='online-store-api@1.1.0.json'
S2='online-store-api@2.0.0.json'
SEL='["POST /orders/*/payments","GET /orders/*/payments"]'
PROTO='[{"name":"Online Store API","version":"1.1.0","featuresVersion":"2.0.0","extraFeatures":["POST /orders/*/payments","GET /orders/*/payments"]}]'

# stub_image <tag> <snapshot> <name> <version> <protocols-label> <extra-snapshot> <extra-selectors> <mode>
# An empty <name> produces an image without any io.aircode.sim.* labels.
stub_image() {
  local tag="$1" snap="$2" name="$3" ver="$4" proto="$5" xsnap="$6" xsel="$7" mode="$8"
  local labels=()
  [ -n "$name" ] && labels+=(--label "io.aircode.sim.server.name=$name" --label "io.aircode.sim.server.version=$ver")
  [ -n "$proto" ] && labels+=(--label "io.aircode.sim.protocols=$proto")
  docker build --platform "$PLATFORM" -t "$tag" \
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

docker build --platform "$PLATFORM" -t aircode/store-web:5.0.0-rc.2 \
  --label io.aircode.sim.server.name=store-web --label io.aircode.sim.server.version=5.0.0-rc.2 \
  --build-arg SERVER_NAME=store-web --build-arg SERVER_VERSION=5.0.0-rc.2 web-client

echo "done"
