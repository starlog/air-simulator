#!/usr/bin/env bash
# Builds the two demo platform images: demo/inventory-api:1.0.0 and demo/order-web:1.0.0.
set -euo pipefail
cd "$(dirname "$0")"
docker build -q -t demo/inventory-api:1.0.0 inventory-api
docker build -q -t demo/order-web:1.0.0 order-web
