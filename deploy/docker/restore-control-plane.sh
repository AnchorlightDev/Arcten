#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/compose.yml"
ENV_FILE="${LODESTAR_ENV_FILE:-$SCRIPT_DIR/.env}"
BACKUP="${1:-}"

if [[ -z "$BACKUP" || ! -f "$BACKUP" ]]; then
  echo "Usage: LODESTAR_ENV_FILE=/path/to/.env $0 /path/to/lodestar-control-plane-*.tar.gz.age" >&2
  exit 2
fi
if [[ ! -f "$ENV_FILE" ]]; then echo "Environment file not found: $ENV_FILE" >&2; exit 1; fi
command -v docker >/dev/null || { echo "docker is required." >&2; exit 1; }
command -v age >/dev/null || { echo "age is required for authenticated decryption (https://age-encryption.org)." >&2; exit 1; }
command -v tar >/dev/null || { echo "tar is required." >&2; exit 1; }

compose=(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE")
TEMP_DIR="$(mktemp -d)"
chmod 700 "$TEMP_DIR"
cleanup() {
  rm -rf "$TEMP_DIR"
}
trap cleanup EXIT

age -d -o "$TEMP_DIR/control-plane.tar.gz" "$BACKUP"
archive_contents="$(tar -tzf "$TEMP_DIR/control-plane.tar.gz")"
grep -Fxq lodestar.dump <<< "$archive_contents"
grep -Fxq master.key <<< "$archive_contents"
tar -xzf "$TEMP_DIR/control-plane.tar.gz" -C "$TEMP_DIR"

if ! cmp -s "$TEMP_DIR/master.key" <("${compose[@]}" exec -T api printenv LODESTAR_MASTER_KEY); then
  echo "The backup master key does not match this installation. Restore the matching key and configuration before continuing." >&2
  exit 1
fi

echo "This replaces all Lodestar control-plane database data with the selected backup."
read -r -p "Type RESTORE to continue: " confirmation
if [[ "$confirmation" != "RESTORE" ]]; then echo "Restore cancelled."; exit 1; fi

"${compose[@]}" stop api worker
"${compose[@]}" exec -T postgres pg_restore --clean --if-exists --no-owner --no-privileges --exit-on-error -U lodestar -d lodestar < "$TEMP_DIR/lodestar.dump"
"${compose[@]}" start api worker
echo "Control-plane database restored. Verify sign-in, node connectivity, and configured integrations."
