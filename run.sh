#!/usr/bin/env bash
# Service script for air-simulator: start | stop | restart | status | logs | doctor
set -u
cd "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)" || exit 1

RUN_DIR=".run"
PID_FILE="$RUN_DIR/server.pid"
LOG_FILE="$RUN_DIR/server.log"
PROXY_IMAGE="aircode/air-proxy:0.1.0"
CLIENT_SRC="packages/protocol-server/client/src"
CLIENT_DIST="packages/protocol-server/client/dist"
URL="http://localhost:4300"

is_running() {
  [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null
}

ensure_mongo() {
  if ! command -v docker >/dev/null 2>&1; then echo "docker not found" >&2; return 1; fi
  if ! docker inspect mongodb >/dev/null 2>&1; then
    echo "MongoDB container 'mongodb' does not exist. Create it with:" >&2
    echo "  docker run -d --name mongodb -p 27017:27017 mongo:7" >&2
    return 1
  fi
  if [ "$(docker inspect -f '{{.State.Running}}' mongodb 2>/dev/null)" != "true" ]; then
    echo "Starting mongodb container..."
    docker start mongodb >/dev/null || return 1
  fi
}

client_stale() {
  [ ! -d "$CLIENT_DIST" ] && return 0
  [ -n "$(find "$CLIENT_SRC" -type f -newer "$CLIENT_DIST" 2>/dev/null | head -n 1)" ]
}

cmd_start() {
  if is_running; then echo "Already running (pid $(cat "$PID_FILE")): $URL"; return 0; fi
  mkdir -p "$RUN_DIR"
  [ -d node_modules ] || npm install || exit 1
  ensure_mongo || exit 1
  if client_stale; then
    echo "Building client..."
    npm run build:client || exit 1
  fi
  if ! docker image inspect "$PROXY_IMAGE" >/dev/null 2>&1; then
    echo "Building proxy image..."
    npm run build:proxy || exit 1
  fi
  nohup node packages/protocol-server/server/index.js >>"$LOG_FILE" 2>&1 &
  echo $! >"$PID_FILE"
  sleep 1
  if is_running; then echo "Started (pid $(cat "$PID_FILE")): $URL"; else echo "Failed to start; see $LOG_FILE" >&2; exit 1; fi
}

cmd_stop() {
  if ! is_running; then echo "Not running"; rm -f "$PID_FILE"; return 0; fi
  local pid; pid=$(cat "$PID_FILE")
  kill "$pid" 2>/dev/null
  for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 0.5; done
  kill -0 "$pid" 2>/dev/null && kill -9 "$pid" 2>/dev/null
  rm -f "$PID_FILE"
  echo "Stopped"
}

cmd_status() {
  if is_running; then echo "Running (pid $(cat "$PID_FILE")): $URL"; else echo "Not running"; return 1; fi
}

cmd_logs() {
  mkdir -p "$RUN_DIR"; touch "$LOG_FILE"
  tail -f "$LOG_FILE"
}

port_owner_pids() {
  if command -v lsof >/dev/null 2>&1; then lsof -t -iTCP:"$1" -sTCP:LISTEN 2>/dev/null; fi
}

cmd_doctor() {
  local fails=0
  pass() { echo "PASS  $1"; }
  warn() { echo "WARN  $1"; }
  fail() { echo "FAIL  $1"; fails=$((fails+1)); }

  local major
  major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
  if [ "$major" -ge 22 ]; then pass "Node $(node -v)"; else fail "Node >= 22 required (found: $(node -v 2>/dev/null || echo none))"; fi

  local docker_ok=0
  if docker info >/dev/null 2>&1; then pass "docker reachable"; docker_ok=1; else fail "docker not reachable"; fi

  if [ $docker_ok -eq 1 ]; then
    if [ "$(docker inspect -f '{{.State.Running}}' mongodb 2>/dev/null)" = "true" ]; then pass "mongodb container running"; else fail "mongodb container not running (docker start mongodb)"; fi
    if docker image inspect "$PROXY_IMAGE" >/dev/null 2>&1; then pass "proxy image $PROXY_IMAGE present"; else warn "proxy image $PROXY_IMAGE missing (npm run build:proxy)"; fi
    if docker image inspect node:22-alpine >/dev/null 2>&1; then pass "node:22-alpine image present"; else warn "node:22-alpine image missing (docker pull node:22-alpine)"; fi
  fi

  if [ -f node_modules/protocol-designer/package.json ]; then pass "Designer checkout reachable"; else fail "Designer checkout not reachable (node scripts/link-designer.mjs)"; fi

  local own=""; is_running && own=$(cat "$PID_FILE")
  for port in 4300 4310; do
    local pids; pids=$(port_owner_pids "$port")
    if [ -z "$pids" ]; then pass "port $port free"
    elif [ -n "$own" ] && [ "$pids" = "$own" ]; then pass "port $port owned by our pid $own"
    else warn "port $port in use by pid(s): $(echo $pids)"; fi
  done

  if [ "$(uname -s)" = "Linux" ]; then
    if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
      warn "ufw active: allow docker bridge -> host:4310 (e.g. ufw allow from 172.16.0.0/12 to any port 4310)"
    fi
    if command -v firewall-cmd >/dev/null 2>&1 && firewall-cmd --state 2>/dev/null | grep -q running; then
      warn "firewalld active: allow docker bridge -> host:4310"
    fi
  fi

  [ $fails -eq 0 ]
}

case "${1:-start}" in
  start) cmd_start ;;
  stop) cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  status) cmd_status ;;
  logs) cmd_logs ;;
  doctor) cmd_doctor ;;
  *) echo "Usage: $0 {start|stop|restart|status|logs|doctor}" >&2; exit 2 ;;
esac
