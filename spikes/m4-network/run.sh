#!/usr/bin/env bash
# Spike §K (docs/m4-contracts.md): h2c sniffing, Run CA trust, external egress through the DNS stub.
#   ./run.sh          run h2c.mjs, tls.mjs, egress.mjs; print one PASS/FAIL line per check; remove everything
#   ./run.sh keep     same, but leave the containers/networks/volumes for inspection (SPIKE_KEEP=1)
#   ./run.sh clean    remove spike resources only
# Exit 0 when every check produced a result (PASS or FAIL); non-zero when a script crashed or a result is missing.
# Only resources labelled io.aircode.sim.spike=m4 AND named airsim-spike4-* are created/removed (never prunes).
set -u
cd "$(dirname "$0")"
LABEL=io.aircode.sim.spike=m4

clean() {
  docker ps -aq --filter label=$LABEL --filter name=airsim-spike4- | xargs -r docker rm -f >/dev/null 2>&1
  docker network ls -q --filter label=$LABEL --filter name=airsim-spike4- | xargs -r docker network rm >/dev/null 2>&1
  docker volume ls -q --filter label=$LABEL --filter name=airsim-spike4- | xargs -r docker volume rm >/dev/null 2>&1
  return 0
}

[ "${1:-}" = clean ] && { clean; echo cleaned; exit 0; }
if [ "${1:-}" = keep ]; then export SPIKE_KEEP=1; else trap clean EXIT; fi

docker version --format '{{.Server.Version}}' >/dev/null 2>&1 || { echo "docker engine not reachable"; exit 2; }
for img in "${SPIKE_PROXY_IMAGE:-aircode/air-proxy:0.1.0}" "${SPIKE_NODE_IMAGE:-node:22-alpine}"; do
  docker image inspect "$img" >/dev/null 2>&1 || { echo "missing image $img"; exit 2; }
done
clean

expect_of() { case $1 in h2c) echo 14;; tls) echo 14;; egress) echo 15;; esac; }
status=0; all=""
for s in h2c tls egress; do
  echo "== $s.mjs"
  out=$(node "$s.mjs" 2>&1); rc=$?
  echo "$out"
  n=$(echo "$out" | grep -E '^(PASS|FAIL) ' | grep -vc ':: no result')
  want=$(expect_of $s)
  if [ $rc -ne 0 ] || [ "$n" -ne "$want" ]; then
    echo "!! $s.mjs: exit=$rc results=$n (expected $want)"; status=1
  fi
  all+="$(echo "$out" | grep -E '^(PASS|FAIL) ')"$'\n'
done

pass=$(echo "$all" | grep -c '^PASS '); fail=$(echo "$all" | grep -c '^FAIL ')
echo
echo "== summary: $pass passed, $fail failed"
echo "$all" | grep -E '^(PASS|FAIL) ' | cut -c1-110
echo
echo "docker: $(docker version --format '{{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}') $(docker info --format '{{.OperatingSystem}}'); host node $(node -v)"
[ "${SPIKE_KEEP:-}" = 1 ] && echo "(kept; ./run.sh clean to remove)"
exit $status
