#!/usr/bin/env bash
set -euo pipefail

export RELAYDESK_PORT=18080
project=relaydesk-m03-check
base_url="http://127.0.0.1:${RELAYDESK_PORT}"

compose() {
  docker compose --project-name "$project" "$@"
}

inspect_port_bindings() {
  local container_id
  container_id="$(compose ps --quiet "$1")"
  docker inspect --format '{{json .NetworkSettings.Ports}}' "$container_id"
}

check_json() {
  node --input-type=module -e "$1"
}

compose config --quiet
trap 'compose stop --timeout 15' EXIT

for service in ingress api intelligence; do
  compose build "$service"
done

compose up --detach --wait --wait-timeout 180
compose ps
compose logs --tail 5 ingress api intelligence

for probe in live ready; do
  curl -fsS --max-time 10 "$base_url/api/v1/health/$probe" | check_json '
    import assert from "node:assert/strict";
    import fs from "node:fs";
    assert.deepEqual(JSON.parse(fs.readFileSync(0, "utf8")), {status: "ok", service: "api"});
  '
done

curl -sS --max-time 10 -w '\n%{http_code}' "$base_url/api/v1/unknown" | check_json '
  import assert from "node:assert/strict";
  import fs from "node:fs";
  const response = fs.readFileSync(0, "utf8");
  const split = response.lastIndexOf("\n");
  assert.equal(response.slice(split + 1), "404");
  const {error} = JSON.parse(response.slice(0, split));
  assert.equal(error.code, "NOT_FOUND");
  assert.ok(error.requestId);
'

node -e 'process.stdout.write("x".repeat(513 * 1024))' |
  curl -sS --max-time 10 -w '\n%{http_code}' -H 'Content-Type: application/json' -H 'Expect:' --data-binary @- "$base_url/api/v1/unknown" |
  check_json '
    import assert from "node:assert/strict";
    import fs from "node:fs";
    const response = fs.readFileSync(0, "utf8");
    const split = response.lastIndexOf("\n");
    assert.equal(response.slice(split + 1), "413");
    const {error} = JSON.parse(response.slice(0, split));
    assert.equal(error.code, "PAYLOAD_TOO_LARGE");
    assert.ok(error.requestId);
  '

internal_status="$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' "$base_url/internal/health/ready")"
if [[ "$internal_status" != 403 && "$internal_status" != 404 ]]; then
  printf 'Expected internal route denial, got %s\n' "$internal_status" >&2
  exit 1
fi

shell="$(curl -fsS --max-time 10 "$base_url/app")"
asset="$(printf '%s' "$shell" | python3 -c 'import re, sys; print(re.search(r"/assets/[^\x22]+\.js", sys.stdin.read()).group(0))')"
curl -fsSI --max-time 10 "$base_url/" | tr -d '\r' | grep -Eiq '^cache-control: .*(no-cache|no-store)'
curl -fsSI --max-time 10 "$base_url$asset" | tr -d '\r' | grep -Eiq '^cache-control: .*immutable'

for service in api postgres redis intelligence; do
  inspect_port_bindings "$service" | check_json '
    import assert from "node:assert/strict";
    import fs from "node:fs";
    const ports = JSON.parse(fs.readFileSync(0, "utf8"));
    assert.ok(Object.values(ports ?? {}).every((binding) => !binding?.length));
  '
done
inspect_port_bindings ingress | check_json '
  import assert from "node:assert/strict";
  import fs from "node:fs";
  const bindings = Object.values(JSON.parse(fs.readFileSync(0, "utf8"))).flat().filter(Boolean);
  assert.deepEqual(bindings.map(({ HostIp, HostPort }) => [HostIp, HostPort]), [["127.0.0.1", "18080"]]);
'

for service in ingress api redis intelligence; do
  [[ "$(compose exec -T "$service" id -u)" != 0 ]]
done

expected_marker="m03-$(date -u +%s)-$$"
compose exec -T postgres psql -U relaydesk -d relaydesk -v ON_ERROR_STOP=1 -v marker="$expected_marker" <<'SQL'
CREATE TABLE IF NOT EXISTS m03_persistence_check (value text PRIMARY KEY);
INSERT INTO m03_persistence_check (value) VALUES (:'marker');
SQL
compose restart postgres
compose up --detach --wait --wait-timeout 90 postgres
marker="$(compose exec -T postgres psql -U relaydesk -d relaydesk -v ON_ERROR_STOP=1 -v marker="$expected_marker" -At <<'SQL'
SELECT value FROM m03_persistence_check WHERE value = :'marker';
SQL
)"
[[ "$marker" == "$expected_marker" ]]

printf '%s\n' "Compose verification passed. Containers will stop and the isolated database volume will be retained."
