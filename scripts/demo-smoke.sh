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
# It checks that:
#   - Compose's own model of the file (`config --format json`) holds only
#     what the demo needs (an allow-list, see `model_rules` below): the six
#     services, each with keys from a fixed set; security_opt and cap_drop,
#     where present, exactly as the gateway has them; the project's default
#     network only; named volumes only (and, in a checkout, its own four
#     config files); a build on `init` only (and on the gateway in a
#     checkout); one published port, the gateway's 8080 on 127.0.0.1:PORT;
#   - a plain `up`, as a visitor runs it (no -d, no terminal), shows the
#     setup step, returns by itself, and exits 0, and the setup step exited 0;
#   - the setup step prints the commands for this file, the console at
#     http://localhost:PORT, and the guide for this kind of file
#     (docs/DEMO.md in a checkout, the release's page on GitHub for the one
#     file);
#   - across all the project's containers: the only published port is the
#     gateway's 8080 on 127.0.0.1:PORT; every container is on the project's
#     network, not privileged, with no added capability; no bind mount except,
#     in a checkout, its own four config files;
#   - each file the services read is the same, byte for byte, as in this
#     checkout;
#   - the console answers at the URL the setup step printed;
#   - the scripted agent passes without --follow and names the same console;
#   - a second `up -d` works and reuses the demo;
#   - with --follow, the agent waits; the reviewer the setup step printed
#     signs in, previews and approves the write through the console's API;
#     the agent prints "executed" and "changed 3 rows" and exits 0; and
#     exactly the three pending orders of one customer were cancelled, and no
#     other order changed.
# Then `down -v` and the removal of its temporary directory, whatever failed.
# Every wait has its own limit.
#
# PORT is VISP_GATE_DEMO_PORT when it is set. When it is not, the smoke does
# not set it either, so the file's own default port and URLs are what is
# tested, and PORT is 8080, the default the docs name. CI runs it that way;
# set VISP_GATE_DEMO_PORT on a machine where 8080 is taken.
# COMPOSE_PROJECT_NAME (default visp-gate-demo-smoke) keeps it apart from a
# demo that is running. It needs docker, curl and jq.
set -euo pipefail

[[ $# -eq 1 ]] || { printf 'usage: scripts/demo-smoke.sh COMPOSE_FILE\n' >&2; exit 2; }
file=$1
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
export COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME:-visp-gate-demo-smoke}
port=${VISP_GATE_DEMO_PORT:-8080}
compose=(docker compose -f "$file")
for tool in docker curl jq; do command -v "$tool" >/dev/null || { printf 'Missing tool: %s\n' "$tool" >&2; exit 2; }; done
[[ -f $file ]] || { printf 'No such file: %s\n' "$file" >&2; exit 2; }
file_dir=$(cd -- "$(dirname -- "$file")" && pwd)

checkout=false
if [[ $file == deploy/demo/docker-compose.yml ]]; then
  checkout=true
  expected_guide=docs/DEMO.md
else
  version=$(sed -n 's|^    image: ghcr.io/[^/]*/visp-gate:\(.*\)$|\1|p' "$file")
  expected_guide=https://github.com/visplabs/visp-gate/blob/v$version/docs/DEMO.md
fi
console=http://localhost:$port

work=$(mktemp -d)
agent_pid=
up_pid=
up_code=
show_up_log=false
started=$SECONDS
say() { printf '\n== %s (%ss)\n' "$*" "$((SECONDS - started))"; }
fail() {
  printf '\nDEMO SMOKE FAILED: %s\n' "$*" >&2
  if [[ $show_up_log == true && -s $work/up.log ]]; then
    printf -- '--- the output of up (last 40 lines):\n' >&2
    tail -n 40 "$work/up.log" >&2
  fi
  if [[ -s $work/agent.log ]]; then printf -- '--- the agent with --follow:\n' >&2; cat "$work/agent.log" >&2; fi
  "${compose[@]}" ps -a >&2 || true
  "${compose[@]}" logs --no-color --tail 80 gateway seed >&2 || true
  exit 1
}
# Runs on every exit. Nothing in it may stop it early: each step ignores its
# own failure, so `down -v` and the removal of the work directory always run.
cleanup() {
  set +e
  for pid in "$agent_pid" "$up_pid"; do
    [[ -n $pid ]] || continue
    kill "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
  done
  "${compose[@]}" --profile walkthrough down -v --remove-orphans >/dev/null 2>&1
  rm -rf -- "$work"
  return 0
}
trap cleanup EXIT

# The state of the setup step's container: "exited 0", "running 0", or empty.
seed_state() { "${compose[@]}" ps --all --format '{{.State}} {{.ExitCode}}' seed 2>/dev/null || true; }
seed_verdict() {
  case $1 in
    'exited 0') ;;
    exited*) fail "the setup step (seed) exited with ${1#exited }" ;;
    *) fail "the setup step (seed) did not finish in 600 s (state: ${1:-no container})" ;;
  esac
}
# Waits until the setup step has exited, and requires exit code 0. (Not
# `compose wait`: it fails when the container has exited already.) With the
# first, plain `up` running, it stops as soon as `up` has returned without a
# finished setup step.
seed_done() {
  local state=
  for _ in $(seq 1 600); do
    state=$(seed_state)
    [[ $state == exited* ]] && break
    if [[ -n $up_pid ]] && ! kill -0 "$up_pid" 2>/dev/null; then
      if wait "$up_pid"; then up_code=0; else up_code=$?; fi
      up_pid=
      state=$(seed_state)
      [[ $state == exited* ]] && break
      fail "up exited with $up_code before the setup step finished (setup step: ${state:-no container})"
    fi
    sleep 1
  done
  seed_verdict "$state"
}
# A line that the setup step must have printed, exactly.
printed() {
  grep -qxF -- "$1" "$work/seed.log" || fail "the setup step did not print this line: '$1'"
  printf '   printed: %s\n' "${1#"${1%%[! ]*}"}"
}
same_file() {
  local service=$1 target=$2 source=$3 found expected
  expected=$(sha256sum < "$root/$source" | cut -d ' ' -f 1)
  found=$("${compose[@]}" "${@:4}" "$service" sha256sum "$target" | cut -d ' ' -f 1)
  [[ $found == "$expected" ]] || fail "$target in $service differs from $source"
  printf '   %s in %s is %s\n' "$target" "$service" "$source"
}
shop() { "${compose[@]}" exec -T demo-postgres psql -U demo -d shop -v ON_ERROR_STOP=1 -tAc "$1"; }
# One call of the console's API as the reviewer. The answer is left in
# $work/answer.json; the HTTP status must be the expected one.
api() {
  local method=$1 path=$2 expected=$3 body=${4-} status
  local -a args=(--silent --show-error --max-time 60 --request "$method" --header 'X-Requested-With: vda'
    --cookie "$work/cookies" --cookie-jar "$work/cookies" --output "$work/answer.json" --write-out '%{http_code}')
  [[ -n $body ]] && args+=(--header 'Content-Type: application/json' --data-binary "$body")
  status=$(curl "${args[@]}" "$console/api/v1$path") || fail "$method $path: no answer"
  [[ $status == "$expected" ]] || fail "$method $path: HTTP $status, expected $expected: $(head -c 600 "$work/answer.json")"
}

# The allow-list on Compose's resolved model. It prints one line for each
# thing that is not allowed; anything it does not name is refused. The keys
# are those the six services have today in `config --format json`.
model_rules=$(cat <<'JQ'
["agent", "demo-postgres", "gateway", "init", "metadata", "seed"] as $names
| ["attach", "build", "cap_drop", "command", "configs", "depends_on", "entrypoint", "environment",
   "healthcheck", "image", "networks", "ports", "profiles", "pull_policy", "read_only",
   "security_opt", "volumes"] as $keys
| (.volumes // {} | keys) as $volumes
| [{mode: "ingress", host_ip: "127.0.0.1", target: 8080, published: $port, protocol: "tcp"}] as $gateway_ports
| (if (.services | keys) != $names
   then "services: \(.services | keys | join(", ")); expected exactly \($names | join(", "))" else empty end),
  (keys - ["configs", "name", "networks", "services", "volumes"] | .[] | select(startswith("x-") | not)
   | "top-level key not allowed: \(.)"),
  (if (.networks // {} | keys) != ["default"]
   then "networks: \(.networks // {} | keys | join(", ")); expected only the project's default" else empty end),
  (.networks.default // {} | select(. != {name: ($project + "_default"), ipam: {}})
   | "the default network must be the project's own, with no options: \(tojson)"),
  (.volumes // {} | to_entries[] | select(.value != {name: ($project + "_" + .key)})
   | "volume \(.key) must be a plain named volume: \(.value | tojson)"),
  (.configs // {} | to_entries[]
   | select(if $checkout then (.value | keys) != ["file", "name"] or (.value.file | startswith($root + "/") | not)
            else (.value | keys) != ["content", "name"] end)
   | "config \(.key) not allowed: \(.value | del(.content) | tojson)"),
  (.services | to_entries[] | .key as $s | .value as $v
   | (($v | keys) - $keys | .[] | "\($s): key not allowed: \(.)"),
     ($v.security_opt | select(. != null and . != ["no-new-privileges:true"])
      | "\($s): security_opt must be [\"no-new-privileges:true\"]: \(tojson)"),
     ($v.cap_drop | select(. != null and . != ["ALL"]) | "\($s): cap_drop must be [\"ALL\"]: \(tojson)"),
     ($v.networks | select(. != {default: null}) | "\($s): networks must be the default network only: \(tojson)"),
     ($v.volumes // [] | .[] | select(.type != "volume" or (.source as $source | $volumes | index($source) | not))
      | "\($s): mount not allowed: \(tojson)"),
     ($v.build | select(. != null)
      | select(($s == "init" and (keys == ["context", "dockerfile_inline"]) and .context == $dir) or
               ($checkout and $s == "gateway" and . == {context: $root, dockerfile: "Dockerfile"}) | not)
      | "\($s): build not allowed: \(tojson)"),
     ($v.ports | select(. != null and ($s != "gateway" or . != $gateway_ports)) | "\($s): ports not allowed: \(tojson)")),
  (if .services.gateway.ports == null then "gateway: publishes no port; expected \($gateway_ports | tojson)" else empty end),
  (if .services.init.build == null then "init: does not build the tools image" else empty end)
JQ
)

say "Compose's model of $file (project $COMPOSE_PROJECT_NAME, port $port)"
"${compose[@]}" --profile walkthrough config --format json > "$work/config.json" 2> "$work/config.err" ||
  fail "compose config failed: $(cat "$work/config.err")"
jq -r --arg port "$port" --arg project "$COMPOSE_PROJECT_NAME" --arg root "$root" --arg dir "$file_dir" \
  --argjson checkout "$checkout" "$model_rules" "$work/config.json" > "$work/model-problems" ||
  fail 'the allow-list could not read the model'
[[ ! -s $work/model-problems ]] || fail "the model holds what the demo must not have:
$(sed 's/^/   /' "$work/model-problems")"
printf '   six services, allowed keys only, default network only, named volumes only, one port: 127.0.0.1:%s\n' "$port"

say "up, as a visitor runs it"
show_up_log=true
timeout 900 "${compose[@]}" up < /dev/null > "$work/up.log" 2>&1 &
up_pid=$!
seed_done
# The setup step has exited; `up` must now return by itself.
if [[ -n $up_pid ]]; then
  for _ in $(seq 1 60); do kill -0 "$up_pid" 2>/dev/null || break; sleep 1; done
  kill -0 "$up_pid" 2>/dev/null && fail 'up did not return within 60 s after the setup step exited'
  if wait "$up_pid"; then up_code=0; else up_code=$?; fi
  up_pid=
fi
[[ $up_code == 0 ]] || fail "up exited with $up_code"
sed -n 's/^seed-1 *| //p' "$work/up.log" > "$work/up-seed.log"
for line in 'The gate is running. Three things to do:' "Steps and what to look for: $expected_guide"; do
  grep -qxF -- "$line" "$work/up-seed.log" || fail "the output of up does not show this line of the setup step: '$line'"
done
show_up_log=false
printf '   up showed the setup step, returned, and exited 0\n'
"${compose[@]}" logs --no-color --no-log-prefix seed > "$work/seed.log"

say 'what the setup step printed'
printed "     docker compose -f $file run --rm agent --follow"
printed "2. Open the console:  $console"
printed "Remove everything:  docker compose -f $file down -v"
printed "Steps and what to look for: $expected_guide"
reviewer=$(sed -n 's/^ *Sign in as *//p' "$work/seed.log" | head -n 1)
reviewer_password=$(sed -n 's/^ *Password *//p' "$work/seed.log" | head -n 1)
[[ -n $reviewer && -n $reviewer_password ]] || fail 'the setup step did not print the reviewer and their password'

say 'the running containers'
# The bind mounts that a checkout may have: its own config files, which
# Compose binds. The one file has none.
allowed='[]'
if [[ $checkout == true ]]; then
  allowed=$(jq -c '[.configs[].file]' "$work/config.json")
fi
# shellcheck disable=SC2046 # one argument per container id
docker inspect $("${compose[@]}" ps --all --quiet) > "$work/inspect.json"
bindings=$(jq -c '[.[] | {service: .Config.Labels["com.docker.compose.service"],
  ports: (.HostConfig.PortBindings // {} | to_entries | map({(.key): (.value | map(.HostIp + ":" + .HostPort))}) | add)}
  | select(.ports != null)]' "$work/inspect.json")
[[ $bindings == "[{\"service\":\"gateway\",\"ports\":{\"8080/tcp\":[\"127.0.0.1:$port\"]}}]" ]] ||
  fail "the only published port should be the gateway's 8080 on 127.0.0.1:$port; published: $bindings"
printf '   the only published port: gateway 8080 on 127.0.0.1:%s\n' "$port"
odd=$(jq -c --arg network "${COMPOSE_PROJECT_NAME}_default" '[.[] | select(.HostConfig.NetworkMode != $network
  or .HostConfig.Privileged or (.HostConfig.CapAdd // [] | length) > 0) | .Name]' "$work/inspect.json")
[[ $odd == '[]' ]] || fail "containers off the project network, privileged, or with added capabilities: $odd"
binds=$(jq -c --argjson allowed "$allowed" '[.[] | .Name as $name | .Mounts[] | select(.Type == "bind")
  | select(.Source as $source | $allowed | index($source) | not) | {($name): .Source}]' "$work/inspect.json")
[[ $binds == '[]' ]] || fail "bind mounts that the demo must not have: $binds"
used=$(jq '[.[].Mounts[] | select(.Type == "bind")] | length' "$work/inspect.json")
printf '   all on the project network, none privileged; bind mounts: %s\n' "$used"

say 'the files in the containers'
same_file demo-postgres /docker-entrypoint-initdb.d/001-shop.sql deploy/demo/postgres.sql exec -T
same_file demo-postgres /docker-entrypoint-initdb.d/002-gate.sql deploy/demo/postgres-gate.sql exec -T
same_file seed /demo/demo-seed.sh scripts/demo-seed.sh run --rm -T --no-deps --entrypoint ''
same_file agent /demo/demo-agent.sh scripts/demo-agent.sh run --rm -T --no-deps --entrypoint ''

say 'the console'
curl --fail --silent --show-error --max-time 10 "$console/readyz" >/dev/null || fail "no gateway at $console"
page=$(curl --fail --silent --show-error --max-time 10 "$console/") || fail "the console does not answer at $console"
grep -qi '<html' <<< "$page" || fail "the answer at $console is not the console"
printf '   %s answers\n' "$console"

say 'the scripted agent'
timeout 300 "${compose[@]}" run --rm -T agent > "$work/agent-once.log" 2>&1 ||
  { cat "$work/agent-once.log" >&2; fail 'the scripted agent failed (or took more than 300 s)'; }
grep -qF 'Run this again with --follow' "$work/agent-once.log" || fail 'the scripted agent did not end as the demo says'
grep -qxF "Now it is your turn. Open $console/approvals and sign in as" "$work/agent-once.log" ||
  fail "the scripted agent does not send the person to $console/approvals"
printf '   passed, and sends the person to %s/approvals\n' "$console"

say 'a second up -d'
timeout 300 "${compose[@]}" up -d || fail 'the second up -d failed (or took more than 300 s)'
seed_done
"${compose[@]}" logs --no-color --no-log-prefix seed > "$work/seed.log"
grep -qF 'The database was set up before' "$work/seed.log" || fail 'the second setup step did not reuse the demo'
printf '   the setup step reused the demo\n'

say 'a person approves the write (agent with --follow)'
shop "SELECT id, customer_id, status FROM orders ORDER BY id" > "$work/orders-before" || fail 'cannot read the orders'
timeout 420 "${compose[@]}" run --rm -T agent --follow > "$work/agent.log" 2>&1 &
agent_pid=$!
for _ in $(seq 1 180); do
  grep -qF 'Waiting for a person to decide' "$work/agent.log" && break
  kill -0 "$agent_pid" 2>/dev/null || fail 'the agent stopped before it waited for a person'
  sleep 1
done
grep -qF 'Waiting for a person to decide' "$work/agent.log" || fail 'the agent did not wait for a person within 180 s'
approval=$(sed -n 's/^   request   \([0-9a-f-]\{36\}\)$/\1/p' "$work/agent.log" | tail -n 1)
customer=$(sed -n 's/^   customer \([0-9]*\) has 3 pending orders$/\1/p' "$work/agent.log" | tail -n 1)
[[ -n $approval ]] || fail 'the agent did not print its request'
[[ -n $customer ]] || fail 'the agent did not find a customer with 3 pending orders'
printf '   the agent waits on request %s (customer %s)\n' "$approval" "$customer"

api POST /auth/login 200 "$(jq -n --arg email "$reviewer" --arg password "$reviewer_password" '{email:$email,password:$password}')"
api GET "/approvals/$approval" 200
jq --exit-status '.status == "pending" and .preview == null and .agent.name == "demo-agent"' "$work/answer.json" >/dev/null ||
  fail "the request should wait for a preview: $(jq -c '{status, preview, agent}' "$work/answer.json")"
api POST "/approvals/$approval/preview" 200
jq --exit-status '.preview.affected_rows == 3 and .preview.before.total == 3 and .preview.after.total == 3' "$work/answer.json" >/dev/null ||
  fail "the preview should show 3 rows before and after: $(jq -c '.preview | {affected_rows, before: .before.total, after: .after.total}' "$work/answer.json")"
printf '   %s previewed it: 3 rows before and after\n' "$reviewer"
api POST "/approvals/$approval/approve" 200 '{"note":"demo smoke","run":true}'
jq --exit-status '.status == "executed" and .receipt.affected_rows == 3' "$work/answer.json" >/dev/null ||
  fail "approve and run should execute the write on 3 rows: $(jq -c '{status, error, error_code}' "$work/answer.json")"
printf '   %s approved and ran it: executed, 3 rows\n' "$reviewer"
api POST /auth/logout 204

# The agent asks every 15 seconds.
for _ in $(seq 1 90); do kill -0 "$agent_pid" 2>/dev/null || break; sleep 1; done
kill -0 "$agent_pid" 2>/dev/null && fail 'the agent did not learn the outcome within 90 s'
if wait "$agent_pid"; then code=0; else code=$?; fi
agent_pid=
[[ $code == 0 ]] || fail "the agent with --follow exited with $code"
grep -qE '^   status +executed' "$work/agent.log" || fail 'the agent did not print the status executed'
grep -qE '^   changed +3 rows$' "$work/agent.log" || fail 'the agent did not print "changed 3 rows"'
printf '   the agent printed: executed, changed 3 rows, and exited 0\n'

shop "SELECT id, customer_id, status FROM orders ORDER BY id" > "$work/orders-after" || fail 'cannot read the orders'
diff "$work/orders-before" "$work/orders-after" > "$work/orders.diff" || true
found=$(sed -n 's/^> //p' "$work/orders.diff")
changed=$(grep -c '^[<>]' "$work/orders.diff" || true)
expected=$(awk -F '|' -v c="$customer" '$2 == c && $3 == "pending" { print $1 "|" $2 "|cancelled" }' "$work/orders-before")
# Three rows out (as they were) and three in (cancelled), and nothing else.
[[ $changed == 6 && $(wc -l <<< "$expected") == 3 && $found == "$expected" ]] ||
  fail "exactly the 3 pending orders of customer $customer should be cancelled; the changed orders are: ${found:-none}"
printf '   in the database: orders %s cancelled, no other order changed\n' "$(cut -d '|' -f 1 <<< "$found" | paste -sd ' ')"

say 'down -v'
"${compose[@]}" --profile walkthrough down -v --remove-orphans || fail 'down -v failed'
trap - EXIT
rm -rf -- "$work"
printf '\nDemo smoke passed: %s in %ss\n' "$file" "$((SECONDS - started))"
