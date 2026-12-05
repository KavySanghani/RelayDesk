#!/usr/bin/env bash
set -euo pipefail
export RELAYDESK_PORT=18089
export RELAYDESK_OFFLINE_TEST_PROJECT="${RELAYDESK_OFFLINE_TEST_PROJECT:-relaydesk-m09-check}"
export RELAYDESK_APP_SUBNET="${RELAYDESK_APP_SUBNET:-10.87.249.0/24}"
export RELAYDESK_INGRESS_IP="${RELAYDESK_INGRESS_IP:-10.87.249.10}"
project="$RELAYDESK_OFFLINE_TEST_PROJECT"
compose() {
  docker compose --project-name "$project" "$@"
}
compose config --quiet
trap 'compose stop --timeout 15' EXIT
for service in ingress api intelligence; do
  compose build "$service"
done
compose up --detach --wait --wait-timeout 180 ingress postgres redis intelligence
if [[ "${1:-}" != remaining ]]; then node scripts/verify-offline-browser.mjs; fi
case "${1:-}" in
  studio) node scripts/verify-studio-browser.mjs ;;
  context) node scripts/verify-studio-browser.mjs --context ;;
  workflow) node scripts/verify-studio-browser.mjs --context --workflow ;;
  sync)
    node scripts/verify-studio-browser.mjs --context --workflow
    node scripts/verify-browser-sync.mjs
    ;;
  recovery) node scripts/verify-recovery-browser.mjs ;;
  conflicts) node scripts/verify-browser-sync.mjs --conflicts ;;
  resume)
    node scripts/verify-studio-browser.mjs --context --workflow
    node scripts/verify-resume-browser.mjs
    ;;
  actions) node scripts/verify-studio-browser.mjs --context --workflow --actions ;;
  acceptance)
    result=0
    node scripts/verify-studio-browser.mjs --context --workflow --actions || result=1
    node scripts/verify-studio-browser.mjs --held-successor || result=1
    node scripts/verify-browser-sync.mjs --conflicts || result=1
    node scripts/verify-recovery-browser.mjs || result=1
    node scripts/verify-resume-browser.mjs || result=1
    node scripts/verify-identity-browser.mjs || result=1
    if [[ -n "${RELAYDESK_VISUAL_DIR:-}" ]]; then node scripts/verify-visual-browser.mjs || result=1; fi
    exit "$result"
    ;;
  remaining)
    result=0
    node scripts/verify-studio-browser.mjs --context --workflow --actions || result=1
    node scripts/verify-browser-sync.mjs --conflicts || result=1
    node scripts/verify-resume-browser.mjs || result=1
    node scripts/verify-visual-browser.mjs || result=1
    exit "$result"
    ;;
esac
