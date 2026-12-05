#!/usr/bin/env bash
set -euo pipefail

export RELAYDESK_PORT=18121
export RELAYDESK_APP_SUBNET=10.88.240.0/24
export RELAYDESK_INGRESS_IP=10.88.240.10
project=relaydesk-m21-check
origin="http://127.0.0.1:$RELAYDESK_PORT"
compose() {
  docker compose --project-name "$project" -f compose.yaml -f /dev/stdin "$@" <<'YAML'
networks:
  ingress:
    ipam:
      config:
        - subnet: 10.88.242.0/24
  data:
    ipam:
      config:
        - subnet: 10.88.243.0/24
YAML
}

case "${1:-prepare}" in
  prepare)
    compose config --quiet
    for service in api intelligence ingress; do
      compose build "$service"
    done
    compose up --detach --wait --wait-timeout 180 ingress postgres redis intelligence
    compose exec -T api node --input-type=module -e '
      import { fixtureChecksum, loadCheckoutDataset, serializedDataset } from "./apps/api/dist/domain/dataset.js";
      const dataset = loadCheckoutDataset();
      const first = fixtureChecksum(serializedDataset());
      if (first !== fixtureChecksum(serializedDataset())) throw new Error("Dataset generation is not reproducible.");
      console.log(`Verified deployed synthetic dataset v${dataset.version} SHA-256 ${first}`);
    '
    compose logs --tail 10 migrate
    for endpoint in /health/live /api/v1/health/live /api/v1/health/ready; do
      curl -fsS --max-time 10 "$origin$endpoint"
      printf '\n'
    done
    compose ps --all
    for service in api postgres redis intelligence; do
      mapping="$(docker inspect --format '{{range $port, $bindings := .NetworkSettings.Ports}}{{if $bindings}}{{$port}} {{end}}{{end}}' "$(compose ps --quiet "$service")")"
      [[ -z "$mapping" ]]
    done
    [[ "$(compose port ingress 8080)" == "127.0.0.1:$RELAYDESK_PORT" ]]
    [[ "$(curl -sS -o /dev/null -w '%{http_code}' "$origin/api/v1/auth/me")" == 401 ]]
    printf '\nVerified local ingress, private service ports, migrations, repeatable seed and authorization.\n'
    ;;
  stop) compose stop --timeout 15 ;;
  *) printf '%s\n' 'Usage: bash scripts/verify-release.sh [prepare|stop]' >&2; exit 2 ;;
esac
