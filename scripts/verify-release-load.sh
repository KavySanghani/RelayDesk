#!/usr/bin/env bash
set -euo pipefail

project=relaydesk-m21-check
network="${project}_ingress"
origin=http://127.0.0.1:18121
image=grafana/k6:2.3.0
target="${1:-10}"
case "$target" in
  10|50) ;;
  *) printf '%s\n' "Usage: bash scripts/verify-release-load.sh [10|50] [evidence-directory]" >&2; exit 2 ;;
esac

directory="${2:-}"
if [[ -z "$directory" ]]; then
  directory="$(mktemp -d "${TMPDIR:-/tmp}/relaydesk-load-evidence.XXXXXX")"
fi
mkdir -p "$directory"
directory="$(cd "$directory" && pwd -P)"
source_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
uid_gid="$(id -u):$(id -g)"
fixture_dir="$(mktemp -d "${TMPDIR:-/tmp}/relaydesk-load-fixtures.XXXXXX")"
chmod 700 "$fixture_dir"
trap 'rm -f "$fixture_dir"/owners.json "$fixture_dir"/host.json "$fixture_dir"/container.json; rmdir "$fixture_dir"' EXIT

curl --fail --silent --show-error "$origin/api/v1/health/ready" >/dev/null
docker network inspect "$network" --format '{{.Name}}' >/dev/null
docker image inspect "$image" --format 'k6 image {{.Id}} {{.Architecture}}' > "$directory/environment.log"
docker version --format 'Docker {{.Server.Version}} {{.Server.Os}}/{{.Server.Arch}}' >> "$directory/environment.log"
docker info --format 'Docker VM logical CPUs {{.NCPU}} memory bytes {{.MemTotal}}' >> "$directory/environment.log"
uname -srm >> "$directory/environment.log"
printf 'Ingress network %s, base %s, PostgreSQL pool configured from api environment/default\n' "$network" "$origin" >> "$directory/environment.log"
{
  umask 077
  node "$source_root/scripts/verify-release-load-fixtures.mjs" "$origin" 10 host > "$fixture_dir/host.json"
  if [[ "$target" == 50 ]]; then
    docker run --rm --pull never --network "$network" \
      --mount "type=bind,source=$source_root/scripts/verify-release-load-fixtures.mjs,target=/fixture.mjs,readonly" \
      --entrypoint node "${project}-api:local" /fixture.mjs http://ingress:8080 40 container > "$fixture_dir/container.json"
  fi
  node --input-type=module - "$fixture_dir" <<'JS' > "$fixture_dir/owners.json"
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
const folder = process.argv[2];
const files = ["host.json", "container.json"].map((name) => join(folder, name));
process.stdout.write(JSON.stringify(files.filter(existsSync).flatMap((file) => JSON.parse(readFileSync(file, "utf8")))));
JS
}

sample_resources() {
  while kill -0 "$1" 2>/dev/null; do
    date -u '+%Y-%m-%dT%H:%M:%SZ'
    docker stats --no-stream --format '{{.Name}} cpu={{.CPUPerc}} memory={{.MemUsage}}' \
      "${project}-ingress-1" "${project}-api-1" "${project}-postgres-1" \
      "${project}-redis-1" "${project}-intelligence-1"
    docker compose --project-name "$project" exec -T postgres psql -XAtq -v ON_ERROR_STOP=1 -U relaydesk -d relaydesk -c "
      SELECT json_build_object('postgresClientConnections',count(*),
        'active',count(*) FILTER (WHERE state='active'),
        'lockWaits',count(*) FILTER (WHERE wait_event_type='Lock'),
        'nonClientWaits',count(*) FILTER (WHERE state='active' AND wait_event_type IS NOT NULL AND wait_event_type <> 'Client'))
      FROM pg_stat_activity WHERE backend_type='client backend' AND datname=current_database() AND pid<>pg_backend_pid();"
    sleep 12
  done
}

run_load() {
  local users="$1" run load_pid resource_pid outcome=0
  run="$(node --input-type=module -e 'import { randomBytes } from "node:crypto"; console.log(randomBytes(8).toString("hex").slice(0, 15))')"
  docker run --rm --pull never --network "$network" --user "$uid_gid" \
    --mount "type=bind,source=$fixture_dir/owners.json,target=/fixtures/owners.json,readonly" \
    --mount "type=bind,source=$source_root/scripts/verify-release-load.k6.js,target=/bench.js,readonly" \
    -e "RELAYDESK_LOAD_VUS=$users" -e "RELAYDESK_LOAD_RUN=$run" "$image" run --quiet /bench.js \
    > "$directory/k6-$users.json" 2> "$directory/k6-$users.log" &
  load_pid=$!
  sample_resources "$load_pid" > "$directory/resources-$users.log" 2>&1 &
  resource_pid=$!
  wait "$load_pid" || outcome=$?
  wait "$resource_pid"
  printf 'k6 %s VUs exit %s. Evidence %s\n' "$users" "$outcome" "$directory"
  return "$outcome"
}

run_load 10
if [[ "$target" == 50 ]]; then run_load 50; fi
