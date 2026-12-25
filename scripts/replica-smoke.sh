#!/usr/bin/env bash
# Run from the repository root after building the console and gateway.
# nginx variables must stay literal in Helm values and assertions.
# shellcheck disable=SC2016
set -euo pipefail
trap 'echo "Replica check failed on line $LINENO" >&2' ERR
umask 077
# Ignore ambient database, target and gateway configuration.
for name in "${!PG@}" "${!VISP_GATE_@}"; do unset "$name"; done
chart=deploy/helm/visp-gate
helm lint "$chart"
render=$(helm template test "$chart" --set ingress.enabled=true --set-string 'ingress.annotations.nginx\.ingress\.kubernetes\.io/whitelist-source-range=192.0.2.0/24')
grep -Fq 'sessionAffinity: ClientIP' <<<"$render"
grep -Fq 'timeoutSeconds: 10800' <<<"$render"
grep -Fq 'nginx.ingress.kubernetes.io/whitelist-source-range: 192.0.2.0/24' <<<"$render"
key=$(awk '/nginx.ingress.kubernetes.io\/upstream-hash-by:/ {print $2}' <<<"$render")
[[ $key == '$cookie_vda_session$http_authorization' ]]
other=$(helm template test "$chart" --set ingress.enabled=true,ingress.className=other,service.sessionAffinity=None)
[[ $other == *'sessionAffinity: None'* && $other != *sessionAffinityConfig* && $other != *upstream-hash-by* ]]
custom=$(helm template test "$chart" --set ingress.enabled=true --set-string 'ingress.annotations.nginx\.ingress\.kubernetes\.io/upstream-hash-by=$remote_addr')
grep -Fq 'upstream-hash-by: $remote_addr' <<<"$custom"

disabled=$(helm template test "$chart" --set ingress.enabled=true,ingress.hashByCredentials=false)
[[ $disabled != *upstream-hash-by* ]]
defaults=$(helm template test "$chart")
[[ $defaults != *'kind: Ingress'* && $defaults == *'replicas: 2'* ]]
# A pod's use of the node's disk has a limit.
grep -Fq 'ephemeral-storage: 1Gi' <<<"$defaults"

dir=$(mktemp -d)
bin=${CARGO_TARGET_DIR:-target}/debug/visp-gate
declare -A gateways=()
cleanup() {
  for pid in "${gateways[@]}" ${proxy:-}; do kill "$pid" 2>/dev/null || true; done
  wait || true
  pg_ctl -D "$dir/data" -m fast stop >/dev/null 2>&1 || true
  rm -rf -- "$dir"
}
trap cleanup EXIT
export PGHOST=127.0.0.1 PGPORT=55432 PGUSER=vda
PGPASSWORD=$(openssl rand -hex 16)
export PGPASSWORD
initdb -D "$dir/data" -U vda --auth-local=trust --auth-host=scram-sha-256 --pwfile=<(echo "$PGPASSWORD") >/dev/null
pg_ctl -D "$dir/data" -l "$dir/pg.log" -o "-k $dir -h $PGHOST -p $PGPORT -c jit=off" start
createdb vda
createdb shop
psql -Xq -d shop -v ON_ERROR_STOP=1 -f deploy/demo/postgres.sql -f deploy/demo/postgres-gate.sql
export VISP_GATE_DATABASE_URL="postgres://vda:$PGPASSWORD@$PGHOST:$PGPORT/vda"
VISP_GATE_MASTER_KEY=$("$bin" gen-key)
export VISP_GATE_MASTER_KEY VISP_GATE_COOKIE_SECURE=false VISP_GATE_ALLOW_PRIVATE_TARGETS=true
export VISP_GATE_BOOTSTRAP_ADMIN_EMAIL=admin@example.com VISP_GATE_BOOTSTRAP_ADMIN_PASSWORD=local-admin-password
for port in 18191 18192; do
  VISP_GATE_BIND=127.0.0.1:$port "$bin" serve >"$dir/$port.log" 2>&1 &
  gateways[$port]=$!
  curl -fs --retry 30 --retry-connrefused --retry-delay 1 "http://127.0.0.1:$port/readyz" >/dev/null ||
    { cat "$dir/$port.log"; exit 1; }
  kill -0 "${gateways[$port]}"
done

# Exercise the rendered expression with stock nginx, including concurrent
# requests over different connections. Expose the selected port only here.
cat >"$dir/nginx.conf" <<CONF
daemon off;
pid $dir/nginx.pid;
error_log stderr;
events {}
http {
  access_log off;
  client_body_temp_path $dir/body;
  proxy_temp_path $dir/proxy;
  fastcgi_temp_path $dir/fastcgi;
  uwsgi_temp_path $dir/uwsgi;
  scgi_temp_path $dir/scgi;
  upstream gate {
    hash $key consistent;
    server 127.0.0.1:18191;
    server 127.0.0.1:18192;
  }
  server {
    listen 127.0.0.1:18190;
    location / {
      proxy_pass http://gate;
      proxy_set_header Host \$http_host;
      add_header X-Test-Upstream \$upstream_addr always;
    }
  }
}
CONF
nginx -p "$dir" -c "$dir/nginx.conf" -e stderr &
proxy=$!
base=http://127.0.0.1:18190
api=$base/api/v1
curl -fs --retry 5 --retry-connrefused --retry-delay 1 "$base/readyz" >/dev/null
kill -0 "$proxy"
VISP_GATE_DEMO_URL=$base VISP_GATE_DEMO_ADMIN_PASSWORD=$VISP_GATE_BOOTSTRAP_ADMIN_PASSWORD \
  VISP_GATE_DEMO_REVIEWER_PASSWORD=local-reviewer-password VISP_GATE_DEMO_TARGET_HOST=$PGHOST \
  VISP_GATE_DEMO_TARGET_PORT=$PGPORT VISP_GATE_DEMO_TARGET_PASSWORD=demo-local-only \
  VISP_GATE_DEMO_TOKEN_FILE="$dir/token" bash scripts/demo-seed.sh >"$dir/seed.log"

(cd web && ./node_modules/.bin/playwright test -c playwright.live.config.ts --output "$dir/results")

session=(curl -sS --max-time 25 -H 'X-Requested-With: vda' -H 'Content-Type: application/json' -b "$dir/jar")
"${session[@]}" -fc "$dir/jar" -d '{"email":"admin@example.com","password":"local-admin-password"}' "$api/auth/login" >/dev/null
# Affinity must not turn either credential into access to the other API.
[[ $("${session[@]}" -o /dev/null -w '%{http_code}' "$api/agent/whoami") == 401 ]]
[[ $(curl -sS -H "Authorization: Bearer $(cat "$dir/token")" -o /dev/null -w '%{http_code}' "$api/clusters") == 401 ]]
[[ $(curl -sS -b "$dir/jar" -X POST -o /dev/null -w '%{http_code}' "$api/auth/logout") == 403 ]]
cluster=$("${session[@]}" -fD "$dir/headers" "$api/clusters" | jq -er '.items[0].id')
upstream() { awk -F: 'tolower($1)=="x-test-upstream" {print $NF}' "$dir/headers" | tr -d '\r'; }
peer() {
  case "$1" in
    18191) echo http://127.0.0.1:18192/api/v1 ;;
    18192) echo http://127.0.0.1:18191/api/v1 ;;
    *) exit 1 ;;
  esac
}
other=$(peer "$(upstream)")
id=$(cat /proc/sys/kernel/random/uuid)
# Keep the read busy without a forbidden sleep function.
"${session[@]}" -d "{\"query_id\":\"$id\",\"sql\":\"SELECT count(*) FROM orders a CROSS JOIN orders b CROSS JOIN orders c\"}" \
  "$api/clusters/$cluster/query" >"$dir/result" &
query=$!
waiting=0
for _ in {1..100}; do
  waiting=$(psql -XAt -d shop -c "SELECT count(*) FROM pg_stat_activity WHERE usename='shop_gate' AND state='active' AND query LIKE '%CROSS JOIN%'")
  if (( waiting > 0 )); then break; fi
  kill -0 "$query"
  sleep 0.05
done
(( waiting > 0 )) || { echo "Read never reached PostgreSQL" >&2; exit 1; }
cancel() { "${session[@]}" -X POST -o /dev/null -w '%{http_code}' "$1/queries/$id/cancel"; }
[[ $(cancel "$other") == 404 ]]
[[ $(cancel "$api") == 204 ]]
wait "$query"
jq -e '.error.message == "Query cancelled"' "$dir/result" >/dev/null
echo 'Cross-node 404 and routed cancellation passed'

tool() {
  jq -n --arg name "$2" --argjson args "$3" \
    '{jsonrpc:"2.0",id:1,method:"tools/call",params:{name:$name,arguments:$args}}' |
    curl -fsS --max-time 20 -D "$dir/headers" -H "Authorization: Bearer $(cat "$dir/token")" \
      -H 'Content-Type: application/json' --data-binary @- "$1/mcp" | jq -e '.result.structuredContent'
}
read_rows() {
  tool "$api" run_query "$(jq -n --arg database "$cluster" \
    '{task:"Check routing",database:$database,sql:"SELECT id,email FROM customers ORDER BY id",max_rows:1}')"
}
page() {
  tool "$1" fetch_rows "$(jq -n --arg cursor "$2" '{task:"Next customer",cursor:$cursor,max_rows:1}')"
}
first=$(read_rows)
owner=$(upstream)
other=$(peer "$owner")
cursor=$(jq -er '.next_cursor' <<<"$first")
page "$other" "$cursor" | jq -e '.error.code=="result_expired"' >/dev/null
second=$(page "$api" "$cursor")
jq -e --arg id "$(jq -er .query_id <<<"$first")" \
  '.query_id==$id and .rows[0][0]==2 and .rows[0][1]=="••••••"' <<<"$second" >/dev/null
echo 'Cross-node expiry and routed masked page passed'

# Lose the process that has the remaining pages. Only a new read can recover.
kill -KILL "${gateways[$owner]}"
wait "${gateways[$owner]}" 2>/dev/null || true
unset 'gateways[$owner]'
page "$api" "$(jq -er '.next_cursor' <<<"$second")" | jq -e '.error.code=="result_expired"' >/dev/null
"${session[@]}" -f "$api/clusters" | jq -e --arg id "$cluster" '.items[0].id==$id' >/dev/null
read_rows | jq -e '.row_count==1 and .next_cursor!=null' >/dev/null
echo 'Owner loss, session continuity and fresh agent read passed'
