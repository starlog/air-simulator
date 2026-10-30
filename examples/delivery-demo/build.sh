#!/usr/bin/env bash
# Builds the four demo platform images (demo/order-api, demo/payment-rpc, demo/tracker-gw, demo/ops-console).
set -euo pipefail
cd "$(dirname "$0")"
npx esbuild tracker-gw/server.js --bundle --platform=node --format=esm --target=node22 --outfile=tracker-gw/dist/server.mjs \
  --external:bufferutil --external:utf-8-validate --log-level=warning \
  --banner:js="import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);"
docker build -q -t demo/order-api:1.0.0 order-api
docker build -q -t demo/payment-rpc:1.0.0 payment-rpc
docker build -q -t demo/tracker-gw:1.0.0 tracker-gw
docker build -q -t demo/ops-console:1.0.0 ops-console
