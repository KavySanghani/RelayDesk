#!/usr/bin/env bash
set -euo pipefail
export RELAYDESK_PORT=18086
project="${RELAYDESK_TEST_PROJECT:-relaydesk-m06-check}"
compose() {
  docker compose --project-name "$project" --profile test "$@"
}
compose config --quiet
trap 'compose stop --timeout 15' EXIT
for service in ingress api intelligence db-test; do
  compose build "$service"
done
compose up --detach --wait --wait-timeout 180 ingress postgres redis intelligence
compose run --rm --no-deps db-test pnpm --filter @relaydesk/api test:identity
if [[ "${1:-}" != api ]]; then node scripts/verify-identity-browser.mjs; fi
