#!/usr/bin/env bash
# Starts the Compose demo, checks it the way a visitor uses it, and removes
# it. CI runs it on visp-gate-demo.yml (scripts/demo-compose.sh); it works on
# deploy/demo/docker-compose.yml too.
#
#   scripts/demo-smoke.sh COMPOSE_FILE
#
# COMPOSE_FILE is the path as a visitor would type it from the current
# directory: the setup step must print its next commands with that path. The
# gateway image that the file names must already be there (pulled or built).
#
# It checks that `up -d` starts everything and the setup step exits 0, that
# each file the services read is the same, byte for byte, as in this
# checkout, that the console answers, that the scripted agent passes (without
# --follow, so it stops at the write that waits for a person), and that a
# second `up -d` works. Then `down -v`, also when a check fails.
#
# COMPOSE_PROJECT_NAME (default visp-gate-demo-smoke) and VISP_GATE_DEMO_PORT
# (default 18480) keep it apart from a demo that is running.
set -euo pipefail

[[ $# -eq 1 ]] || { printf 'usage: scripts/demo-smoke.sh COMPOSE_FILE\n' >&2; exit 2; }
file=$1
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
export COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-visp-gate-demo-smoke}
export VISP_GATE_DEMO_PORT=${VISP_GATE_DEMO_PORT:-18480}
compose=(docker compose -f "$file")

say() { printf '\n== %s\n' "$*"; }
fail() {
  printf '\nDEMO SMOKE FAILED: %s\n' "$*" >&2
  "${compose[@]}" ps -a >&2 || true
  "${compose[@]}" logs --no-color --tail 80 gateway seed >&2 || true
  exit 1
}
cleanup() { "${compose[@]}" down -v --remove-orphans >/dev/null 2>&1 || true; }
trap cleanup EXIT

# Waits until the setup step has exited and requires exit code 0. (Not
# `compose wait`: it fails when the container has exited already.)
seed_done() {
  local state=
  for _ in $(seq 1 300); do
    state=$("${compose[@]}" ps --all --format '{{.State}} {{.ExitCode}}' seed)
    [[ $state == exited* ]] && break
    sleep 1
  done
  [[ $state == 'exited 0' ]] || fail "the setup step (seed) did not finish with 0 (state: ${state:-none})"
}
same_file() {
  local service=$1 target=$2 source=$3 found expected
  expected=$(sha256sum < "$root/$source" | cut -d ' ' -f 1)
  found=$("${compose[@]}" "${@:4}" "$service" sha256sum "$target" | cut -d ' ' -f 1)
  [[ $found == "$expected" ]] || fail "$target in $service differs from $source"
  printf '   %s in %s is %s\n' "$target" "$service" "$source"
}

say "up -d ($file, project $COMPOSE_PROJECT_NAME, port $VISP_GATE_DEMO_PORT)"
timeout 900 "${compose[@]}" up -d || fail 'up -d failed'
seed_done
log=$("${compose[@]}" logs --no-color seed)
grep -qF "docker compose -f $file run --rm agent --follow" <<< "$log" ||
  fail "the setup step does not print the agent command for $file"
grep -qF "docker compose -f $file down -v" <<< "$log" ||
  fail "the setup step does not print the remove command for $file"
printf '   the setup step names %s\n' "$file"

say 'the files in the containers'
same_file demo-postgres /docker-entrypoint-initdb.d/001-shop.sql deploy/demo/postgres.sql exec -T
same_file demo-postgres /docker-entrypoint-initdb.d/002-gate.sql deploy/demo/postgres-gate.sql exec -T
same_file seed /demo/demo-seed.sh scripts/demo-seed.sh run --rm -T --no-deps --entrypoint ''
same_file agent /demo/demo-agent.sh scripts/demo-agent.sh run --rm -T --no-deps --entrypoint ''

say 'the console'
curl --fail --silent --show-error --max-time 10 "http://127.0.0.1:$VISP_GATE_DEMO_PORT/readyz" >/dev/null ||
  fail "no gateway on port $VISP_GATE_DEMO_PORT"
page=$(curl --fail --silent --show-error --max-time 10 "http://127.0.0.1:$VISP_GATE_DEMO_PORT/") ||
  fail "the console does not answer on port $VISP_GATE_DEMO_PORT"
grep -qi '<html' <<< "$page" || fail "the answer on port $VISP_GATE_DEMO_PORT is not the console"
printf '   http://127.0.0.1:%s answers\n' "$VISP_GATE_DEMO_PORT"

say 'the scripted agent'
timeout 300 "${compose[@]}" run --rm -T agent || fail 'the scripted agent failed'

say 'a second up -d'
timeout 300 "${compose[@]}" up -d || fail 'the second up -d failed'
seed_done
log=$("${compose[@]}" logs --no-color seed)
grep -qF 'The database was set up before' <<< "$log" ||
  fail 'the second setup step did not reuse the demo'
timeout 300 "${compose[@]}" run --rm -T agent >/dev/null || fail 'the scripted agent failed after the second start'
printf '   the second start reused the demo, and the agent passed again\n'

say 'down -v'
"${compose[@]}" down -v --remove-orphans || fail 'down -v failed'
trap - EXIT
printf '\nDemo smoke passed: %s\n' "$file"
