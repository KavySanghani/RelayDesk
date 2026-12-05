#!/usr/bin/env bash
set -euo pipefail
export RELAYDESK_PORT="${RELAYDESK_PORT:-18090}"
export RELAYDESK_SERVICES_TEST_PROJECT="${RELAYDESK_SERVICES_TEST_PROJECT:-relaydesk-m19-check}"
export RELAYDESK_APP_SUBNET="${RELAYDESK_APP_SUBNET:-10.87.241.0/24}"
export RELAYDESK_INGRESS_IP="${RELAYDESK_INGRESS_IP:-10.87.241.10}"
compose() { docker compose --project-name "$RELAYDESK_SERVICES_TEST_PROJECT" "$@"; }
trap 'compose unpause intelligence >/dev/null 2>&1 || true; compose stop --timeout 15' EXIT
compose config --quiet
for service in ingress api intelligence; do
  compose build "$service"
done
compose up --detach --wait --wait-timeout 150 ingress redis intelligence
node scripts/verify-services.mjs
