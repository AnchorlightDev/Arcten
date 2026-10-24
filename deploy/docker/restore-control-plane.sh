#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/compose.yml"
ENV_FILE="${ARCTEN_ENV_FILE:-$SCRIPT_DIR/.env}"
MODE="restore"
BACKUP="${1:-}"
ENV_OUTPUT=""
if [[ "${1:-}" == "--extract-env" ]]; then
  MODE="extract-env"
  BACKUP="${2:-}"
  ENV_OUTPUT="${3:-}"
fi

if [[ -z "$BACKUP" || ! -f "$BACKUP" ]]; then
  echo "Usage: $0 /path/to/arcten-control-plane-*.tar.gz.age" >&2
  echo "       $0 --extract-env /path/to/arcten-control-plane-*.tar.gz.age /new/host/deploy/docker/.env" >&2
  exit 2
fi
command -v age >/dev/null || { echo "age is required for authenticated decryption (https://age-encryption.org)." >&2; exit 1; }
command -v tar >/dev/null || { echo "tar is required." >&2; exit 1; }

TEMP_DIR="$(mktemp -d)"
chmod 700 "$TEMP_DIR"
restart_services_on_exit=0
cleanup() {
  if [[ "${restart_services_on_exit:-0}" == "1" ]] && declare -p compose >/dev/null 2>&1; then
    "${compose[@]}" start api worker || true
  fi
  rm -rf "$TEMP_DIR"
}
trap cleanup EXIT

age -d ${ARCTEN_AGE_IDENTITY_FILE:+-i "$ARCTEN_AGE_IDENTITY_FILE"} -o "$TEMP_DIR/control-plane.tar.gz" "$BACKUP"
archive_contents="$(tar -tzf "$TEMP_DIR/control-plane.tar.gz")"
if grep -Ev '^(format-version|arcten.dump|master.key|compose.env)$' <<< "$archive_contents" >/dev/null; then
  echo "The backup archive contains unexpected paths; refusing to extract it." >&2
  exit 1
fi
while IFS= read -r entry; do
  if [[ "${entry:0:1}" != "-" ]]; then
    echo "The backup archive contains a non-regular file; refusing to extract it." >&2
    exit 1
  fi
done < <(tar -tvzf "$TEMP_DIR/control-plane.tar.gz")
[[ "$(grep -cx arcten.dump <<< "$archive_contents")" == "1" ]]
[[ "$(grep -cx master.key <<< "$archive_contents")" == "1" ]]
grep -Fxq arcten.dump <<< "$archive_contents"
grep -Fxq master.key <<< "$archive_contents"
tar -xzf "$TEMP_DIR/control-plane.tar.gz" -C "$TEMP_DIR"
for member in arcten.dump master.key; do
  [[ -f "$TEMP_DIR/$member" && ! -L "$TEMP_DIR/$member" ]] || { echo "The backup member $member is not a regular file." >&2; exit 1; }
done
if grep -Fxq compose.env <<< "$archive_contents"; then
  [[ -f "$TEMP_DIR/compose.env" && ! -L "$TEMP_DIR/compose.env" ]] || { echo "The backup environment is not a regular file." >&2; exit 1; }
  env_key_count="$(grep -c '^ARCTEN_MASTER_KEY=' "$TEMP_DIR/compose.env" || true)"
  env_master_key="$(sed -n 's/^ARCTEN_MASTER_KEY=//p' "$TEMP_DIR/compose.env" | tail -n 1)"
  archive_master_key="$(tr -d '\r\n' < "$TEMP_DIR/master.key")"
  if [[ "$env_key_count" != "1" || "$env_master_key" != "$archive_master_key" ]]; then
    echo "The archived Compose environment does not contain the matching master key." >&2
    exit 1
  fi
fi

if [[ "$MODE" == "extract-env" ]]; then
  if ! grep -Fxq compose.env <<< "$archive_contents"; then
    echo "This older backup doesn't contain the Compose environment. Recover it from your configuration backup." >&2
    exit 1
  fi
  if [[ -z "$ENV_OUTPUT" ]]; then echo "Specify an output path for the recovered Compose environment." >&2; exit 2; fi
  if [[ -e "$ENV_OUTPUT" ]]; then echo "Refusing to overwrite existing file: $ENV_OUTPUT" >&2; exit 1; fi
  mkdir -p "$(dirname -- "$ENV_OUTPUT")"
  install -m 600 "$TEMP_DIR/compose.env" "$ENV_OUTPUT"
  echo "Recovered encrypted-backup environment to $ENV_OUTPUT (mode 600). Review it before starting Docker Compose."
  exit 0
fi

if [[ ! -f "$ENV_FILE" ]]; then echo "Environment file not found: $ENV_FILE (use --extract-env on a new host first)." >&2; exit 1; fi
command -v docker >/dev/null || { echo "docker is required." >&2; exit 1; }
compose=(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE")
start_services() {
  if "${compose[@]}" start api worker; then
    restart_services_on_exit=0
    return 0
  fi
  return 1
}

if ! cmp -s "$TEMP_DIR/master.key" <("${compose[@]}" exec -T api printenv ARCTEN_MASTER_KEY); then
  echo "The backup master key does not match this installation. Restore the matching key and configuration before continuing." >&2
  exit 1
fi

echo "This replaces all Arcten control-plane database data with the selected backup."
read -r -p "Type RESTORE to continue: " confirmation
if [[ "$confirmation" != "RESTORE" ]]; then echo "Restore cancelled."; exit 1; fi

"${compose[@]}" stop api worker
restart_services_on_exit=1
restore_suffix="$(date -u +%Y%m%d%H%M%S)_$$"
staging_db="arcten_restore_${restore_suffix}"
previous_db="arcten_previous_${restore_suffix}"
failed_db="arcten_failed_${restore_suffix}"
psql_database() {
  "${compose[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -U arcten -d postgres -c "$1"
}
drop_database() {
  "${compose[@]}" exec -T postgres dropdb --if-exists --force -U arcten "$1"
}

# Restore into a fresh database first. Newer tables or migrations in the live
# database cannot leak into the recovered schema, and the live database remains
# untouched until the archive is fully restored.
if ! "${compose[@]}" exec -T postgres createdb -U arcten -O arcten "$staging_db"; then
  start_services || true
  echo "Could not create the staging database; the live database was not changed." >&2
  exit 1
fi
if ! "${compose[@]}" exec -T postgres pg_restore --single-transaction --no-owner --no-privileges --exit-on-error -U arcten -d "$staging_db" < "$TEMP_DIR/arcten.dump"; then
  drop_database "$staging_db" || true
  start_services || true
  echo "The archive could not be restored into staging; the live database was not changed." >&2
  exit 1
fi

restart_services_on_exit=0
if ! psql_database "ALTER DATABASE arcten RENAME TO $previous_db"; then
  drop_database "$staging_db" || true
  start_services || true
  echo "Could not prepare the database swap; the live database was not changed." >&2
  exit 1
fi
if ! psql_database "ALTER DATABASE $staging_db RENAME TO arcten"; then
  if psql_database "ALTER DATABASE $previous_db RENAME TO arcten"; then
    drop_database "$staging_db" || true
    start_services || true
    echo "The database swap failed; the previous live database was restored." >&2
  else
    echo "The database swap and automatic rollback both failed. API and worker remain stopped; preserve databases $previous_db and $staging_db for recovery." >&2
  fi
  exit 1
fi

restart_services_on_exit=1
"${compose[@]}" start api worker
healthy=0
for _ in $(seq 1 60); do
  if "${compose[@]}" exec -T api wget -qO- http://127.0.0.1:8080/api/v1/health 2>/dev/null | grep -Fq '"status":"ok"'; then
    healthy=1
    break
  fi
  sleep 2
done
if (( healthy )); then
  if drop_database "$previous_db"; then
    echo "Control-plane database restored and API health check passed. Verify sign-in, node connectivity, and configured integrations."
  else
    echo "Control-plane database restored and API health check passed. The previous database remains as $previous_db; remove it after verifying the installation."
  fi
  exit 0
fi

echo "The restored database did not pass the API health check; reverting to the previous database." >&2
"${compose[@]}" stop api worker || true
if psql_database "ALTER DATABASE arcten RENAME TO $failed_db" && psql_database "ALTER DATABASE $previous_db RENAME TO arcten"; then
  start_services
  echo "Previous database restored. The failed restore remains available as $failed_db for inspection." >&2
else
  echo "Automatic rollback failed. API and worker remain stopped; preserve databases $previous_db, arcten, and $failed_db for recovery." >&2
fi
exit 1
