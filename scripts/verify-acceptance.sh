#!/usr/bin/env bash
set -euo pipefail

directory="${RELAYDESK_ACCEPTANCE_LOGS:-}"
if [[ -z "$directory" ]]; then directory="$(mktemp -d "${TMPDIR:-/tmp}/relaydesk-acceptance.XXXXXX")"; fi
mkdir -p "$directory"
result=0
run() {
  local name="$1"
  shift
  printf 'Running %s\n' "$name"
  if "$@" >"$directory/$name.log" 2>&1; then
    printf 'PASS %s · %s/%s.log\n' "$name" "$directory" "$name"
  else
    printf 'FAIL %s · %s/%s.log\n' "$name" "$directory" "$name"
    tail -22 "$directory/$name.log"
    result=1
  fi
}

core() {
    run build pnpm build
    run typecheck pnpm typecheck
    run lint pnpm lint
    run typescript pnpm test
    run python pnpm test:python
}

data() {
    run jsonb env RELAYDESK_TEST_PROJECT=relaydesk-m20-db-check RELAYDESK_APP_SUBNET=10.87.250.0/24 RELAYDESK_INGRESS_IP=10.87.250.10 bash scripts/verify-db.sh
    run commands env RELAYDESK_TEST_PROJECT=relaydesk-m20-commands-check RELAYDESK_APP_SUBNET=10.87.251.0/24 RELAYDESK_INGRESS_IP=10.87.251.10 bash scripts/verify-commands.sh
    run sync env RELAYDESK_TEST_PROJECT=relaydesk-m20-sync-check RELAYDESK_APP_SUBNET=10.87.252.0/24 RELAYDESK_INGRESS_IP=10.87.252.10 bash scripts/verify-sync.sh
    run identity env RELAYDESK_TEST_PROJECT=relaydesk-m20-identity-check RELAYDESK_APP_SUBNET=10.87.253.0/24 RELAYDESK_INGRESS_IP=10.87.253.10 bash scripts/verify-identity.sh api
}

case "${1:-all}" in
  all|core) core; data; run service-failures bash scripts/verify-services.sh ;;
  data) data ;;
  browser) ;;
  *) printf '%s\n' 'Usage: bash scripts/verify-acceptance.sh [all|core|data|browser]'; exit 2 ;;
esac

if [[ "${1:-all}" == all || "${1:-all}" == browser ]]; then
  run indexeddb node scripts/verify-indexeddb.mjs
  run browser env RELAYDESK_OFFLINE_TEST_PROJECT=relaydesk-m20-check bash scripts/verify-offline.sh acceptance
fi
exit "$result"
