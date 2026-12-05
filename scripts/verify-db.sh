#!/usr/bin/env bash
set -euo pipefail

export RELAYDESK_PORT=18084
project="${RELAYDESK_TEST_PROJECT:-relaydesk-m04-check}"
base_url="http://127.0.0.1:${RELAYDESK_PORT}"

compose() {
  docker compose --project-name "$project" --profile test "$@"
}

compose config --quiet
trap 'compose stop --timeout 15' EXIT
for service in ingress api intelligence db-test; do
  compose build "$service"
done
compose up --detach --wait --wait-timeout 180 ingress postgres redis intelligence
compose logs --tail 10 migrate
compose run --rm --no-deps db-test

curl -fsS --max-time 10 "$base_url/api/v1/health/ready"
compose stop postgres
[[ "$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$base_url/api/v1/health/ready")" == 503 ]]
[[ "$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$base_url/api/v1/health/live")" == 200 ]]
compose up --detach --wait --wait-timeout 90 postgres

restore_db="relaydesk_m04_restore_$(date -u +%s)_$$"
compose exec -T postgres createdb -U relaydesk "$restore_db"
compose exec -T postgres pg_dump -U relaydesk -d relaydesk -Fc |
  compose exec -T postgres pg_restore -U relaydesk -d "$restore_db" --exit-on-error
primary_history="$(compose exec -T postgres psql -U relaydesk -d relaydesk -v ON_ERROR_STOP=1 -Atc 'SELECT version, checksum FROM schema_migrations ORDER BY version')"
restored_history="$(compose exec -T postgres psql -U relaydesk -d "$restore_db" -v ON_ERROR_STOP=1 -Atc 'SELECT version, checksum FROM schema_migrations ORDER BY version')"
[[ -n "$primary_history" && "$primary_history" == "$restored_history" ]]
printf '\n%s\n' "M04 integration and schema backup/restore passed in the isolated local project."
