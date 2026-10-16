#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/compose.yml"
ENV_FILE="${LODESTAR_ENV_FILE:-$SCRIPT_DIR/.env}"
DEST_DIR="${1:-$SCRIPT_DIR/backups}"
REMOTE="${LODESTAR_BACKUP_REMOTE:-}"
RETENTION_DAYS="${LODESTAR_BACKUP_RETENTION_DAYS:-30}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Environment file not found: $ENV_FILE (set LODESTAR_ENV_FILE to override)." >&2
  exit 1
fi
command -v docker >/dev/null || { echo "docker is required." >&2; exit 1; }
command -v age >/dev/null || { echo "age is required for authenticated encryption (https://age-encryption.org)." >&2; exit 1; }
[[ "$RETENTION_DAYS" =~ ^[1-9][0-9]{0,3}$ ]] && (( 10#$RETENTION_DAYS <= 3650 )) || { echo "LODESTAR_BACKUP_RETENTION_DAYS must be between 1 and 3650." >&2; exit 1; }
if [[ -n "$REMOTE" && -z "${LODESTAR_AGE_RECIPIENT:-}" ]]; then
  echo "LODESTAR_AGE_RECIPIENT is required for unattended off-host backups; refusing to wait for a passphrase prompt." >&2
  exit 1
fi
mkdir -p "$DEST_DIR"
chmod 700 "$DEST_DIR"
umask 077
TEMP_DIR="$(mktemp -d)"
PART_FILE=""
cleanup() {
  rm -rf "$TEMP_DIR"
  [[ -z "$PART_FILE" ]] || rm -f -- "$PART_FILE"
}
trap cleanup EXIT

compose=(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE")
"${compose[@]}" exec -T postgres pg_dump -U lodestar -Fc lodestar > "$TEMP_DIR/lodestar.dump"
"${compose[@]}" exec -T postgres pg_restore -l < "$TEMP_DIR/lodestar.dump" > /dev/null
"${compose[@]}" exec -T api printenv LODESTAR_MASTER_KEY > "$TEMP_DIR/master.key"
cp -- "$ENV_FILE" "$TEMP_DIR/compose.env"
sed -i -E '/^[[:space:]]*(export[[:space:]]+)?LODESTAR_MASTER_KEY[[:space:]]*=/d' "$TEMP_DIR/compose.env"
master_key="$(tr -d '\r\n' < "$TEMP_DIR/master.key")"
[[ -n "$master_key" ]] || { echo "The API returned an empty master key; refusing to create an unusable backup." >&2; exit 1; }
printf '\nLODESTAR_MASTER_KEY=%s\n' "$master_key" >> "$TEMP_DIR/compose.env"
printf '2\n' > "$TEMP_DIR/format-version"
chmod 600 "$TEMP_DIR/lodestar.dump" "$TEMP_DIR/master.key" "$TEMP_DIR/compose.env" "$TEMP_DIR/format-version"
tar -C "$TEMP_DIR" -czf "$TEMP_DIR/control-plane.tar.gz" format-version lodestar.dump master.key compose.env
tar -tzf "$TEMP_DIR/control-plane.tar.gz" > "$TEMP_DIR/archive.list"
for member in format-version lodestar.dump master.key compose.env; do
  [[ "$(grep -cxF "$member" "$TEMP_DIR/archive.list")" == "1" ]] || { echo "The control-plane archive is missing or duplicates $member." >&2; exit 1; }
done

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
output="$DEST_DIR/lodestar-control-plane-$timestamp-$$.tar.gz.age"
PART_FILE="$output.part"
if [[ -n "${LODESTAR_AGE_RECIPIENT:-}" ]]; then
  age -r "$LODESTAR_AGE_RECIPIENT" -o "$PART_FILE" "$TEMP_DIR/control-plane.tar.gz"
else
  age -p -o "$PART_FILE" "$TEMP_DIR/control-plane.tar.gz"
fi
[[ -s "$PART_FILE" ]] || { echo "age produced an empty encrypted backup; retaining existing backups." >&2; exit 1; }
chmod 600 "$PART_FILE"
mv -- "$PART_FILE" "$output"
PART_FILE=""
echo "Encrypted control-plane backup written to $output"
if [[ -n "$REMOTE" ]]; then
  command -v rclone >/dev/null || { echo "rclone is required when LODESTAR_BACKUP_REMOTE is set." >&2; exit 1; }
  rclone copyto "$output" "${REMOTE%/}/$(basename -- "$output")"
  echo "Uploaded encrypted backup to $REMOTE"
  rclone delete --min-age "${RETENTION_DAYS}d" --include 'lodestar-control-plane-*.tar.gz.age' "${REMOTE%/}/"
else
  echo "Copy it to storage outside this host. Keep the age passphrase or recipient private key separately; both are required for recovery."
fi
find "$DEST_DIR" -maxdepth 1 -type f -name 'lodestar-control-plane-*.tar.gz.age' -mtime "+$((RETENTION_DAYS - 1))" -delete
