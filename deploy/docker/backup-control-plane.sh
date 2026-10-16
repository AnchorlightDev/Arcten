#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$SCRIPT_DIR/compose.yml"
ENV_FILE="${LODESTAR_ENV_FILE:-$SCRIPT_DIR/.env}"
DEST_DIR="${1:-$SCRIPT_DIR/backups}"
REMOTE="${LODESTAR_BACKUP_REMOTE:-}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Environment file not found: $ENV_FILE (set LODESTAR_ENV_FILE to override)." >&2
  exit 1
fi
command -v docker >/dev/null || { echo "docker is required." >&2; exit 1; }
command -v age >/dev/null || { echo "age is required for authenticated encryption (https://age-encryption.org)." >&2; exit 1; }
mkdir -p "$DEST_DIR"
chmod 700 "$DEST_DIR"
umask 077
TEMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TEMP_DIR"' EXIT

compose=(docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE")
"${compose[@]}" exec -T postgres pg_dump -U lodestar -Fc lodestar > "$TEMP_DIR/lodestar.dump"
"${compose[@]}" exec -T api printenv LODESTAR_MASTER_KEY > "$TEMP_DIR/master.key"
chmod 600 "$TEMP_DIR/lodestar.dump" "$TEMP_DIR/master.key"
tar -C "$TEMP_DIR" -czf "$TEMP_DIR/control-plane.tar.gz" lodestar.dump master.key

timestamp="$(date -u +%Y%m%dT%H%M%SZ)"
output="$DEST_DIR/lodestar-control-plane-$timestamp.tar.gz.age"
if [[ -n "${LODESTAR_AGE_RECIPIENT:-}" ]]; then
  age -r "$LODESTAR_AGE_RECIPIENT" -o "$output" "$TEMP_DIR/control-plane.tar.gz"
else
  age -p -o "$output" "$TEMP_DIR/control-plane.tar.gz"
fi
chmod 600 "$output"
echo "Encrypted control-plane backup written to $output"
if [[ -n "$REMOTE" ]]; then
  command -v rclone >/dev/null || { echo "rclone is required when LODESTAR_BACKUP_REMOTE is set." >&2; exit 1; }
  rclone copyto "$output" "${REMOTE%/}/$(basename -- "$output")"
  echo "Uploaded encrypted backup to $REMOTE"
else
  echo "Copy it to storage outside this host. Keep the age passphrase or recipient private key separately; both are required for recovery."
fi
