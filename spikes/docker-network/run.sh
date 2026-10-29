#!/usr/bin/env bash
# Spike: verify the PRD §4.3 network topology on this Docker host.
#   ./run.sh          run all checks, then remove everything
#   ./run.sh keep     run all checks and leave the containers/networks for inspection
#   ./run.sh clean    remove spike resources only
set -u
cd "$(dirname "$0")"
CONF="$PWD/conf"
IMG=nginx:1.27-alpine
P=airsim_spike
LABEL=io.aircode.sim.run=spike
HOST_PORT=18080
PROBE_PORT=4310

pass=0; fail=0; results=()
check() { # check <id> <description> <expected:ok|fail> <command...>
  local id=$1 desc=$2 want=$3; shift 3
  local out; out=$("$@" 2>&1); local rc=$?
  local got=ok; [ $rc -ne 0 ] && got=fail
  if [ "$got" = "$want" ]; then pass=$((pass+1)); results+=("PASS  $id  $desc")
  else fail=$((fail+1)); results+=("FAIL  $id  $desc  (expected $want, got $got: $(echo "$out" | tr '\n' ' ' | cut -c1-160))"); fi
  printf '%-4s %-5s %s\n      %s\n' "$id" "$got" "$desc" "$(echo "$out" | tr '\n' ' ' | cut -c1-200)"
}
expect_out() { # expect_out <id> <description> <grep-pattern> <command...>
  local id=$1 desc=$2 pat=$3; shift 3
  local out; out=$("$@" 2>&1)
  if echo "$out" | grep -Eq "$pat"; then pass=$((pass+1)); results+=("PASS  $id  $desc")
  else fail=$((fail+1)); results+=("FAIL  $id  $desc  (want /$pat/, got: $(echo "$out" | tr '\n' ' ' | cut -c1-160))"); fi
  printf '%-4s %s\n      %s\n' "$id" "$desc" "$(echo "$out" | tr '\n' ' ' | cut -c1-200)"
}

clean() {
  docker ps -aq --filter label=$LABEL | xargs -r docker rm -f >/dev/null 2>&1
  docker network ls -q --filter label=$LABEL | xargs -r docker network rm >/dev/null 2>&1
  [ -f .probe.pid ] && kill "$(cat .probe.pid)" 2>/dev/null; rm -f .probe.pid
}

[ "${1:-}" = clean ] && { clean; echo cleaned; exit 0; }
clean

echo "== networks"
docker network create --label $LABEL --driver bridge --subnet 10.231.0.0/26 ${P}_ctl >/dev/null
docker network create --label $LABEL --driver bridge --internal --subnet 10.231.0.64/26 ${P}_sim >/dev/null
docker network create --label $LABEL --driver bridge --internal --subnet 10.231.0.128/26 ${P}_svc_a >/dev/null
docker network create --label $LABEL --driver bridge --internal --subnet 10.231.0.192/26 ${P}_svc_b >/dev/null

echo "== host probe on 127.0.0.1:$PROBE_PORT (stands in for the Protocol Server ingest)"
python3 -m http.server --bind 127.0.0.1 $PROBE_PORT >/dev/null 2>&1 & echo $! > .probe.pid
sleep 1

echo "== proxies: create on ctl (published port), connect sim+svc with static IPs, then start"
docker create --name ${P}_proxy-a --label $LABEL --network ${P}_ctl --ip 10.231.0.10 \
  -p 127.0.0.1:$HOST_PORT:8080 -v "$CONF/proxy-a.conf:/etc/nginx/nginx.conf:ro" $IMG >/dev/null
docker network connect --ip 10.231.0.70 ${P}_sim ${P}_proxy-a
docker network connect --ip 10.231.0.130 --alias b ${P}_svc_a ${P}_proxy-a
docker create --name ${P}_proxy-b --label $LABEL --network ${P}_ctl --ip 10.231.0.11 \
  -v "$CONF/proxy-b.conf:/etc/nginx/nginx.conf:ro" $IMG >/dev/null
docker network connect --ip 10.231.0.71 ${P}_sim ${P}_proxy-b
docker network connect --ip 10.231.0.194 --alias a ${P}_svc_b ${P}_proxy-b
docker start ${P}_proxy-a ${P}_proxy-b >/dev/null

echo "== targets: only on their own svc network, alias 'target', DNS -> own proxy"
docker run -d --name ${P}_target-a --label $LABEL --network ${P}_svc_a --ip 10.231.0.131 --network-alias target \
  --dns 10.231.0.130 -e TARGET_NAME=A -v "$CONF/default.conf.template:/etc/nginx/templates/default.conf.template:ro" $IMG >/dev/null
docker run -d --name ${P}_target-b --label $LABEL --network ${P}_svc_b --ip 10.231.0.195 --network-alias target \
  --dns 10.231.0.194 -e TARGET_NAME=B -v "$CONF/default.conf.template:/etc/nginx/templates/default.conf.template:ro" $IMG >/dev/null
sleep 2

ta() { docker exec ${P}_target-a "$@"; }
pa() { docker exec ${P}_proxy-a "$@"; }

echo; echo "== checks"
check      C1  "proxies started with listeners bound to per-network static IPs" ok  sh -c "docker inspect -f '{{.State.Running}}' ${P}_proxy-a ${P}_proxy-b | grep -vq false"
expect_out C2  "target-a resolves peer name 'b' to its own proxy's svc IP" '10\.231\.0\.130' ta nslookup b
expect_out C3  "A -> b:8080 goes A -> proxy-a(egress) -> proxy-b(ingress, sim) -> B" 'target=B hop=proxy-b-ingress' ta wget -qO- -T 5 http://b:8080/
expect_out C4  "proxy-b sees the caller by proxy-a's static sim IP (peer.from)" 'listener=10\.231\.0\.71:8080 from=10\.231\.0\.70' docker logs ${P}_proxy-b
check      C5  "isolation: target-a cannot reach target-b directly" fail ta wget -qO- -T 3 http://10.231.0.195/
check      C6  "isolation: target-a cannot reach proxy-b's sim IP" fail ta wget -qO- -T 3 http://10.231.0.71:8080/
check      C7  "isolation: target-a has no internet (1.1.1.1:80)" fail ta wget -qO- -T 3 http://1.1.1.1/
check      C8  "isolation: target-a cannot reach the host (host.docker.internal:$PROBE_PORT)" fail ta wget -qO- -T 3 http://host.docker.internal:$PROBE_PORT/
check      C9  "isolation: target-a cannot reach ctl gateway/proxy ctl IP" fail ta wget -qO- -T 3 http://10.231.0.10:8080/
expect_out C10 "expose: host 127.0.0.1:$HOST_PORT -> proxy-a ingress -> A" 'target=A hop=proxy-a-ingress' curl -s -m 5 http://127.0.0.1:$HOST_PORT/
expect_out C11 "expose traffic lands on proxy-a's ctl listener (DNAT to the create-time network)" 'listener=10\.231\.0\.10:8080' docker logs ${P}_proxy-a
expect_out C12 "proxy (ctl) reaches a host service bound to 127.0.0.1 via host.docker.internal" 'Directory listing|<html' ta wget -qO- -T 5 http://10.231.0.130:9999/
ta nslookup example.com >/dev/null 2>&1
sleep 1
expect_out C13 "DNS stub: target's unknown-name query is forwarded to its proxy (rule 10, P1)" 'dns-query from=' docker logs ${P}_proxy-a
expect_out C14 "embedded DNS still answers Run names with custom --dns set" '10\.231\.0\.130' ta nslookup b
expect_out C15 "self-alias: what proxy-a's own resolver returns for 'b' (informational)" '.' pa nslookup b
expect_out C16 "reverse path B -> a:8080 -> A works symmetrically" 'target=A hop=proxy-a-ingress' docker exec ${P}_target-b wget -qO- -T 5 http://a:8080/

echo; echo "== summary: $pass passed, $fail failed"
printf '%s\n' "${results[@]}"
echo; echo "docker: $(docker version --format '{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}') $(docker info --format '{{.OperatingSystem}}')"

[ "${1:-}" = keep ] && { echo "(kept; ./run.sh clean to remove)"; kill "$(cat .probe.pid)" 2>/dev/null; rm -f .probe.pid; exit $fail; }
clean
exit $fail
