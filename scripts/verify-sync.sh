#!/usr/bin/env bash
set -euo pipefail

project="${RELAYDESK_TEST_PROJECT:-relaydesk-m13-check}"
compose() {
  docker compose --project-name "$project" --profile test "$@"
}

compose config --quiet
trap 'compose stop --timeout 15' EXIT
compose build api
compose build db-test
compose up --detach --wait --wait-timeout 120 postgres
compose run --rm --no-deps migrate
compose run --rm --no-deps db-test pnpm --filter @relaydesk/api exec vitest run --dir sync-integration --maxWorkers=1
