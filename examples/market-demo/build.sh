#!/usr/bin/env bash
# Builds the ten demo images demo/mk-<service>:1.0.0 from one program. Labels declare what each image implements (S).
set -euo pipefail
cd "$(dirname "$0")"
npx esbuild platform/server.js --bundle --platform=node --format=esm --target=node22 --outfile=platform/dist/server.mjs \
  --external:bufferutil --external:utf-8-validate --log-level=warning \
  --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
img() { # service port protocol-name implemented-version
  local labels=(--label "io.aircode.sim.server.name=$1" --label "io.aircode.sim.server.version=1.0.0")
  [ -n "$3" ] && labels+=(--label "io.aircode.sim.protocols=[{\"name\":\"$3\",\"version\":\"$4\"}]")
  docker build -q -t "demo/mk-$1:1.0.0" --build-arg "SERVICE=$1" --build-arg "SERVICE_PORT=$2" "${labels[@]}" platform > /dev/null
  echo "demo/mk-$1:1.0.0  ${3:-(web)} ${4:-}"
}
img portal 3000 "" ""
img gateway 8080 "Gateway API" 1.0.0
img catalog 8081 "Catalog API" 1.1.0
img orders 8082 "Market Order API" 1.0.0
img dispatch 8083 "Dispatch API" 1.0.0
img payment 7001 "Market Payment RPC" 1.0.0
img ledger 7002 "Ledger RPC" 1.1.0
img inventory 7003 "Inventory RPC" 1.0.0
img courier-gw 9001 "Courier Realtime" 1.0.0
img notify-gw 9002 "Notification Hub" 1.0.0
