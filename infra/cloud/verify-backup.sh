#!/usr/bin/env bash
set -euo pipefail
umask 077

settings="$HOME/.config/relaydesk-production"
compose() { sudo -n docker compose --env-file "$settings/production.env" -f infra/cloud/compose.yaml "$@"; }
stamp="$(date -u +%Y%m%d%H%M%S)_$$"
backup="$settings/backups/verified-$stamp.dump"
restore_db="relaydesk_m22_restore_$stamp"
install -d -m 700 "$settings/backups"

compose exec -T postgres pg_dump -U relaydesk -d relaydesk -Fc </dev/null > "$backup"
test -s "$backup"
compose exec -T postgres createdb -U relaydesk --template=template0 "$restore_db" </dev/null
compose exec -T postgres pg_restore -U relaydesk --dbname "$restore_db" \
  --exit-on-error --single-transaction < "$backup"

# These fingerprints cover the canonical state, lifecycle and transactional replay history.
fingerprint() {
  local db="$1" table
  for table in schema_migrations workspaces documents chart_configs operational_states user_sync_counters change_log sync_mutations sync_conflicts action_receipts workspace_members; do
    printf '%s ' "$table"
    compose exec -T postgres psql -XAtq -v ON_ERROR_STOP=1 -U relaydesk -d "$db" \
      -c "SELECT count(*), md5(coalesce(string_agg(value, ',' ORDER BY value), '')) FROM (SELECT to_jsonb(item)::text AS value FROM $table AS item) AS rows" </dev/null
  done
}

primary="$(fingerprint relaydesk)"
restored="$(fingerprint "$restore_db")"
test "$primary" = "$restored"
printf '%s\n' "$restored" | awk -F'|' '{print $1}'
sha256sum "$backup" | awk '{print "Archive SHA-256 " $1}'
printf 'Archive bytes: %s\n' "$(wc -c < "$backup")"
printf '%s\n' "Verified restoration into $restore_db. Production still uses relaydesk."
